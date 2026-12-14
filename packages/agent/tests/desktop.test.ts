import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import type { DevelopmentSnapshot, PathMappingNeededEvent } from 'agent/adapters';
import type { WorkspaceSnapshot } from 'shared';
import { decryptWorkspaceSnapshot, encryptWorkspaceSnapshot } from 'shared/crypto';
import { SyncAccount } from '../dist/desktop/account.js';
import { DesktopConfig, serverUrlSchema, signInSchema } from '../dist/desktop/config.js';
import type { SettingsView } from '../dist/desktop/api.js';
import { WorkspaceSync } from '../dist/desktop/sync.js';

const codec = {
  seal: async (value: string) => Buffer.from(value).toString('base64'),
  open: async (ciphertext: string) => Buffer.from(ciphertext, 'base64').toString('utf8'),
};

it('keeps secrets out of renderer settings and retains both concurrent preference changes on disk', async (test) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'workspace-desktop-test-'));
  test.after(() => rm(directory, { recursive: true, force: true }));
  const config = await DesktopConfig.load(directory, codec);
  await config.update({ workspaceRoots: { WORK: directory } }, { passphrase: 'private passphrase', refreshToken: 'private refresh' });
  await Promise.all([
    config.update((current) => ({ preferences: { ...current.preferences, tabs: false } })),
    config.update((current) => ({ preferences: { ...current.preferences, gitWip: true } })),
  ]);
  const output = await readFile(path.join(directory, 'config.json'), 'utf8');
  assert.doesNotMatch(output, /private passphrase|private refresh/u);
  assert.doesNotMatch(JSON.stringify(config.view), /private passphrase|private refresh|encrypted/u);
  const reopened = await DesktopConfig.load(directory, codec);
  assert.equal(reopened.secret('passphrase'), 'private passphrase');
  assert.equal(reopened.secret('refreshToken'), 'private refresh');
  assert.deepEqual(reopened.view.workspaceRoots, { WORK: directory });
  assert.deepEqual(reopened.view.preferences, { tabs: false, terminals: true, editors: true, gitWip: true });
});

it('permits HTTP only for loopback and rejects URL credentials and custom paths', () => {
  assert.equal(serverUrlSchema.parse('http://127.0.0.1:3000/'), 'http://127.0.0.1:3000');
  assert.equal(serverUrlSchema.parse('https://sync.example/'), 'https://sync.example');
  for (const value of ['http://sync.example', 'https://alice:password@sync.example', 'https://sync.example/path', 'file:///config.json']) {
    assert.equal(serverUrlSchema.safeParse(value).success, false);
  }
});

it('submits the device name from the form and preserves the server validation message', {
  skip: !['win32', 'darwin'].includes(process.platform),
}, async (test) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'workspace-account-test-'));
  const config = await DesktopConfig.load(directory, codec);
  const account = new SyncAccount(config, { connection() {}, available() {}, warning() {} });
  test.after(async () => { account.close(); await rm(directory, { recursive: true, force: true }); });
  await config.update({ deviceName: 'Saved device name' });
  const deviceId = randomUUID();
  const form = { serverUrl: 'http://127.0.0.1:1', email: 'user@example.com', password: 'abcdefghijk',
    deviceName: '  New device name  ', register: true };
  const deviceInfo = { deviceName: form.deviceName.trim(), osType: process.platform };
  const requestPaths: string[] = [];
  test.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    requestPaths.push(input.pathname);
    const { email, password, ...data } = JSON.parse(String(init.body));
    assert.equal(email, form.email);
    if (input.pathname === '/auth/register') {
      assert.deepEqual(data, deviceInfo);
      if (password === form.password) {
        return Response.json({ error: 'invalid_request', message: '비밀번호는 12자 이상이어야 합니다.' }, { status: 400 });
      }
      return Response.json({ userId: randomUUID() }, { status: 201 });
    }
    assert.equal(input.pathname, '/auth/login');
    const { publicKey, ...metadata } = data.device;
    assert.match(publicKey, /BEGIN PUBLIC KEY/u);
    assert.deepEqual(metadata, deviceInfo);
    return Response.json({ deviceId, accessToken: 'test-token', refreshToken: 'test-refresh-token', accessExpiresIn: 900 });
  });

  await assert.rejects(account.signIn(signInSchema.parse(form)), { message: '비밀번호는 12자 이상이어야 합니다.' });
  assert.deepEqual(requestPaths, ['/auth/register']);
  assert.equal(config.view.deviceName, 'Saved device name');
  await account.signIn(signInSchema.parse({ ...form, password: 'abcdefghijkl' }));
  assert.deepEqual(requestPaths, ['/auth/register', '/auth/register', '/auth/login']);
  assert.equal(config.view.deviceName, deviceInfo.deviceName);
  assert.equal(config.view.deviceId, deviceId);
});

const settings: SettingsView = {
  serverUrl: 'http://127.0.0.1:3000', deviceName: 'Workstation', workspaceRoots: {}, passphraseConfigured: true,
  preferences: { tabs: true, terminals: false, editors: false, gitWip: false },
};
const tab = { windowId: 1, tabIndex: 0, url: 'https://example.com/', title: 'Example', pinned: false };
const terminal = { app: 'Terminal', portableCwd: '$ROOT_WORK/' as const, lastCommand: null, gitBranch: null };

it('uploads an encrypted snapshot of the selected items and excludes disabled adapters', async () => {
  const operations = new WorkspaceSync({
    setPathNormalizer() {},
    async collectTabs() { return { source: 'extension', tabs: [tab] }; },
    async restoreTabs() { assert.fail('Unexpected browser restore'); },
  }, {
    async push(envelope) {
      assert.deepEqual(await decryptWorkspaceSnapshot(envelope, 'local secret'), { tabs: [tab], terminals: [], editors: [] });
      return { id: 'id', sourceDeviceId: 'device', createdAt: '2026-12-14T00:00:00Z' };
    },
    async pull() { assert.fail('Unexpected download'); },
  }, { log() {}, progress() {}, saved() {} }, () => assert.fail('Disabled development adapters must stay idle'));
  await operations.push(settings, 'local secret');
});

it('decrypts the newest backup, restores only selected items, and forwards missing path notices', async () => {
  const snapshot: WorkspaceSnapshot = { tabs: [tab], terminals: [terminal], editors: [] };
  const envelope = await encryptWorkspaceSnapshot(snapshot, 'local secret');
  const log: string[] = [];
  class Restore extends EventEmitter<{ 'path-mapping-needed': [PathMappingNeededEvent] }> {
    async restore(part: DevelopmentSnapshot) {
      assert.deepEqual(part, { terminals: [terminal], editors: [] });
      this.emit('path-mapping-needed', { message: '경로 매핑 필요', component: 'terminal', reason: 'unmapped-root', portablePath: '$ROOT_WORK/' });
      return { opened: 0, skipped: 1, failed: 0 };
    }
  }
  const operations = new WorkspaceSync({
    setPathNormalizer() {},
    async collectTabs() { assert.fail('Unexpected capture'); },
    async restoreTabs() { assert.fail('Disabled browser restore'); },
  }, {
    async push() { assert.fail('Unexpected upload'); },
    async pull() { return { envelope, createdAt: '2026-12-14T00:00:00Z' }; },
  }, { log(_level, message) { log.push(message); }, progress() {}, saved() {} }, () => ({
    capture: { async capture() { assert.fail('Unexpected desktop capture'); } }, restore: new Restore(),
  }));
  await operations.pull({ ...settings, preferences: { ...settings.preferences, tabs: false, terminals: true } }, 'local secret');
  assert.ok(log.some((message) => message.includes('경로 매핑 필요 · $ROOT_WORK/')));
  await assert.rejects(operations.pull(settings, 'wrong passphrase'), /마스터 패스프레이즈/u);
});
