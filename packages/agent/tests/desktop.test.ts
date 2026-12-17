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

it('requests server-side logout and clears local credentials even if the server cannot be reached', async (test) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'workspace-logout-test-'));
  const config = await DesktopConfig.load(directory, codec);
  const statuses: string[] = [];
  const account = new SyncAccount(config, { connection(status) { statuses.push(status); }, available() {}, warning() {} });
  test.after(async () => { account.close(); await rm(directory, { recursive: true, force: true }); });
  const deviceId = randomUUID();
  const serverUrl = 'https://sync.example';
  let online = true;
  const requests: object[] = [];
  test.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    assert.equal(url.href, `${serverUrl}/auth/logout`);
    requests.push(JSON.parse(String(options.body)));
    if (!online) throw new Error('Offline');
    return new Response(null, { status: 204 });
  });

  await config.update({ serverUrl, deviceId }, { refreshToken: 'online-test-refresh' });
  await account.signOut();
  assert.equal(config.secret('refreshToken'), undefined);
  await config.update({}, { refreshToken: 'offline-test-refresh' });
  online = false;
  await assert.rejects(account.signOut(), /서버 세션 폐기를 확인하지 못했습니다/u);
  assert.deepEqual(requests, [{ deviceId, refreshToken: 'online-test-refresh' }, { deviceId, refreshToken: 'offline-test-refresh' }]);
  assert.equal((await DesktopConfig.load(directory, codec)).secret('refreshToken'), undefined);
  assert.deepEqual(statuses, ['signed-out', 'signed-out']);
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
    async enqueue(envelope) {
      assert.deepEqual(await decryptWorkspaceSnapshot(envelope, 'local secret'), { tabs: [tab], terminals: [], editors: [] });
      return { id: 'id', sourceDeviceId: 'device', createdAt: '2026-12-14T00:00:00Z' };
    },
    async pull() { assert.fail('Unexpected download'); },
  }, { log() {}, progress() {}, saved() {} }, () => assert.fail('Disabled development adapters must stay idle'));
  await operations.push(settings, 'local secret');
});

it('keeps the previous backup when capture produces no backup items', async () => {
  const scenarios: {
    browserSource: 'unavailable' | 'extension';
    editors: DevelopmentSnapshot['editors'];
    omittedTabs?: number;
  }[] = [
    { browserSource: 'unavailable', editors: [] },
    { browserSource: 'extension', editors: [] },
    { browserSource: 'extension', editors: [{ ide: 'vscode', projects: [] }] },
    { browserSource: 'extension', editors: [], omittedTabs: 2 },
  ];

  for (const { browserSource, editors, omittedTabs } of scenarios) {
    const warnings: string[] = [];
    const operations = new WorkspaceSync({
      setPathNormalizer() {},
      async collectTabs() {
        const privacy = omittedTabs === undefined ? undefined : { omittedTabs, clearedTitles: 0 };
        return { source: browserSource, tabs: [], privacy };
      },
      async restoreTabs() { assert.fail('Unexpected browser restore'); },
    }, {
      async enqueue() { assert.fail('An empty capture must not replace the previous backup'); },
      async pull() { assert.fail('Unexpected download'); },
    }, {
      log(level, message) { if (level === 'warning') warnings.push(message); },
      progress() {},
      saved() { assert.fail('An empty capture must not update the backup timestamp'); },
    }, () => ({
      capture: { async capture() {
        return { snapshot: { terminals: [], editors }, issues: [] };
      } },
      get restore(): never { assert.fail('Unexpected development restore'); },
    }));

    await assert.rejects(operations.push({
      ...settings, preferences: { ...settings.preferences, terminals: true, editors: true },
    }, 'local secret'), /수집된 항목이 없어 기존 백업을 유지했습니다/u);
    if (omittedTabs) assert.deepEqual(warnings, [`로컬 경로가 포함된 브라우저 탭 ${omittedTabs}개를 백업에서 제외했습니다.`]);
  }
});

it('uploads captured items when another selected collector fails', async () => {
  const warnings: string[] = [];
  let uploads = 0;
  const operations = new WorkspaceSync({
    setPathNormalizer() {},
    async collectTabs() { throw new Error('Browser capture failed'); },
    async restoreTabs() { assert.fail('Unexpected browser restore'); },
  }, {
    async enqueue(envelope) {
      uploads++;
      assert.deepEqual(await decryptWorkspaceSnapshot(envelope, 'local secret'), { tabs: [], terminals: [terminal], editors: [] });
      return { id: 'id', sourceDeviceId: 'device', createdAt: '2026-12-14T00:00:00Z' };
    },
    async pull() { assert.fail('Unexpected download'); },
  }, { log(level, message) { if (level === 'warning') warnings.push(message); }, progress() {}, saved() {} }, () => ({
    capture: { async capture() { return { snapshot: { terminals: [terminal], editors: [] }, issues: [] }; } },
    get restore(): never { assert.fail('Unexpected development restore'); },
  }));

  await operations.push({ ...settings, preferences: { ...settings.preferences, terminals: true } }, 'local secret');
  assert.equal(uploads, 1);
  assert.ok(warnings.some((message) => message.includes('브라우저 탭을 수집하지 못했습니다.')));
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
    async enqueue() { assert.fail('Unexpected upload'); },
    async pull() { return { envelope, createdAt: '2026-12-14T00:00:00Z' }; },
  }, { log(_level, message) { log.push(message); }, progress() {}, saved() {} }, () => ({
    capture: { async capture() { assert.fail('Unexpected desktop capture'); } }, restore: new Restore(),
  }));
  const result = await operations.pull({ ...settings, preferences: { ...settings.preferences, tabs: false, terminals: true } }, 'local secret');
  assert.equal(result.status, 'failed');
  assert.equal(result.progress, 0);
  assert.ok(log.some((message) => message.includes('경로 매핑 필요 · $ROOT_WORK/')));
  await assert.rejects(operations.pull(settings, 'wrong passphrase'), /마스터 패스프레이즈/u);
});

it('reports failed, partial, complete and empty restores from the selected item outcomes', async () => {
  const snapshot: WorkspaceSnapshot = { tabs: [tab], terminals: [terminal], editors: [] };
  const envelope = await encryptWorkspaceSnapshot(snapshot, 'local secret');
  const scenarios = [
    { browser: 'reject', development: 'reject', status: 'failed', progress: 0, level: 'error' },
    { browser: 'unavailable', development: 'fail', status: 'failed', progress: 0, level: 'error' },
    { browser: 'open', development: 'fail', status: 'partial', progress: 50, level: 'warning' },
    { browser: 'duplicate', development: 'skip', status: 'partial', progress: 50, level: 'warning' },
    { browser: 'duplicate', development: 'disable', status: 'completed', progress: 100, level: 'success' },
    { browser: 'cdp', development: 'disable', status: 'layout-limited', progress: 100, level: 'warning' },
    { browser: 'disable', development: 'disable', status: 'empty', progress: 0, level: 'info' },
  ] as const;

  for (const { browser, development, status, progress, level } of scenarios) {
    const logs: string[] = [];
    class Restore extends EventEmitter<{ 'path-mapping-needed': [PathMappingNeededEvent] }> {
      async restore() {
        assert.notEqual(development, 'disable');
        if (development === 'reject') throw new Error('Development adapter unavailable');
        return { opened: 0, skipped: Number(development === 'skip'), failed: Number(development === 'fail') };
      }
    }
    const operations = new WorkspaceSync({
      setPathNormalizer() {},
      async collectTabs() { assert.fail('Unexpected capture'); },
      restoreTabs() {
        assert.notEqual(browser, 'disable');
        if (browser === 'reject') throw new Error('Browser adapter unavailable');
        return Promise.resolve({ source: browser === 'unavailable' || browser === 'cdp' ? browser : 'extension' as const,
          opened: Number(browser === 'open' || browser === 'cdp'), skipped: Number(browser === 'duplicate'), failed: Number(browser === 'unavailable') });
      },
    }, {
      async enqueue() { assert.fail('Unexpected upload'); },
      async pull() { return { envelope, createdAt: '2026-12-14T00:00:00Z' }; },
    }, { log(level) { logs.push(level); }, progress() {}, saved() {} }, () => ({
      capture: { async capture() { assert.fail('Unexpected desktop capture'); } }, restore: new Restore(),
    }));
    const outcome = await operations.pull({ ...settings, preferences: {
      ...settings.preferences, tabs: browser !== 'disable', terminals: development !== 'disable', editors: true,
    } }, 'local secret');
    assert.equal(outcome.status, status, `${browser} / ${development}`);
    assert.equal(outcome.progress, progress);
    assert.equal(logs.at(-1), level);
  }
});

it('counts a Git snapshot with no local mapping as an unsuccessful restore', async () => {
  const envelope = await encryptWorkspaceSnapshot({ tabs: [], terminals: [], editors: [], git: [{
    portablePath: '$ROOT_WORK/', metadata: { repoUrl: null, branchName: 'main', commitHash: 'a'.repeat(40), hasUncommittedChanges: false, wipBranchName: null },
  }] }, 'local secret');
  const logs: string[] = [];
  const operations = new WorkspaceSync({
    setPathNormalizer() {},
    async collectTabs() { assert.fail('Unexpected capture'); },
    async restoreTabs() { assert.fail('Unexpected browser restore'); },
  }, {
    async enqueue() { assert.fail('Unexpected upload'); },
    async pull() { return { envelope, createdAt: '2026-12-14T00:00:00Z' }; },
  }, { log(_level, message) { logs.push(message); }, progress() {}, saved() {} }, () => assert.fail('Unexpected development adapter'));

  const outcome = await operations.pull({ ...settings, preferences: { ...settings.preferences, gitWip: true } }, 'local secret');
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.progress, 0);
  assert.match(outcome.message, /건너뜀 1개/u);
  assert.ok(logs.some((message) => message.includes('Git 경로 매핑 필요 · $ROOT_WORK/')));
});
