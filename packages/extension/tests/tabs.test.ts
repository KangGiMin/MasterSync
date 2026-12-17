import assert from "node:assert/strict";
import { it } from "node:test";
import type { BridgeTab } from "shared/browser-bridge";
import { collectTabs, restoreTabs } from "../src/tabs.ts";

const tab = (
  url: string,
  tabIndex: number,
  active = false,
  pinned = false,
): BridgeTab => ({ url, tabIndex, title: "Page", active, pinned });

it("groups regular Chrome tabs by window and uses pending navigations", async () => {
  const browser = {
    tabs: {
      query: async (filter: unknown) => {
        assert.deepEqual(filter, {});
        const base = {
          url: "https://example.com",
          title: "Page",
          active: true,
          pinned: true,
        };
        return [
          { ...base, windowId: 11, index: 3 },
          { ...base, windowId: 13, index: 0 },
          {
            ...base,
            windowId: 11,
            index: 1,
            pendingUrl: "https://example.com/new",
          },
          { ...base, windowId: 11, index: 0, incognito: true },
        ];
      },
    },
  } as unknown as Parameters<typeof collectTabs>[0];
  const windows = await collectTabs(browser);
  assert.deepEqual(
    windows.map(({ windowId }) => windowId),
    [11, 13],
  );
  assert.deepEqual(windows[0].tabs, [
    tab("https://example.com/new", 1, true, true),
    tab("https://example.com", 3, true, true),
  ]);
});

it("reuses matching windows, restores pinned and active tabs, and continues after a failed tab", async () => {
  const newWindows: string[] = [];
  const created: unknown[] = [];
  const updates: unknown[] = [];
  const browser = {
    tabs: {
      query: async () => [
        { id: 120, windowId: 12, index: 0, pinned: false, active: true, pendingUrl: "https://existing.example/" },
      ],
      create: async (settings: { url: string }) => {
        created.push(settings);
        if (settings.url.includes("failed"))
          throw new Error("Browser rejected this tab");
        return { id: 400 + created.length, active: false };
      },
      update: async (id: number, settings: unknown) => {
        updates.push([id, settings]);
      },
    },
    windows: {
      create: async ({ url }: { url: string }) => {
        newWindows.push(url);
        return { id: 30, tabs: [{ id: 301 }] };
      },
    },
  } as unknown as Parameters<typeof restoreTabs>[0];

  const result = await restoreTabs(browser, [
    {
      windowId: 1,
      tabs: [
        tab("https://existing.example", 0),
        tab("https://shared.example", 1, true),
      ],
    },
    {
      windowId: 2,
      tabs: [
        tab("https://pinned.example", 0, false, true),
        tab("https://failed.example", 1),
        tab("https://active.example", 2, true),
        tab("https://shared.example", 3),
      ],
    },
  ]);
  assert.deepEqual(newWindows, ["https://pinned.example/"]);
  assert.deepEqual(updates, [[401, { active: true }], [301, { pinned: true }], [403, { active: true }]]);
  assert.deepEqual(created, [
    {
      windowId: 12,
      url: "https://shared.example/",
      active: false,
      pinned: false,
      index: 1,
    },
    {
      windowId: 30,
      url: "https://failed.example/",
      active: false,
      pinned: false,
      index: 1,
    },
    {
      windowId: 30,
      url: "https://active.example/",
      active: false,
      pinned: false,
      index: 1,
    },
    {
      windowId: 30,
      url: "https://shared.example/",
      active: false,
      pinned: false,
      index: 2,
    },
  ]);
  assert.deepEqual(result, { opened: 4, skipped: 1, failed: 1 });
});

it("attempts each saved window even when an identical URL could not open in another window", async () => {
  let attempts = 0;
  const browser = {
    tabs: { query: async () => [] },
    windows: { create: async () => { attempts++; throw new Error("Browser window unavailable"); } },
  } as unknown as Parameters<typeof restoreTabs>[0];
  const url = "https://failed.example/";
  const result = await restoreTabs(browser, [
    { windowId: 1, tabs: [tab(url, 0), tab(url, 1)] },
    { windowId: 2, tabs: [tab(url, 0)] },
  ]);
  assert.deepEqual(result, { opened: 0, skipped: 0, failed: 3 });
  assert.equal(attempts, 2);
});

it("restores duplicate URLs in the same and in separate windows without reopening an exact match", async () => {
  const common = "https://shared.example/";
  const saved = [
    { windowId: 11, tabs: [tab(common, 0, false, true), tab(common, 4), tab("https://first.example/", 7, true)] },
    { windowId: 12, tabs: [tab(common, 1), tab("https://second.example/", 4, true)] },
  ];
  let nextTabId = 0;
  let nextWindowId = 0;
  type OpenTab = { id: number; url: string; active: boolean; pinned: boolean };
  const windows = new Map<number, OpenTab[]>();
  function addTab(windowId: number, url: string, index: number, pinned: boolean, active: boolean) {
    const opened = { id: ++nextTabId, url, active, pinned };
    windows.get(windowId)!.splice(index, 0, opened);
    return opened;
  }
  const browser = {
    tabs: {
      async query() { return [...windows].flatMap(([windowId, tabs]) => tabs.map((tab, index) => ({ ...tab, windowId, index }))); },
      async create({ windowId, url, index, pinned, active }: { windowId: number; url: string; index: number; pinned: boolean; active: boolean }) {
        return addTab(windowId, url, index, pinned, active);
      },
      async update(id: number, patch: { pinned?: boolean; active?: boolean }) {
        const tabs = [...windows.values()].find((tabs) => tabs.some((tab) => tab.id === id))!;
        if (patch.active) for (const tab of tabs) tab.active = false;
        return Object.assign(tabs.find((tab) => tab.id === id)!, patch);
      },
    },
    windows: {
      async create({ url }: { url: string }) {
        const id = ++nextWindowId;
        windows.set(id, []);
        return { id, tabs: [addTab(id, url, 0, false, true)] };
      },
    },
  } as unknown as Parameters<typeof restoreTabs>[0];

  // An existing one-tab window cannot be assigned to either snapshot window unambiguously.
  windows.set(nextWindowId, []);
  const original = addTab(nextWindowId, common, 0, false, true);
  assert.deepEqual(await restoreTabs(browser, saved), { opened: 5, skipped: 0, failed: 0 });
  const layout = (tabs: OpenTab[]) => tabs.map(({ url, pinned, active }) => ({ url, pinned, active }));
  assert.deepEqual(windows.get(0), [original]);
  assert.deepEqual([...windows.values()].slice(1).map(layout), saved.map(({ tabs }) => tabs.map(({ url, pinned, active }) => ({ url, pinned, active }))));
  assert.deepEqual(await restoreTabs(browser, saved), { opened: 0, skipped: 5, failed: 0 });
  assert.equal(windows.size, 3);
});
