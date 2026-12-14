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
        { windowId: 12, pendingUrl: "https://existing.example/" },
      ],
      create: async (settings: { url: string }) => {
        created.push(settings);
        if (settings.url.includes("failed"))
          throw new Error("Browser rejected this tab");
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
  assert.deepEqual(updates, [[301, { pinned: true }]]);
  assert.deepEqual(created, [
    {
      windowId: 12,
      url: "https://shared.example/",
      active: true,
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
      active: true,
      pinned: false,
      index: 2,
    },
  ]);
  assert.deepEqual(result, { opened: 3, skipped: 2, failed: 1 });
});
