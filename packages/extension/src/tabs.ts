import { browserNavigationUrl, type BridgeRestoreResult, type BridgeTab, type BridgeWindow } from 'shared/browser-bridge';

type BrowserApi = {
  tabs: Pick<typeof chrome.tabs, 'query' | 'create' | 'update'>;
  windows: Pick<typeof chrome.windows, 'create'>;
};

export async function collectTabs(browser: BrowserApi): Promise<BridgeWindow[]> {
  const windows = new Map<number, BridgeTab[]>();
  for (const tab of await browser.tabs.query({})) {
    const url = tab.pendingUrl || tab.url;
    if (tab.incognito || tab.windowId < 0 || tab.index < 0 || !url || url.length > 16_384) continue;
    const tabs = windows.get(tab.windowId) ?? [];
    tabs.push({ tabIndex: tab.index, url, title: (tab.title ?? '').slice(0, 4096), active: tab.active, pinned: tab.pinned });
    windows.set(tab.windowId, tabs);
  }
  return [...windows].map(([windowId, tabs]) => ({ windowId, tabs: tabs.sort((a, b) => a.tabIndex - b.tabIndex) }));
}

async function settled<T>(operation: () => Promise<T>): Promise<PromiseSettledResult<T>> {
  const [result] = await Promise.allSettled([Promise.resolve().then(operation)]);
  return result;
}

export async function restoreTabs(browser: BrowserApi, windows: readonly BridgeWindow[]): Promise<BridgeRestoreResult> {
  const result = { opened: 0, skipped: 0, failed: 0 };
  const existing = new Map<string, number>();
  for (const tab of await browser.tabs.query({})) {
    if (tab.incognito) continue;
    for (const value of [tab.url, tab.pendingUrl]) {
      const url = value && browserNavigationUrl(value);
      if (url && !existing.has(url)) existing.set(url, tab.windowId);
    }
  }

  const scheduled = new Set(existing.keys());
  const usedWindows = new Set<number>();
  for (const window of windows) {
    const anchors = new Set<number>();
    const missing: BridgeTab[] = [];
    for (const tab of [...window.tabs].sort((a, b) => a.tabIndex - b.tabIndex)) {
      const url = browserNavigationUrl(tab.url);
      if (!url) {
        result.failed++;
        continue;
      }
      const existingWindow = existing.get(url);
      if (existingWindow !== undefined && existingWindow >= 0) anchors.add(existingWindow);
      if (scheduled.has(url)) {
        result.skipped++;
        continue;
      }
      scheduled.add(url);
      missing.push({ ...tab, url });
    }
    if (missing.length === 0) continue;

    let [destination] = anchors;
    if (anchors.size !== 1 || usedWindows.has(destination)) {
      const first = missing.shift()!;
      const created = await settled(() => browser.windows.create({ url: first.url, focused: false, type: 'normal' }));
      if (created.status === 'rejected' || created.value?.id === undefined) {
        result.failed += 1 + missing.length;
        continue;
      }
      destination = created.value.id;
      result.opened++;
      if (first.pinned) {
        const firstTab = await settled(async () => created.value?.tabs?.[0]?.id ??
          (await browser.tabs.query({ windowId: destination }))[0]?.id);
        const pinned = await settled(async () => {
          if (firstTab.status !== 'fulfilled' || firstTab.value === undefined) throw new Error('Missing created tab');
          await browser.tabs.update(firstTab.value, { pinned: true });
        });
        if (pinned.status === 'rejected') {
          result.opened--;
          result.failed++;
        }
      }
    }

    usedWindows.add(destination);
    for (const tab of missing) {
      const opened = await settled(() => browser.tabs.create({
        windowId: destination, url: tab.url, active: tab.active, pinned: tab.pinned, index: tab.tabIndex,
      }));
      if (opened.status === 'fulfilled') result.opened++;
      else result.failed++;
    }
  }
  return result;
}
