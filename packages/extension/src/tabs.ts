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

type OpenTab = Pick<chrome.tabs.Tab, 'id' | 'active' | 'pinned' | 'index'> & { url?: string };
type WindowMatch = { id: number; tabs: Map<number, OpenTab> };
type TabOutcome = { status: keyof BridgeRestoreResult; id?: number; active?: boolean };

// An existing window is reusable only if all its tabs fit in the saved order and pinned positions.
function matchTabs(saved: readonly BridgeTab[], open: readonly OpenTab[]): Map<number, OpenTab> | undefined {
  const matches = new Map<number, OpenTab>();
  let index = 0;
  for (const tab of open) {
    while (index < saved.length && (saved[index].url !== tab.url || saved[index].pinned !== tab.pinned)) index++;
    if (index === saved.length) return undefined;
    matches.set(index++, tab);
  }
  return matches;
}

function matchWindows(saved: readonly BridgeTab[][], open: ReadonlyMap<number, OpenTab[]>): Map<number, WindowMatch> {
  const assigned = new Map<number, WindowMatch>();
  const unused = new Map(open);
  // Reserve exact matches first, including repeated copies of identical windows.
  for (const [index, tabs] of saved.entries()) {
    for (const [id, candidate] of unused) {
      if (candidate.length !== tabs.length) continue;
      const match = matchTabs(tabs, candidate);
      if (!match) continue;
      assigned.set(index, { id, tabs: match });
      unused.delete(id);
      break;
    }
  }

  const candidates = new Map<number, WindowMatch[]>();
  const claims = new Map<number, number>();
  for (const [index, tabs] of saved.entries()) {
    if (assigned.has(index)) continue;
    const matches: WindowMatch[] = [];
    for (const [id, candidate] of unused) {
      const match = matchTabs(tabs, candidate);
      if (!match) continue;
      matches.push({ id, tabs: match });
      claims.set(id, (claims.get(id) ?? 0) + 1);
    }
    candidates.set(index, matches);
  }
  for (const [index, matches] of candidates) {
    if (matches.length === 1 && claims.get(matches[0].id) === 1) assigned.set(index, matches[0]);
  }
  return assigned;
}

async function restoreWindow(browser: BrowserApi, tabs: readonly BridgeTab[], match: WindowMatch | undefined, result: BridgeRestoreResult) {
  let windowId = match?.id;
  const outcomes: TabOutcome[] = [];
  if (windowId === undefined) {
    const first = tabs[0];
    const created = await settled(() => browser.windows.create({ url: first.url, focused: false, type: 'normal' }));
    if (created.status === 'rejected' || created.value?.id === undefined) {
      result.failed += tabs.length;
      return;
    }
    windowId = created.value.id;
    const id = windowId;
    if (first.pinned) {
      const pinned = await settled(async () => {
        const tabId = created.value?.tabs?.[0]?.id ?? (await browser.tabs.query({ windowId: id }))[0]?.id;
        if (tabId === undefined) throw new Error('Missing created tab');
        await browser.tabs.update(tabId, { pinned: true });
      });
      outcomes.push({ status: pinned.status === 'fulfilled' ? 'opened' : 'failed', active: true });
    } else outcomes.push({ status: 'opened', active: true });
  }

  let insertionIndex = outcomes.length;
  for (let index = outcomes.length; index < tabs.length; index++) {
    const existing = match?.tabs.get(index);
    if (existing) {
      outcomes.push({ status: 'skipped', id: existing.id, active: existing.active });
      insertionIndex++;
      continue;
    }
    const { url, pinned } = tabs[index];
    const opened = await settled(() => browser.tabs.create({ windowId, url, pinned, active: false, index: insertionIndex }));
    if (opened.status === 'fulfilled') {
      outcomes.push({ status: 'opened', id: opened.value?.id, active: opened.value?.active });
      insertionIndex++;
    } else outcomes.push({ status: 'failed' });
  }

  const active = outcomes[tabs.findIndex((tab) => tab.active)];
  if (active && !active.active && active.status !== 'failed') {
    const activated = await settled(async () => {
      if (active.id === undefined) throw new Error('Missing active tab');
      await browser.tabs.update(active.id, { active: true });
    });
    if (activated.status === 'rejected') active.status = 'failed';
  }
  for (const { status } of outcomes) result[status]++;
}

export async function restoreTabs(browser: BrowserApi, windows: readonly BridgeWindow[]): Promise<BridgeRestoreResult> {
  const result = { opened: 0, skipped: 0, failed: 0 };
  const open = new Map<number, OpenTab[]>();
  for (const { incognito, windowId, id, active, index, pinned, url, pendingUrl } of await browser.tabs.query({ windowType: 'normal' })) {
    if (incognito || windowId < 0) continue;
    const tabs = open.get(windowId) ?? [];
    tabs.push({ id, active, index, pinned, url: browserNavigationUrl(pendingUrl || url || '') });
    open.set(windowId, tabs);
  }
  for (const tabs of open.values()) tabs.sort((a, b) => a.index - b.index);

  const saved = windows.map((window) => [...window.tabs].sort((a, b) => a.tabIndex - b.tabIndex).flatMap((tab) => {
    const url = browserNavigationUrl(tab.url);
    if (url) return [{ ...tab, url }];
    result.failed++;
    return [];
  })).filter((tabs) => tabs.length > 0);

  const matches = matchWindows(saved, open);
  for (const [index, tabs] of saved.entries()) {
    await restoreWindow(browser, tabs, matches.get(index), result);
  }
  return result;
}
