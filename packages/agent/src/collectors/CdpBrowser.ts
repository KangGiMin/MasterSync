import { browserNavigationUrl, type BridgeWindow } from 'shared/browser-bridge';
import { z } from 'zod';

const CDP_ORIGIN = 'http://localhost:9222';
const targetsSchema = z.array(z.unknown()).max(2000);
const targetSchema = z.object({ type: z.literal('page'), url: z.string().max(16_384), title: z.string().optional() });

export class CdpBrowser {
  constructor(private readonly request: typeof fetch = fetch) {}

  async list(): Promise<BridgeWindow[]> {
    const response = await this.request(`${CDP_ORIGIN}/json`, {
      redirect: 'error', signal: AbortSignal.timeout(1800),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Local browser debugging endpoint is unavailable');
    }
    const targets = targetsSchema.parse(await response.json());
    const tabs = targets.flatMap((entry, tabIndex) => {
      const target = targetSchema.safeParse(entry);
      if (!target.success) return [];
      const url = browserNavigationUrl(target.data.url);
      return url ? [{ tabIndex, url, title: target.data.title?.slice(0, 4096) ?? '', active: false, pinned: false }] : [];
    });
    return tabs.length > 0 ? [{ windowId: 0, tabs }] : [];
  }

  async open(url: string): Promise<'opened' | 'unavailable' | 'failed'> {
    const response = await this.request(`${CDP_ORIGIN}/json/new?${encodeURIComponent(url)}`, {
      method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(3000),
    });
    // The target ID is unused. A body failure after the headers cannot change the result.
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return 'opened';
    return [403, 404, 405, 501].includes(response.status) ? 'unavailable' : 'failed';
  }
}
