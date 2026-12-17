import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { browserTabSchema, hasLocalPathInBrowserTitle, hasLocalPathInWebUrl, type BrowserTabSnapshot } from 'shared';
import {
  browserNavigationUrl, BROWSER_BRIDGE_PORT, type BridgeRestoreResult, type BridgeWindow,
} from 'shared/browser-bridge';
import type { PathNormalizer } from 'shared/path-normalizer';
import { BridgeSocketServer, BrowserProfilesAmbiguous } from './BridgeSocketServer.js';
import { CdpBrowser } from './CdpBrowser.js';
import { defaultBrowserAdapter, type IRestoreAdapter } from './DefaultBrowser.js';

export { BrowserProfilesAmbiguous };

type CaptureResult = {
  source: 'extension' | 'cdp' | 'unavailable';
  tabs: BrowserTabSnapshot[];
  privacy?: { omittedTabs: number; clearedTitles: number };
};
type RestoreResult = BridgeRestoreResult & { source: 'extension' | 'cdp' | 'cdp+os' | 'os' | 'unavailable' };

export interface ICaptureAdapter {
  collectTabs(): Promise<CaptureResult>;
}

interface BrowserBridgeOptions {
  token: string;
  port?: number;
  pathNormalizer?: PathNormalizer;
  fetch?: typeof fetch;
  fallback?: IRestoreAdapter;
}

export class BrowserBridge implements ICaptureAdapter {
  private readonly transport: BridgeSocketServer;
  private readonly cdp: CdpBrowser;
  private readonly fallback: IRestoreAdapter | undefined;
  private pathNormalizer: PathNormalizer | undefined;
  private restoreQueue = Promise.resolve();

  constructor(options: BrowserBridgeOptions) {
    this.transport = new BridgeSocketServer(options.token, options.port ?? BROWSER_BRIDGE_PORT);
    this.cdp = new CdpBrowser(options.fetch);
    this.fallback = options.fallback ?? defaultBrowserAdapter();
    this.pathNormalizer = options.pathNormalizer;
  }

  start(): Promise<number> { return this.transport.start(); }

  close(): Promise<void> { return this.transport.close(); }

  setPathNormalizer(pathNormalizer: PathNormalizer): void {
    this.pathNormalizer = pathNormalizer;
  }

  async collectTabs(): Promise<CaptureResult> {
    const [extension] = await Promise.allSettled([this.transport.request({ type: 'GET_TABS', id: randomUUID() })]);
    if (extension.status === 'rejected' && extension.reason instanceof BrowserProfilesAmbiguous) throw extension.reason;
    if (extension.status === 'fulfilled' && extension.value?.type === 'TABS') {
      return { source: 'extension', ...this.toSnapshotTabs(extension.value.windows) };
    }

    const [cdp] = await Promise.allSettled([this.cdp.list()]);
    if (cdp.status === 'fulfilled') return { source: 'cdp', ...this.toSnapshotTabs(cdp.value) };
    return { source: 'unavailable', tabs: [] };
  }

  restoreTabs(tabs: readonly BrowserTabSnapshot[], onPathMappingNeeded?: (portablePath: string) => void): Promise<RestoreResult> {
    const request = this.restoreQueue.then(() => this.restore(tabs, onPathMappingNeeded));
    this.restoreQueue = request.then(() => undefined, () => undefined);
    return request;
  }

  private toSnapshotTabs(windows: BridgeWindow[]): Omit<CaptureResult, 'source'> {
    const privacy = { omittedTabs: 0, clearedTitles: 0 };
    const tabs = windows.flatMap(({ windowId, tabs }) => tabs.flatMap((tab) => {
      const local = browserNavigationUrl(tab.url);
      if (!local) return [];
      let url = local;
      let title = tab.title;
      if (local.startsWith('file:')) {
        const normalizer = this.pathNormalizer;
        if (!normalizer) return [];
        try {
          const portable = normalizer.toPortablePath(fileURLToPath(local));
          if (portable.startsWith('$UNMAPPED/')) return [];
          url = `file:${portable}`;
          title = '';
        } catch {
          return [];
        }
      } else if (hasLocalPathInWebUrl(local)) {
        privacy.omittedTabs++;
        return [];
      } else if (hasLocalPathInBrowserTitle(title)) {
        privacy.clearedTitles++;
        title = '';
      }
      const parsed = browserTabSchema.safeParse({ ...tab, windowId, url, title });
      return parsed.success ? [parsed.data] : [];
    }));
    return privacy.omittedTabs || privacy.clearedTitles ? { tabs, privacy } : { tabs };
  }

  private async localNavigationUrl(value: string): Promise<string | undefined> {
    if (!value.startsWith('file:')) {
      const url = browserNavigationUrl(value);
      return url && !hasLocalPathInWebUrl(url) ? url : undefined;
    }
    const normalizer = this.pathNormalizer;
    if (!normalizer) return undefined;

    const portable = value.slice('file:'.length);
    const root = normalizer.toLocalPath(portable.slice(0, portable.indexOf('/') + 1));
    const file = normalizer.toLocalPath(portable);
    const [checkedRoot, checkedFile] = await Promise.allSettled([realpath(root), realpath(file)]);
    if (checkedRoot.status === 'rejected' || checkedFile.status === 'rejected') return undefined;
    const relative = path.relative(checkedRoot.value, checkedFile.value);
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) return undefined;
    return pathToFileURL(checkedFile.value).href;
  }

  private async restore(tabs: readonly BrowserTabSnapshot[], onPathMappingNeeded?: (portablePath: string) => void): Promise<RestoreResult> {
    const windows = new Map<number, BridgeWindow>();
    const checked = await Promise.allSettled(tabs.map(async (tab) => {
      const parsed = browserTabSchema.safeParse(tab);
      if (!parsed.success) return undefined;
      const url = await this.localNavigationUrl(parsed.data.url);
      return url ? { ...parsed.data, url } : undefined;
    }));
    let invalid = 0;
    for (const [index, entry] of checked.entries()) {
      if (entry.status === 'rejected' || !entry.value) {
        invalid++;
        const parsed = browserTabSchema.safeParse(tabs[index]);
        if (parsed.success && parsed.data.url.startsWith('file:')) onPathMappingNeeded?.(parsed.data.url.slice('file:'.length));
        continue;
      }
      const { windowId, active, ...tab } = entry.value;
      const window = windows.get(windowId) ?? { windowId, tabs: [] };
      window.tabs.push({ ...tab, active: active ?? false });
      windows.set(windowId, window);
    }
    if (windows.size === 0) return { source: 'unavailable', opened: 0, skipped: 0, failed: invalid };

    const groups = [...windows.values()];
    // Once a restore was dispatched, transport failures cannot tell us whether it opened anything.
    const extension = await this.transport.request({ type: 'RESTORE_TABS', id: randomUUID(), windows: groups });
    if (extension) {
      if (extension.type !== 'RESTORE_RESULT') throw new Error('Browser extension did not confirm the restore');
      const { opened, skipped, failed } = extension.result;
      if (opened + skipped + failed !== tabs.length - invalid) throw new Error('Invalid browser restore count');
      return { source: 'extension', opened, skipped, failed: failed + invalid };
    }

    const [listed] = await Promise.allSettled([this.cdp.list()]);
    const existing = new Map<string, number>();
    if (listed.status === 'fulfilled') {
      for (const window of listed.value) for (const tab of window.tabs) existing.set(tab.url, (existing.get(tab.url) ?? 0) + 1);
    }
    const destination: RestoreResult = {
      source: listed.status === 'fulfilled' ? 'cdp' : this.fallback ? 'os' : 'unavailable',
      opened: 0, skipped: 0, failed: invalid,
    };
    let useCdp = listed.status === 'fulfilled';
    for (const window of groups) {
      for (const { url } of window.tabs.sort((a, b) => a.tabIndex - b.tabIndex)) {
        const copies = existing.get(url) ?? 0;
        if (copies > 0) {
          existing.set(url, copies - 1);
          destination.skipped++;
          continue;
        }
        if (useCdp) {
          const [open] = await Promise.allSettled([this.cdp.open(url)]);
          if (open.status === 'fulfilled' && open.value === 'unavailable') {
            useCdp = false;
            if (this.fallback) destination.source = destination.opened > 0 ? 'cdp+os' : 'os';
            else if (destination.opened === 0) destination.source = 'unavailable';
          } else {
            if (open.status === 'fulfilled' && open.value === 'opened') destination.opened++;
            else destination.failed++;
            continue;
          }
        }
        // Shell-level file associations could open a file in an application other than the browser.
        if (!this.fallback || url.startsWith('file:')) { destination.failed++; continue; }
        const [open] = await Promise.allSettled([this.fallback.open(url)]);
        if (open.status === 'fulfilled') destination.opened++;
        else destination.failed++;
      }
    }
    return destination;
  }
}
