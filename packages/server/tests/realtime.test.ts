import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { it, type TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { decodeJwt, SignJWT } from 'jose';
import { io, type Socket } from 'socket.io-client';
import { MAX_ENCRYPTED_PAYLOAD_LENGTH, type EncryptedWorkspaceSnapshot, type WorkspaceSnapshot } from 'shared';
import { decryptWorkspaceSnapshot, encryptWorkspaceSnapshot } from 'shared/crypto';
import {
  SYNC_NAMESPACE, type OnlineDevice, type SnapshotNotice, type SyncClientEvents, type SyncServerEvents,
} from 'shared/realtime';
import { createApp } from '../dist/app.js';
import { createTokenService } from '../dist/auth/tokens.js';
import type { Database } from '../dist/db.js';

type Client = Socket<SyncServerEvents, SyncClientEvents>;
type Session = { userId: string; accessToken: string; refreshToken: string; deviceId: string };
const secret = 'realtime-integration-secret-of-at-least-32-bytes';
const password = 'account password for realtime integration';
const publicKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });

async function fixture(test: TestContext) {
  const db = new PGlite();
  const ddl = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
  await db.exec(ddl);
  let failHealth = false;
  let failPruning = false;
  const database: Database = {
    query(sql, parameters) {
      if (failHealth && sql === 'SELECT 1') throw new Error('Private database error');
      return db.query(sql, parameters);
    },
    transaction(operation) {
      return db.transaction((tx) => operation({
        query(sql, parameters) {
          if (failPruning && sql.includes('DELETE FROM workspace_sync.workspace_snapshots')) {
            throw new Error('Private pruning error');
          }
          return tx.query(sql, parameters);
        },
      }));
    },
  };
  const app = createApp(database, secret);
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const clients: Client[] = [];
  test.after(async () => {
    for (const client of clients) client.disconnect();
    await app.close();
    await db.close();
  });

  function socket(token?: string, transport: 'websocket' | 'polling' = 'websocket'): Client {
    const client: Client = io(origin + SYNC_NAMESPACE, {
      autoConnect: false, forceNew: true, reconnection: false, transports: [transport], auth: { token },
    });
    clients.push(client);
    return client;
  }

  function http(route: string, body?: object, accessToken?: string) {
    return fetch(origin + route, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(body && { 'Content-Type': 'application/json' }),
        ...(accessToken && { Authorization: `Bearer ${accessToken}` }),
      },
      body: body && JSON.stringify(body),
    });
  }

  async function login(email: string, deviceName: string, userId?: string): Promise<Session> {
    if (!userId) {
      const registration = await http('/auth/register', { email, password });
      assert.equal(registration.status, 201);
      ({ userId } = await registration.json() as { userId: string });
    }
    const response = await http('/auth/login', { email, password, device: { deviceName, osType: 'win32', publicKey } });
    assert.equal(response.status, 200);
    return { ...await response.json() as Omit<Session, 'userId'>, userId };
  }
  return { app, db, http, login, socket, setFailure: (failure: 'health' | 'prune', value: boolean) => {
    if (failure === 'health') failHealth = value;
    else failPruning = value;
  } };
}

function connect(client: Client) {
  return new Promise<void>((resolve, reject) => {
    client.once('connect', resolve);
    client.once('connect_error', reject);
    client.connect();
  });
}

function presence(client: Client) {
  return new Promise<OnlineDevice[]>((resolve) => { client.once('devices:presence', resolve); });
}

function disconnected(client: Client) {
  return new Promise<void>((resolve) => { client.once('disconnect', () => resolve()); });
}

function deviceIds(devices: OnlineDevice[]) {
  return devices.map(({ deviceId }) => deviceId).sort();
}

function randomEnvelope(): EncryptedWorkspaceSnapshot {
  return { encryptedPayload: randomBytes(36).toString('base64url'), iv: randomBytes(12).toString('base64url'),
    authTag: randomBytes(16).toString('base64url') };
}

it('authenticates /sync sockets and isolates presence by user and device', { timeout: 20_000 }, async (test) => {
  const { login, socket } = await fixture(test);
  const owner = await login('presence-owner@example.com', 'Desktop');
  const peer = await login('presence-owner@example.com', 'Laptop', owner.userId);
  const other = await login('presence-other@example.com', 'Other account');
  const removed = await createTokenService(secret).issue({ userId: owner.userId, deviceId: randomUUID(), sessionId: randomUUID() });

  for (const token of [undefined, 'wrong-token', owner.refreshToken, removed.credentials.accessToken]) {
    await assert.rejects(connect(socket(token)), { message: 'invalid_access_token' });
  }

  const outside = socket(other.accessToken);
  const otherPresence = presence(outside);
  await connect(outside);
  assert.deepEqual(deviceIds(await otherPresence), [other.deviceId]);
  const unexpected: OnlineDevice[][] = [];
  outside.on('devices:presence', (devices) => { unexpected.push(devices); });

  const desktop = socket(owner.accessToken);
  const desktopInitial = presence(desktop);
  await connect(desktop);
  assert.deepEqual(await desktopInitial, [{ deviceId: owner.deviceId, deviceName: 'Desktop', osType: 'win32' }]);

  const laptop = socket(peer.accessToken);
  const joined = presence(desktop);
  await connect(laptop);
  const expected = [owner.deviceId, peer.deviceId].sort();
  assert.deepEqual(deviceIds(await joined), expected);

  const mirror = socket(owner.accessToken);
  const duplicate = presence(laptop);
  await connect(mirror);
  assert.deepEqual(deviceIds(await duplicate), expected);
  const stillPresent = presence(laptop);
  desktop.disconnect();
  assert.deepEqual(deviceIds(await stillPresent), expected);
  const left = presence(laptop);
  mirror.disconnect();
  assert.deepEqual(deviceIds(await left), [peer.deviceId]);
  assert.deepEqual(await outside.timeout(3000).emitWithAck('snapshot:pull_latest'), { ok: true, data: null });
  assert.deepEqual(unexpected, []);
});

it('announces only to other devices and returns the latest encrypted payload', { timeout: 20_000 }, async (test) => {
  const { db, login, socket } = await fixture(test);
  const owner = await login('relay-owner@example.com', 'Desktop');
  const peer = await login('relay-owner@example.com', 'Laptop', owner.userId);
  const other = await login('relay-other@example.com', 'Other account');
  const desktop = socket(owner.accessToken);
  const mirror = socket(owner.accessToken);
  const laptop = socket(peer.accessToken);
  const outside = socket(other.accessToken);
  await Promise.all([desktop, mirror, laptop, outside].map(connect));
  const unexpected: SnapshotNotice[] = [];
  for (const client of [desktop, mirror, outside]) client.on('snapshot:available', (value) => { unexpected.push(value); });
  const notices: SnapshotNotice[] = [];
  laptop.on('snapshot:available', (value) => { notices.push(value); });

  const snapshot: WorkspaceSnapshot = { terminals: [], editors: [], tabs: [
    { windowId: 1, tabIndex: 0, title: 'Private', url: 'https://example.com/private', pinned: true },
  ] };
  const envelope = await encryptWorkspaceSnapshot(snapshot, 'test master passphrase');
  const invalid = { ...envelope, userId: other.userId };
  assert.deepEqual(await desktop.timeout(3000).emitWithAck('snapshot:push', invalid),
    { ok: false, error: 'invalid_snapshot_envelope' });
  const pushed = await desktop.timeout(3000).emitWithAck('snapshot:push', envelope);
  assert.ok(pushed.ok);
  assert.deepEqual(await mirror.timeout(3000).emitWithAck('snapshot:push', envelope), pushed);
  const pulled = await laptop.timeout(3000).emitWithAck('snapshot:pull_latest');
  assert.ok(pulled.ok && pulled.data);
  const { id, createdAt, sourceDeviceId, ...ciphertext } = pulled.data;
  assert.deepEqual(pushed.data, { id, createdAt, sourceDeviceId });
  assert.equal(sourceDeviceId, owner.deviceId);
  assert.deepEqual(ciphertext, envelope);
  assert.deepEqual(await decryptWorkspaceSnapshot(ciphertext, 'test master passphrase'), snapshot);
  assert.deepEqual(await outside.timeout(3000).emitWithAck('snapshot:pull_latest'), { ok: true, data: null });
  assert.deepEqual(await mirror.timeout(3000).emitWithAck('snapshot:pull_latest'), pulled);
  assert.deepEqual(notices, [pushed.data]);
  assert.deepEqual(unexpected, []);

  await db.query('DELETE FROM workspace_sync.devices WHERE id = $1', [peer.deviceId]);
  assert.deepEqual(await laptop.timeout(3000).emitWithAck('snapshot:pull_latest'), { ok: false, error: 'invalid_access_token' });
});

it('retains exactly the latest 20 snapshots across concurrent HTTP and socket writes', { timeout: 20_000 }, async (test) => {
  const { db, http, login, socket } = await fixture(test);
  const writer = await login('retain-owner@example.com', 'Desktop');
  const peer = await login('retain-owner@example.com', 'Mobile', writer.userId);
  const other = await login('retain-other@example.com', 'Other account');
  const desktop = socket(writer.accessToken);
  const laptop = socket(peer.accessToken);
  await Promise.all([desktop, laptop].map(connect));
  const otherSaved = await http('/snapshots', randomEnvelope(), other.accessToken);
  assert.equal(otherSaved.status, 201);
  const { id: otherId } = await otherSaved.json() as { id: string };

  await Promise.all(Array.from({ length: 27 }, async (_, i) => {
    const envelope = randomEnvelope();
    if (i % 3 === 0) {
      assert.equal((await http('/snapshots', envelope, writer.accessToken)).status, 201);
    } else {
      const reply = await (i % 3 === 1 ? desktop : laptop).timeout(6000).emitWithAck('snapshot:push', envelope);
      assert.ok(reply.ok);
    }
  }));
  const rows = await db.query<{ id: string; user_id: string }>(`
    SELECT id, user_id FROM workspace_sync.workspace_snapshots ORDER BY created_at DESC, id DESC`);
  const retained = rows.rows.filter(({ user_id }) => user_id === writer.userId);
  assert.equal(retained.length, 20);
  assert.deepEqual(rows.rows.filter(({ user_id }) => user_id === other.userId).map(({ id }) => id), [otherId]);
  const latest = await desktop.timeout(3000).emitWithAck('snapshot:pull_latest');
  assert.ok(latest.ok && latest.data);
  assert.equal(latest.data.id, retained[0].id);
});

it('exposes health and rolls back failed stores before notifying clients', { timeout: 20_000 }, async (test) => {
  const { db, http, login, socket, setFailure } = await fixture(test);
  const health = await http('/health');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });
  setFailure('health', true);
  const unavailable = await http('/health');
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { status: 'unavailable' });

  const owner = await login('failure-owner@example.com', 'Desktop');
  const peer = await login('failure-owner@example.com', 'Mobile', owner.userId);
  const desktop = socket(owner.accessToken);
  const laptop = socket(peer.accessToken);
  await Promise.all([desktop, laptop].map(connect));
  const notices: SnapshotNotice[] = [];
  laptop.on('snapshot:available', (value) => { notices.push(value); });
  const envelope = randomEnvelope();
  setFailure('prune', true);
  assert.deepEqual(await desktop.timeout(3000).emitWithAck('snapshot:push', envelope), { ok: false, error: 'internal_error' });
  assert.equal((await db.query('SELECT id FROM workspace_sync.workspace_snapshots')).rows.length, 0);
  assert.deepEqual(await laptop.timeout(3000).emitWithAck('snapshot:pull_latest'), { ok: true, data: null });
  assert.deepEqual(notices, []);

  setFailure('prune', false);
  const recovered = await desktop.timeout(3000).emitWithAck('snapshot:push', envelope);
  assert.ok(recovered.ok);
  const latest = await laptop.timeout(3000).emitWithAck('snapshot:pull_latest');
  assert.ok(latest.ok && latest.data);
  assert.equal(latest.data.id, recovered.data.id);
  assert.deepEqual(notices, [recovered.data]);
});

it('accepts the full encrypted envelope size over Socket.IO polling', { timeout: 20_000 }, async (test) => {
  const { login, socket } = await fixture(test);
  const owner = await login('polling-owner@example.com', 'Desktop');
  const client = socket(owner.accessToken, 'polling');
  await connect(client);
  const envelope = { ...randomEnvelope(), encryptedPayload: 'A'.repeat(MAX_ENCRYPTED_PAYLOAD_LENGTH) };
  const pushed = await client.timeout(5000).emitWithAck('snapshot:push', envelope);
  assert.ok(pushed.ok);
  const pulled = await client.timeout(5000).emitWithAck('snapshot:pull_latest');
  assert.deepEqual(pulled, { ok: true, data: { ...pushed.data, ...envelope } });
});

it('removes expired devices from presence and closes with a live WebSocket', { timeout: 20_000 }, async (test) => {
  const { app, login, socket } = await fixture(test);
  const owner = await login('expire-owner@example.com', 'Desktop');
  const peer = await login('expire-owner@example.com', 'Laptop', owner.userId);
  const watcher = socket(owner.accessToken);
  await connect(watcher);

  const now = Math.floor(Date.now() / 1000);
  const shortToken = await new SignJWT({ device_id: peer.deviceId, sid: decodeJwt(peer.accessToken).sid })
    .setProtectedHeader({ alg: 'HS256', typ: 'workspace-access+jwt' })
    .setIssuer('workspace-sync').setAudience('workspace-sync:access')
    .setSubject(peer.userId).setJti(randomUUID()).setIssuedAt(now)
    .setExpirationTime(now + 3).sign(new TextEncoder().encode(secret));
  const expiring = socket(shortToken);
  const joined = presence(watcher);
  const expired = disconnected(expiring);
  await connect(expiring);
  assert.deepEqual(deviceIds(await joined), [owner.deviceId, peer.deviceId].sort());
  const left = presence(watcher);
  await expired;
  assert.deepEqual(deviceIds(await left), [owner.deviceId]);

  const stopped = disconnected(watcher);
  await app.close();
  await stopped;
});

it('lists offline devices, restricts revocation to the account and terminates a lost device without deleting its backups',
  { timeout: 20_000 }, async (test) => {
    const { db, http, login, socket } = await fixture(test);
    const email = 'revocation-owner@example.com';
    const owner = await login(email, 'Desktop');
    const lost = await login(email, 'Lost laptop', owner.userId);
    const offline = await login(email, 'Offline laptop', owner.userId);
    const outsider = await login('revocation-other@example.com', 'Other');
    assert.equal((await http('/auth/devices')).status, 401);
    const list = async () => (await http('/auth/devices', undefined, owner.accessToken)).json();
    const devices = (await list()).devices;
    assert.deepEqual(deviceIds(devices), [owner.deviceId, lost.deviceId, offline.deviceId].sort());
    for (const device of devices) {
      assert.deepEqual(Object.keys(device).sort(), ['deviceId', 'deviceName', 'lastSeenAt', 'osType', 'revokedAt']);
      assert.equal(device.revokedAt, null);
    }

    const revoke = `/auth/devices/${lost.deviceId}/revoke`;
    assert.equal((await http(revoke, { password }, outsider.accessToken)).status, 404);
    assert.equal((await http(revoke, { password: 'wrong' }, owner.accessToken)).status, 403);
    assert.equal((await http(`/auth/devices/${owner.deviceId}/revoke`, { password }, owner.accessToken)).status, 409);
    const backup = await http('/snapshots', randomEnvelope(), lost.accessToken);
    assert.equal(backup.status, 201);
    const { id } = await backup.json();

    const watcher = socket(owner.accessToken);
    await connect(watcher);
    const joined = presence(watcher);
    const laptop = socket(lost.accessToken);
    await connect(laptop);
    assert.deepEqual(deviceIds(await joined), [owner.deviceId, lost.deviceId].sort());
    const closed = disconnected(laptop);
    const left = presence(watcher);
    const [revoked, refreshed] = await Promise.all([
      http(revoke, { password }, owner.accessToken),
      http('/auth/refresh', { deviceId: lost.deviceId, refreshToken: lost.refreshToken }),
    ]);
    assert.equal(revoked.status, 204);
    await closed;
    assert.deepEqual(deviceIds(await left), [owner.deviceId]);
    if (refreshed.ok) {
      const result = await refreshed.json() as Session;
      assert.equal((await http(`/snapshots/${id}`, undefined, result.accessToken)).status, 401);
      assert.equal((await http('/auth/refresh', { deviceId: lost.deviceId, refreshToken: result.refreshToken })).status, 401);
    } else assert.equal(refreshed.status, 401);

    assert.equal((await http('/snapshots', randomEnvelope(), lost.accessToken)).status, 401);
    assert.equal((await http('/auth/login', { email, password, deviceId: lost.deviceId })).status, 401);
    await assert.rejects(connect(socket(lost.accessToken)), { message: 'invalid_access_token' });
    assert.equal((await http(`/snapshots/${id}`, undefined, owner.accessToken)).status, 200);
    assert.ok((await list()).devices.find((device: OnlineDevice) => device.deviceId === lost.deviceId).revokedAt);
    assert.equal((await db.query('SELECT 1 FROM workspace_sync.refresh_sessions WHERE device_id = $1', [lost.deviceId])).rows.length, 0);
  });

it('logs out the current session and leaves a later sign-in valid when logout is retried', { timeout: 20_000 }, async (test) => {
  const { http, login, socket } = await fixture(test);
  const email = 'logout-owner@example.com';
  const session = await login(email, 'Desktop');
  const client = socket(session.accessToken);
  await connect(client);
  const ended = disconnected(client);
  const logout = { deviceId: session.deviceId, refreshToken: session.refreshToken };
  assert.equal((await http('/auth/logout', logout)).status, 204);
  await ended;
  assert.equal((await http('/auth/refresh', logout)).status, 401);
  assert.equal((await http('/snapshots', undefined, session.accessToken)).status, 401);
  const loginAgain = await http('/auth/login', { email, password, deviceId: session.deviceId });
  assert.equal(loginAgain.status, 200);
  const replacement = await loginAgain.json() as Session;
  assert.equal((await http('/auth/logout', logout)).status, 204);
  assert.equal((await http('/snapshots', undefined, replacement.accessToken)).status, 200);
});
