import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { after, afterEach, before, describe, it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { decodeJwt, SignJWT } from 'jose';
import pg from 'pg';
import type { WorkspaceSnapshot } from 'shared';
import { decryptWorkspaceSnapshot, encryptWorkspaceSnapshot } from 'shared/crypto';
import { createApp } from '../dist/app.js';
import { createPool, initializeDatabase } from '../dist/db.js';
import { readEnv } from '../dist/env.js';

const jwtSecret = 'integration-test-secret-32-bytes-or-longer';
const password = 'account password for testing';
const device = {
  deviceName: 'Test workstation',
  osType: 'win32',
  publicKey: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }),
};

describe('server environment', () => {
  const env = {
    JWT_SECRET: '가'.repeat(11),
    DATABASE_URL: 'postgresql://workspace_sync:password@localhost/workspace_sync',
    PORT: '3000',
  };

  it('enforces byte length, a supported storage URL and a decimal TCP port', () => {
    assert.equal(readEnv(env).PORT, 3000);
    for (const DATABASE_URL of ['memory://', 'memory://local']) {
      assert.equal(readEnv({ ...env, DATABASE_URL }).DATABASE_URL, DATABASE_URL);
    }
    assert.throws(() => readEnv({ ...env, JWT_SECRET: 'a'.repeat(31) }), /JWT_SECRET/u);
    assert.throws(() => readEnv({ ...env, DATABASE_URL: 'https://example.com/db' }), /DATABASE_URL/u);
    for (const PORT of ['0', '65536', ' 3000', '3000\n', '0x50', '1.5', '1e3']) {
      assert.throws(() => readEnv({ ...env, PORT }), /PORT/u);
    }
    assert.throws(() => readEnv({}), /JWT_SECRET, DATABASE_URL, PORT/u);
  });

  it('accepts the database CA as a multiline or escaped PEM value', () => {
    const pem = '-----BEGIN CERTIFICATE-----\nexample\n-----END CERTIFICATE-----';
    assert.equal(readEnv({ ...env, DATABASE_SSL_CA: pem }).DATABASE_SSL_CA, pem);
    assert.equal(readEnv({ ...env, DATABASE_SSL_CA: pem.replaceAll('\n', '\\n') }).DATABASE_SSL_CA, pem);
  });
});

it('enforces PostgreSQL certificate verification despite URL SSL options', async () => {
  const ca = 'certificate from deployment configuration';
  const pool = createPool('postgresql://user:password@db.example.test/sync?sslmode=disable&sslrootcert=unused.pem&application_name=workspace', { ca });
  try {
    const connection = new URL(pool.options.connectionString!);
    assert.equal(connection.searchParams.get('application_name'), 'workspace');
    assert.equal(connection.searchParams.has('sslrootcert'), false);
    assert.deepEqual(new pg.Client(pool.options).ssl, { rejectUnauthorized: true, ca });
  } finally { await pool.end(); }
});

it('limits plaintext PostgreSQL to explicitly allowed loopback development URLs', async (test) => {
  const previousMode = process.env.PGSSLMODE;
  delete process.env.PGSSLMODE;
  test.after(() => {
    if (previousMode === undefined) delete process.env.PGSSLMODE;
    else process.env.PGSSLMODE = previousMode;
  });
  const cases = [
    { url: 'postgres://localhost/sync', allowed: true, plaintext: true },
    { url: 'postgres://[::1]/sync', allowed: true, plaintext: true },
    { url: 'postgres://127.0.0.1/sync', allowed: false, plaintext: false },
    { url: 'postgres://localhost/sync?host=db.example.test', allowed: true, plaintext: false },
    { url: 'postgres://db.example.test/sync?sslmode=no-verify', allowed: true, plaintext: false },
    { url: 'postgresql://localhost/sync?ssl=0', allowed: true, plaintext: false },
  ];
  for (const { url, allowed, plaintext } of cases) {
    const pool = createPool(url, { allowPlaintextLoopback: allowed });
    try {
      const ssl = new pg.Client(pool.options).ssl;
      if (plaintext) assert.equal(ssl, false, url);
      else assert.deepEqual(ssl, { rejectUnauthorized: true, ca: undefined }, url);
    } finally { await pool.end(); }
  }

  process.env.PGSSLMODE = 'verify-full';
  const pool = createPool('postgres://localhost/sync', { allowPlaintextLoopback: true });
  try { assert.deepEqual(new pg.Client(pool.options).ssl, { rejectUnauthorized: true, ca: undefined }); }
  finally { await pool.end(); }
});

describe('device sessions and snapshot relay', () => {
  const db = new PGlite();
  let server: ReturnType<typeof createApp> | undefined;

  before(() => initializeDatabase((sql) => db.exec(sql)), { timeout: 30_000 });

  afterEach(async () => { await server?.close(); server = undefined; });
  after(async () => db.close());

  async function startApp() {
    server = createApp(db, jwtSecret);
    const origin = await server.listen({ port: 0, host: '127.0.0.1' });

    return (path: string, body?: object, token?: string) => fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(body && { 'Content-Type': 'application/json' }),
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body: body && JSON.stringify(body),
    });
  }

  type Api = Awaited<ReturnType<typeof startApp>>;
  type Session = { accessToken: string; refreshToken: string; deviceId: string };

  async function registerAndLogin(api: Api, email: string): Promise<Session & { userId: string }> {
    const registered = await api('/auth/register', { email, password });
    assert.equal(registered.status, 201);
    const { userId } = await registered.json() as { userId: string };
    const loggedIn = await api('/auth/login', { email, password, device });
    assert.equal(loggedIn.status, 200);
    return { ...await loggedIn.json() as Session, userId };
  }

  it('bootstraps all PostgreSQL tables and preserves stored data when restarted', { timeout: 20_000 }, async () => {
    const api = await startApp();
    const { userId, deviceId, accessToken } = await registerAndLogin(api, 'startup-test@example.com');
    await initializeDatabase((sql) => db.exec(sql));

    const { rows } = await db.query<{ tablename: string; rowsecurity: boolean }>(`
      SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'workspace_sync' ORDER BY tablename`);
    assert.deepEqual(rows, ['devices', 'refresh_sessions', 'users', 'workspace_snapshots']
      .map((tablename) => ({ tablename, rowsecurity: true })));
    assert.equal((await db.query('SELECT id FROM workspace_sync.users WHERE id = $1', [userId])).rows.length, 1);
    assert.equal((await db.query('SELECT device_id FROM workspace_sync.refresh_sessions WHERE device_id = $1', [deviceId])).rows.length, 1);
    assert.equal((await api('/snapshots', undefined, accessToken)).status, 200);

    // Simulate upgrading a database that was created before device revocation and session IDs.
    await db.exec(`ALTER TABLE workspace_sync.devices DROP COLUMN revoked_at;
      ALTER TABLE workspace_sync.refresh_sessions DROP COLUMN session_id;`);
    await initializeDatabase((sql) => db.exec(sql));
    const migrated = await db.query<{ session_id: string }>(
      'SELECT session_id FROM workspace_sync.refresh_sessions WHERE device_id = $1', [deviceId]);
    assert.match(migrated.rows[0].session_id, /^[\da-f-]{36}$/u);
    assert.equal((await api('/snapshots', undefined, accessToken)).status, 401);
    const login = await api('/auth/login', { email: 'startup-test@example.com', password, deviceId });
    assert.equal(login.status, 200);
    assert.equal((await api('/snapshots', undefined, (await login.json() as Session).accessToken)).status, 200);
  });

  it('accepts device information on registration and describes invalid input', { timeout: 20_000 }, async () => {
    const api = await startApp();
    const registration = { email: 'registration-test@example.com', password: 'abcdefghijkl', deviceName: '  My laptop  ', osType: 'darwin' };
    for (const [change, message] of [
      [{ password: 'abcdefghijk' }, '비밀번호는 12자 이상이어야 합니다.'],
      [{ password: 'a'.repeat(129) }, '비밀번호는 128자 이하여야 합니다.'],
      [{ email: 'invalid-email' }, '올바른 이메일 주소를 입력하세요.'],
      [{ deviceName: ' ' }, '기기 이름을 입력하세요.'],
      [{ osType: 'linux' }, '지원하는 기기 운영체제는 win32와 darwin입니다.'],
    ] as const) {
      const response = await api('/auth/register', { ...registration, ...change });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: 'invalid_request', message });
    }
    assert.equal((await api('/auth/register', registration)).status, 201);
  });

  it('issues typed and expiring JWTs and atomically rotates a device refresh token', { timeout: 20_000 }, async () => {
    const api = await startApp();
    const email = 'token-test@example.com';
    const session = await registerAndLogin(api, email);
    const access = decodeJwt(session.accessToken);
    const refresh = decodeJwt(session.refreshToken);
    assert.equal(access.exp! - access.iat!, 900);
    assert.equal(refresh.exp! - refresh.iat!, 2_592_000);
    assert.equal(refresh.device_id, session.deviceId);
    assert.equal(access.sid, refresh.sid);
    assert.equal((await api('/snapshots', undefined, session.refreshToken)).status, 401);
    assert.equal((await api('/auth/login', { email, password: 'invalid-password', device })).status, 401);
    assert.equal((await api('/auth/refresh', {
      deviceId: randomUUID(), refreshToken: session.refreshToken,
    })).status, 401);
    assert.equal((await api('/auth/refresh', {
      deviceId: session.deviceId, refreshToken: session.accessToken,
    })).status, 401);

    const now = Math.floor(Date.now() / 1000);
    const expired = await new SignJWT({ device_id: session.deviceId, sid: access.sid })
      .setProtectedHeader({ alg: 'HS256', typ: 'workspace-access+jwt' })
      .setIssuer('workspace-sync').setAudience('workspace-sync:access')
      .setSubject(session.userId).setJti(randomUUID()).setIssuedAt(now - 901)
      .setExpirationTime(now - 1).sign(new TextEncoder().encode(jwtSecret));
    assert.equal((await api('/snapshots', undefined, expired)).status, 401);

    await db.query(`UPDATE workspace_sync.devices SET last_seen_at = '2000-01-01' WHERE id = $1`,
      [session.deviceId]);
    const refreshRequest = { deviceId: session.deviceId, refreshToken: session.refreshToken };
    const results = await Promise.all([
      api('/auth/refresh', refreshRequest), api('/auth/refresh', refreshRequest),
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 401]);
    const accepted = results.find((result) => result.ok);
    assert.ok(accepted);
    const rotated = await accepted.json() as Session;
    assert.notEqual(rotated.refreshToken, session.refreshToken);
    assert.equal(decodeJwt(rotated.accessToken).sid, access.sid);
    assert.equal((await api('/auth/refresh', refreshRequest)).status, 401);
    const lastSeen = await db.query<{ last_seen_at: Date }>(
      'SELECT last_seen_at FROM workspace_sync.devices WHERE id = $1', [session.deviceId],
    );
    assert.ok(lastSeen.rows[0].last_seen_at.getUTCFullYear() > 2000);

    const loginAgain = await api('/auth/login', { email, password, deviceId: session.deviceId });
    assert.equal(loginAgain.status, 200);
    const replacement = await loginAgain.json() as Session;
    assert.notEqual(decodeJwt(replacement.accessToken).sid, access.sid);
    assert.equal((await api('/snapshots', undefined, rotated.accessToken)).status, 401);
    assert.equal((await api('/auth/refresh', {
      deviceId: session.deviceId, refreshToken: rotated.refreshToken,
    })).status, 401);

    const saved = await db.query<{ password_hash: string }>(
      'SELECT password_hash FROM workspace_sync.users WHERE id = $1', [session.userId],
    );
    assert.match(saved.rows[0].password_hash, /^scrypt-v1:/u);
  });

  it('relays only encrypted data across the same account and enforces device ownership', { timeout: 20_000 }, async () => {
    const api = await startApp();
    const email = 'snapshot-owner@example.com';
    const otherEmail = 'snapshot-other@example.com';
    const owner = await registerAndLogin(api, email);
    const other = await registerAndLogin(api, otherEmail);
    const secondDeviceResponse = await api('/auth/login', {
      email, password, device: { ...device, osType: 'darwin' },
    });
    assert.equal(secondDeviceResponse.status, 200);
    const secondDevice = await secondDeviceResponse.json() as Session;
    assert.equal((await api('/auth/login', {
      email: otherEmail, password, deviceId: owner.deviceId,
    })).status, 401);

    const snapshot = {
      tabs: [{ windowId: 1, tabIndex: 0, url: 'https://example.com/private', title: 'Private', pinned: false }],
      terminals: [],
      editors: [],
    } satisfies WorkspaceSnapshot;
    const envelope = await encryptWorkspaceSnapshot(snapshot, 'client passphrase');
    assert.equal((await api('/snapshots', snapshot, owner.accessToken)).status, 400);
    assert.equal((await api('/snapshots', { ...envelope, userId: other.userId }, owner.accessToken)).status, 400);
    const uploaded = await api('/snapshots', envelope, owner.accessToken);
    assert.equal(uploaded.status, 201);
    const { id } = await uploaded.json() as { id: string };

    const listed = await api('/snapshots', undefined, secondDevice.accessToken);
    assert.equal(listed.status, 200);
    const { snapshots } = await listed.json() as {
      snapshots: Array<typeof envelope & { id: string; sourceDeviceId: string; createdAt: string }>;
    };
    assert.equal(snapshots.length, 1);
    const [{ sourceDeviceId, id: listedId, createdAt, ...storedEnvelope }] = snapshots;
    assert.equal(listedId, id);
    assert.equal(sourceDeviceId, owner.deviceId);
    assert.ok(createdAt);
    assert.deepEqual(storedEnvelope, envelope);
    assert.deepEqual(await decryptWorkspaceSnapshot(storedEnvelope, 'client passphrase'), snapshot);

    const newer = await encryptWorkspaceSnapshot({ ...snapshot, tabs: [] }, 'client passphrase');
    const secondUpload = await api('/snapshots', newer, secondDevice.accessToken);
    assert.equal(secondUpload.status, 201);
    const secondNotice = await secondUpload.json() as { id: string; createdAt: string };
    const history = await api('/snapshots/history', undefined, secondDevice.accessToken);
    assert.equal(history.status, 200);
    assert.deepEqual(await history.json(), { snapshots: [
      { ...secondNotice, sourceDeviceId: secondDevice.deviceId }, { id, sourceDeviceId, createdAt },
    ] });
    const selected = await api(`/snapshots/${id}`, undefined, secondDevice.accessToken);
    assert.equal(selected.status, 200);
    assert.deepEqual(await selected.json(), { id, sourceDeviceId, createdAt, ...envelope });
    assert.equal((await api(`/snapshots/${id}`, undefined, other.accessToken)).status, 404);
    assert.equal((await api('/snapshots/history')).status, 401);
    assert.equal((await api('/snapshots/invalid', undefined, owner.accessToken)).status, 400);

    const otherList = await api('/snapshots', undefined, other.accessToken);
    assert.deepEqual(await otherList.json(), { snapshots: [], nextCursor: null });
    const older = await api(`/snapshots?before=${id}`, undefined, owner.accessToken);
    assert.deepEqual(await older.json(), { snapshots: [], nextCursor: null });
    await assert.rejects(db.query(`
      INSERT INTO workspace_sync.workspace_snapshots
        (user_id, source_device_id, encrypted_payload, iv, auth_tag)
      VALUES ($1, $2, $3, $4, $5)`, [
      other.userId, owner.deviceId, envelope.encryptedPayload, envelope.iv, envelope.authTag,
    ]), { code: '23503' });

    await db.query('DELETE FROM workspace_sync.devices WHERE id = $1', [owner.deviceId]);
    assert.equal((await api('/snapshots', undefined, owner.accessToken)).status, 401);
  });
});
