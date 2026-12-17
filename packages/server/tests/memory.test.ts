import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { it } from 'node:test';
import { decryptWorkspaceSnapshot, encryptWorkspaceSnapshot } from 'shared/crypto';
import { SYNC_NAMESPACE, type StoredSnapshot, type SyncClientEvents, type SyncServerEvents } from 'shared/realtime';
import { io, type Socket } from 'socket.io-client';
import { createApp } from '../dist/app.js';
import { createMemoryRepository } from '../dist/memory-repository.js';
import { openStorage } from '../dist/storage.js';

const jwtSecret = 'memory-integration-test-secret-at-least-32-bytes';

it('trusts proxy headers and reflects browser origins on HTTP and Socket.IO polling', async (test) => {
  const app = createApp(createMemoryRepository(), jwtSecret);
  app.get('/proxy-test', (request) => ({ ip: request.ip, protocol: request.protocol }));
  test.after(() => app.close());
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const origin = 'https://dashboard.example.test';
  const health = await fetch(`${url}/proxy-test`, {
    headers: { origin, 'x-forwarded-for': '192.0.2.20', 'x-forwarded-proto': 'https' },
  });
  assert.deepEqual(await health.json(), { ip: '192.0.2.20', protocol: 'https' });
  assert.equal(health.headers.get('access-control-allow-origin'), origin);

  const preflight = await fetch(`${url}/snapshots`, {
    method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, content-type' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'authorization, content-type');

  const polling = await fetch(`${url}/socket.io/?EIO=4&transport=polling`, { headers: { origin } });
  assert.equal(polling.status, 200);
  assert.equal(polling.headers.get('access-control-allow-origin'), origin);
  assert.match(await polling.text(), /^0\{.*"upgrades":\["websocket"\]/u);
});

it('falls back to a healthy in-memory store when a PostgreSQL endpoint drops the connection', async (test) => {
  const listener = createServer((socket) => socket.destroy());
  const listening = once(listener, 'listening');
  listener.listen(0, '127.0.0.1');
  await listening;
  test.after(() => new Promise<void>((resolve) => listener.close(() => resolve())));
  const address = listener.address();
  assert.ok(address && typeof address === 'object');
  const url = `postgresql://unused:unused@127.0.0.1:${address.port}/workspace_sync`;
  await assert.rejects(openStorage(url, false), /PostgreSQL connection failed at startup/u);
  await assert.rejects(openStorage('memory://', false), /Production requires a PostgreSQL DATABASE_URL/u);
  const storage = await openStorage(url);
  assert.equal(storage.mode, 'In-Memory');
  const app = createApp(storage.repository, jwtSecret);
  app.addHook('onClose', () => storage.close());
  test.after(() => app.close());
  assert.equal((await app.inject('/health')).statusCode, 200);
});

it('uses the same device authentication and encrypted snapshot APIs in memory', { timeout: 15_000 }, async (test) => {
  const storage = await openStorage('memory://local');
  assert.equal(storage.mode, 'In-Memory');
  const app = createApp(storage.repository, jwtSecret);
  app.addHook('onClose', () => storage.close());
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const clients: Array<Socket<SyncServerEvents, SyncClientEvents>> = [];
  test.after(async () => {
    for (const client of clients) client.disconnect();
    await app.close();
  });

  function request(url: string, payload?: object, token?: string) {
    return app.inject({ url, method: payload ? 'POST' : 'GET', payload,
      headers: token ? { Authorization: `Bearer ${token}` } : undefined });
  }

  const password = 'local testing password';
  const email = 'memory-test@example.com';
  const outsider = 'other-memory-test@example.com';
  const device = { deviceName: 'Desktop', osType: 'win32',
    publicKey: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }) };
  assert.equal((await request('/auth/register', { email, password })).statusCode, 201);
  assert.equal((await request('/auth/register', { email: email.toUpperCase(), password })).statusCode, 409);
  assert.equal((await request('/auth/register', { email: outsider, password })).statusCode, 201);

  async function login(account: string, registration = device) {
    const response = await request('/auth/login', { email: account, password, device: registration });
    assert.equal(response.statusCode, 200);
    return response.json<{ deviceId: string; accessToken: string; refreshToken: string }>();
  }

  let writer = await login(email);
  const reader = await login(email, { ...device, deviceName: 'Laptop', osType: 'darwin' });
  const other = await login(outsider);
  assert.equal((await request('/auth/login', { email: outsider, password, deviceId: writer.deviceId })).statusCode, 401);
  const refresh = { deviceId: writer.deviceId, refreshToken: writer.refreshToken };
  const rotated = await Promise.all([request('/auth/refresh', refresh), request('/auth/refresh', refresh)]);
  assert.deepEqual(rotated.map(({ statusCode }) => statusCode).sort(), [200, 401]);
  const replacement = await request('/auth/login', { email, password, deviceId: writer.deviceId });
  assert.equal(replacement.statusCode, 200);
  assert.equal((await request('/snapshots', undefined, writer.accessToken)).statusCode, 401);
  writer = replacement.json();

  const readerSocket: Socket<SyncServerEvents, SyncClientEvents> = io(origin + SYNC_NAMESPACE, {
    auth: { token: reader.accessToken }, transports: ['websocket'], reconnection: false, autoConnect: false,
  });
  clients.push(readerSocket);
  const connected = once(readerSocket, 'connect');
  readerSocket.connect();
  await connected;

  const snapshot = { tabs: [], terminals: [], editors: [] };
  const envelope = await encryptWorkspaceSnapshot(snapshot, 'local test passphrase');
  const notified = once(readerSocket, 'snapshot:available');
  const saved = await request('/snapshots', envelope, writer.accessToken);
  assert.equal(saved.statusCode, 201);
  const { id } = saved.json<{ id: string }>();
  assert.equal((await notified)[0].id, id);
  assert.equal((await request('/snapshots', envelope, writer.accessToken)).json().id, id);
  const latest = await readerSocket.timeout(2000).emitWithAck('snapshot:pull_latest');
  assert.ok(latest.ok && latest.data);
  const { encryptedPayload, iv, authTag } = latest.data;
  assert.deepEqual(await decryptWorkspaceSnapshot({ encryptedPayload, iv, authTag }, 'local test passphrase'), snapshot);

  const writes = await Promise.all(Array.from({ length: 22 }, () => readerSocket.timeout(2000).emitWithAck('snapshot:push', {
    encryptedPayload: randomBytes(36).toString('base64url'), iv: randomBytes(12).toString('base64url'), authTag,
  })));
  assert.ok(writes.every(({ ok }) => ok));
  type History = { snapshots: StoredSnapshot[]; nextCursor: string | null };
  const first = (await request('/snapshots', undefined, writer.accessToken)).json<History>();
  assert.ok(first.nextCursor);
  const second = (await request(`/snapshots?before=${first.nextCursor}`, undefined, writer.accessToken)).json<History>();
  const retained = [...first.snapshots, ...second.snapshots];
  assert.equal(new Set(retained.map((entry) => entry.id)).size, 20);
  assert.equal(second.nextCursor, null);
  assert.ok(retained.every((entry) => entry.sourceDeviceId === reader.deviceId));
  const newest = await readerSocket.timeout(2000).emitWithAck('snapshot:pull_latest');
  assert.ok(newest.ok && newest.data);
  assert.deepEqual(newest.data, retained[0]);
  assert.deepEqual((await request('/snapshots', undefined, other.accessToken)).json(), { snapshots: [], nextCursor: null });

  const revoked = once(readerSocket, 'disconnect');
  assert.equal((await request(`/auth/devices/${reader.deviceId}/revoke`, { password }, writer.accessToken)).statusCode, 204);
  assert.equal((await revoked)[0], 'io server disconnect');
  assert.equal((await request('/auth/refresh', { deviceId: reader.deviceId, refreshToken: reader.refreshToken })).statusCode, 401);
  assert.equal((await request('/snapshots', undefined, reader.accessToken)).statusCode, 401);
  assert.equal((await request('/snapshots', undefined, writer.accessToken)).json<History>().snapshots.length, 10);
  assert.equal((await request('/auth/logout', { deviceId: writer.deviceId, refreshToken: writer.refreshToken })).statusCode, 204);
  assert.equal((await request('/snapshots', undefined, writer.accessToken)).statusCode, 401);
});
