import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { bridgeAuthPayload, type BridgeRequest } from 'shared/browser-bridge';
import { decryptWorkspaceSnapshot, encryptWorkspaceSnapshot } from 'shared/crypto';
import { PathNormalizer } from 'shared/path-normalizer';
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
  const privateUrl = { ...state, tabIndex: 2, url: 'https://example.com/?project=D%3A%5CProjects%5Cprivate' };
  const privateTitle = { ...state, tabIndex: 3, title: 'Editor — /Users/alex/private' };
  socket.on('message', (raw) => {
    const request = JSON.parse(raw.toString()) as BridgeRequest;
    if (request.type === 'GET_TABS') {
      socket.send(JSON.stringify({ type: 'TABS', id: request.id, windows: [{ windowId, tabs: [state, privateUrl, privateTitle] }] }));
    } else {
      assert.deepEqual(request.windows, [{ windowId, tabs: [state] }]);
      socket.send(JSON.stringify({ type: 'RESTORE_RESULT', id: request.id, result: { opened: 1, skipped: 0, failed: 0 } }));
    }
  });
  assert.deepEqual(await bridge.collectTabs(), {
    source: 'extension', tabs: [tab, { ...privateTitle, windowId, title: '' }],
    privacy: { omittedTabs: 1, clearedTitles: 1 },
  });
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
    { source: 'cdp', opened: 2, skipped: 1, failed: 1 });
  assert.deepEqual(missingPaths, ['$ROOT_WORK/index.html']);
  assert.deepEqual(opened, [newTab.url, newTab.url]);
});

it('encrypts only safe CDP tab data and continues to serialize mapped file URLs', async (test) => {
  const root = await mkdtemp(path.join(tmpdir(), 'mastersync-browser-'));
  test.after(() => rm(root, { recursive: true, force: true }));
  const safeUrl = 'https://example.com/docs?next=https%3A%2F%2Fexample.com%2Fguide#!/settings';
  const bridge = new BrowserBridge({
    token, pathNormalizer: new PathNormalizer({ work: root }),
    fetch: async () => Response.json([
      { type: 'page', url: 'https://example.com/#source=%252Fcustom%252Fprivate' },
      { type: 'page', url: tab.url, title: 'Editor — %5C%5Cserver%5Cshare%5Cprivate' },
      { type: 'page', url: safeUrl, title: 'Guide / Help' },
      { type: 'page', url: pathToFileURL(path.join(root, 'index.html')).href, title: `Editor — ${root}` },
    ]),
  });

  const { source, tabs, privacy } = await bridge.collectTabs();
  assert.equal(source, 'cdp');
  assert.deepEqual(privacy, { omittedTabs: 1, clearedTitles: 1 });
  const passphrase = 'local secret';
  const encrypted = await encryptWorkspaceSnapshot({ tabs, terminals: [], editors: [] }, passphrase);
  const decoded = await decryptWorkspaceSnapshot(encrypted, passphrase);
  assert.ok('tabs' in decoded);
  assert.deepEqual(decoded.tabs.map(({ url, title }) => ({ url, title })), [
    { url: tab.url, title: '' },
    { url: safeUrl, title: 'Guide / Help' },
    { url: 'file:$ROOT_WORK/index.html', title: '' },
  ]);
});

it('does not navigate to local paths embedded in web URLs from earlier backups', async () => {
  const bridge = new BrowserBridge({ token, fetch: async () => assert.fail('Unexpected browser request') });
  const earlierTab = { ...tab, url: 'https://example.com/?path=%2FUsers%2Falex%2Fprivate' };
  assert.deepEqual(await bridge.restoreTabs([earlierTab]), { source: 'unavailable', opened: 0, skipped: 0, failed: 1 });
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
      { source: 'os', opened: 2, skipped: 0, failed: 1 });
    assert.deepEqual(opened, [tab.url, tab.url]);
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

it('does not report a duplicate of a failed CDP restore as an open tab', async () => {
  let attempts = 0;
  const bridge = new BrowserBridge({ token, fetch: async (input) => {
    if (String(input).endsWith('/json')) return Response.json([]);
    attempts++;
    return new Response(null, { status: 500 });
  } });
  assert.deepEqual(await bridge.restoreTabs([tab, { ...tab, windowId: 6 }]),
    { source: 'cdp', opened: 0, skipped: 0, failed: 2 });
  assert.equal(attempts, 2);
});

it('does not choose a profile or use a fallback when several extensions are connected', async (test) => {
  const bridge = new BrowserBridge({ token, port: 0, fetch: async () => assert.fail('Unexpected CDP fallback') });
  test.after(() => bridge.close());
  const port = await bridge.start();
  await connect(port);
  await connect(port);
  await assert.rejects(bridge.collectTabs(), /프로필/u);
  await assert.rejects(bridge.restoreTabs([tab]), /프로필/u);
});
