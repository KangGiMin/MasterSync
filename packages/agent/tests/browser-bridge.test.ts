import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { it } from 'node:test';
import { bridgeAuthPayload, type BridgeRequest } from 'shared/browser-bridge';
import { WebSocket } from 'ws';
import { BrowserBridge } from '../dist/collectors/BrowserBridge.js';

const origin = `chrome-extension://${'a'.repeat(32)}`;
const token = randomBytes(32).toString('base64url');
const tab = { windowId: 5, tabIndex: 1, url: 'https://example.com/app', title: 'App', active: true, pinned: true };

async function connect(port: number): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`, { origin });
  const [frame] = await once(socket, 'message');
  const { nonce: challenge } = JSON.parse(frame.toString()) as { nonce: string };
  const nonce = randomBytes(32).toString('base64url');
  const proof = (role: 'extension' | 'agent') => createHmac('sha256', Buffer.from(token, 'base64url'))
    .update(bridgeAuthPayload(role, challenge, nonce)).digest('base64url');
  const response = once(socket, 'message');
  socket.send(JSON.stringify({ type: 'AUTH', nonce, proof: proof('extension') }));
  const [reply] = await response;
  assert.deepEqual(JSON.parse(reply.toString()), { type: 'AUTH_OK', proof: proof('agent') });
  return socket;
}

it('pairs with the extension and exchanges grouped capture and restore requests', async (test) => {
  const bridge = new BrowserBridge({ token, port: 0, fetch: async () => assert.fail('Unexpected CDP fallback') });
  test.after(() => bridge.close());
  const socket = await connect(await bridge.start());
  const { windowId, ...state } = tab;
  socket.on('message', (raw) => {
    const request = JSON.parse(raw.toString()) as BridgeRequest;
    if (request.type === 'GET_TABS') {
      socket.send(JSON.stringify({ type: 'TABS', id: request.id, windows: [{ windowId, tabs: [state] }] }));
    } else {
      assert.deepEqual(request.windows, [{ windowId, tabs: [state] }]);
      socket.send(JSON.stringify({ type: 'RESTORE_RESULT', id: request.id, result: { opened: 1, skipped: 0, failed: 0 } }));
    }
  });
  assert.deepEqual(await bridge.collectTabs(), { source: 'extension', tabs: [tab] });
  assert.deepEqual(await bridge.restoreTabs([tab]), { source: 'extension', opened: 1, skipped: 0, failed: 0 });
});

it('rejects public web origins and an invalid extension proof', async (test) => {
  const bridge = new BrowserBridge({ token, port: 0, fetch: async () => new Response(null, { status: 503 }) });
  test.after(() => bridge.close());
  const address = `ws://127.0.0.1:${await bridge.start()}`;
  const page = new WebSocket(address, { origin: 'https://example.com' });
  const [error] = await once(page, 'error');
  assert.match(error.message, /403/u);

  const impostor = new WebSocket(address, { origin });
  await once(impostor, 'message');
  const closed = once(impostor, 'close');
  impostor.send(JSON.stringify({ type: 'AUTH', nonce: token, proof: token }));
  assert.equal((await closed)[0], 1008);
  assert.deepEqual(await bridge.collectTabs(), { source: 'unavailable', tabs: [] });
});

it('uses the loopback CDP endpoint, skips existing URLs and preserves query strings on PUT', async () => {
  const opened: string[] = [];
  const bridge = new BrowserBridge({ token, fetch: async (input, init) => {
    assert.equal(init?.redirect, 'error');
    const url = new URL(String(input));
    assert.equal(url.origin, 'http://localhost:9222');
    if (url.pathname === '/json') {
      return Response.json([{ type: 'page', url: tab.url, title: 'App' }, { type: 'worker', url: 'https://example.com/sw.js' }]);
    }
    assert.equal(url.pathname, '/json/new');
    assert.equal(init?.method, 'PUT');
    opened.push(decodeURIComponent(url.search.slice(1)));
    return Response.json({ type: 'page' });
  }, fallback: { open: async () => assert.fail('Unexpected OS fallback') } });
  const captured = await bridge.collectTabs();
  assert.equal(captured.source, 'cdp');
  assert.deepEqual(captured.tabs.map(({ url }) => url), [tab.url]);
  const newTab = { ...tab, tabIndex: 2, url: 'https://example.com/new?q=one&next=two#fragment' };
  const localTab = { ...tab, tabIndex: 3, url: 'file:$ROOT_WORK/index.html' };
  const missingPaths: string[] = [];
  assert.deepEqual(await bridge.restoreTabs([tab, newTab, newTab, localTab], (portable) => missingPaths.push(portable)),
    { source: 'cdp', opened: 1, skipped: 2, failed: 1 });
  assert.deepEqual(missingPaths, ['$ROOT_WORK/index.html']);
  assert.deepEqual(opened, [newTab.url]);
});

it('uses the OS fallback if CDP is absent or refuses tab creation', async () => {
  for (const listAvailable of [true, false]) {
    const opened: string[] = [];
    const bridge = new BrowserBridge({ token, fetch: async (input) => {
      if (!listAvailable) throw new Error('Connection refused');
      if (String(input).endsWith('/json')) return Response.json([]);
      return new Response(null, { status: 405 });
    }, fallback: { open: async (url) => { opened.push(url); } } });
    assert.deepEqual(await bridge.restoreTabs([tab, tab, { ...tab, url: 'javascript:alert(1)' }]),
      { source: 'os', opened: 1, skipped: 1, failed: 1 });
    assert.deepEqual(opened, [tab.url]);
  }
});

it('does not replay a restore when the extension disconnects after dispatch', async (test) => {
  let fallbackCalls = 0;
  const bridge = new BrowserBridge({ token, port: 0, fetch: async () => { fallbackCalls++; return Response.json([]); } });
  test.after(() => bridge.close());
  const socket = await connect(await bridge.start());
  socket.once('message', () => socket.terminate());
  await assert.rejects(bridge.restoreTabs([tab]), /disconnected/u);
  assert.equal(fallbackCalls, 0);
});
