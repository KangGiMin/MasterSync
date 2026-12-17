import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, safeStorage, screen, Tray } from 'electron';
import { z } from 'zod';
import { deviceRevocationSchema } from 'shared/auth';
import { BrowserBridge } from '../collectors/BrowserBridge.js';
import { DesktopError, SyncAccount } from './account.js';
import { BackupQueue } from './backup-queue.js';
import { DesktopConfig, preferenceChangeSchema, settingsUpdateSchema, signInSchema } from './config.js';
import { publishQueuedGitWip } from './git-backup.js';
import { WorkspaceSync } from './sync.js';
import { createTrayIcon } from './tray-icon.js';
import type { ActionResult, BackupHistoryResult, DesktopState, RegisteredDevicesResult } from './api.js';

const WIDTH = 400;
const HEIGHT = 580;
const renderer = fileURLToPath(new URL('../renderer/index.html', import.meta.url));
const rendererUrl = pathToFileURL(renderer).href;
const preload = fileURLToPath(new URL('./preload.cjs', import.meta.url));
const shortcut = 'CommandOrControl+Shift+S';
const restorePhases = {
  completed: '복원 완료',
  partial: '일부 복원 완료',
  failed: '복원 실패',
  empty: '복원할 항목 없음',
  'layout-limited': 'URL 복원 · 창 구성 제한',
};
let popup: BrowserWindow | undefined;
let tray: Tray | undefined;
let quitting = false;

function showPopup() {
  if (!popup || popup.isDestroyed() || !tray) return;
  const anchor = tray.getBounds();
  const area = screen.getDisplayMatching(anchor).workArea;
  const clamp = (point: number, low: number, high: number) => Math.round(Math.max(low, Math.min(high, point)));
  const below = anchor.y + anchor.height + 8;
  const above = anchor.y - HEIGHT - 8;
  const x = clamp(anchor.x + anchor.width / 2 - WIDTH / 2, area.x, area.x + area.width - WIDTH);
  const y = clamp(below + HEIGHT <= area.y + area.height ? below : above, area.y, area.y + area.height - HEIGHT);
  popup.setPosition(x, y, false);
  popup.show();
  popup.focus();
}

function loadLocalEnvironment() {
  const packageDir = fileURLToPath(new URL('../../', import.meta.url));
  for (const file of [path.resolve(packageDir, '../../.env'), path.join(packageDir, '.env')]) {
    if (existsSync(file)) process.loadEnvFile(file);
  }
}

async function start() {
  loadLocalEnvironment();
  const config = await DesktopConfig.load(app.getPath('userData'), {
    async seal(value) {
      try {
        if (!await safeStorage.isAsyncEncryptionAvailable()) return null;
        return (await safeStorage.encryptStringAsync(value)).toString('base64');
      }
      catch { return null; }
    },
    async open(value) { return (await safeStorage.decryptStringAsync(Buffer.from(value, 'base64'))).result; },
  });
  const browser = new BrowserBridge({ token: config.secret('bridgeToken')! });
  const selectedFolders = new Set(Object.values(config.view.workspaceRoots));
  const state: DesktopState = {
    settings: config.view,
    connection: config.secret('refreshToken') ? 'connecting' : 'signed-out',
    onlineDevices: [], pendingBackups: 0, operation: { kind: null, phase: '대기 중', progress: 0 }, logs: [],
  };
  let serial = 0;
  let accountBusy = false;

  function publish() {
    state.settings = config.view;
    const contents = popup?.webContents;
    if (contents && !contents.isDestroyed() && contents.getURL() === rendererUrl) contents.send('workspace:state', state);
  }

  function log(level: DesktopState['logs'][number]['level'], message: string) {
    state.logs = [{ id: ++serial, level, message, at: new Date().toISOString() }, ...state.logs].slice(0, 40);
    publish();
  }

  const account = new SyncAccount(config, {
    connection(status, devices) {
      state.connection = status;
      state.onlineDevices = devices;
      updateBackupSession();
      publish();
    },
    available(notice) { state.latestAvailableAt = notice.createdAt; log('info', '다른 기기의 새 백업이 도착했습니다.'); },
    warning(message) { log('warning', message); },
  });
  const backups = new BackupQueue(path.join(app.getPath('userData'), 'backup-queue'), envelope => account.push(envelope), {
    pending(count) { state.pendingBackups = count; publish(); },
    uploaded({ createdAt }) {
      state.latestBackupAt = createdAt;
      log('success', '대기 중이던 백업을 서버에 저장했습니다.');
    },
    warning(message) { log('warning', message); },
  }, job => publishQueuedGitWip(config.view.workspaceRoots, job));

  function updateBackupSession() {
    const { serverUrl, deviceId } = config.view;
    const session = deviceId && config.secret('refreshToken') ? { serverUrl, deviceId } : undefined;
    backups.setSession(session, state.connection === 'online');
  }
  updateBackupSession();

  const sync = new WorkspaceSync(browser, {
    enqueue: (envelope, git) => backups.enqueue(envelope, git), pull: (id) => account.pull(id),
  }, {
    log,
    progress(phase, progress) { state.operation = { ...state.operation, phase, progress }; publish(); },
    saved(createdAt) { state.latestBackupAt = createdAt; publish(); },
  });

  function issue(error: unknown, fallback: string): ActionResult {
    return { ok: false, message: error instanceof DesktopError ? error.message : fallback };
  }

  async function perform(kind: 'push' | 'pull', snapshotId?: string): Promise<ActionResult> {
    if (state.operation.kind || accountBusy) return { ok: false, message: '이미 진행 중인 작업이 있습니다.' };
    const settings = config.view;
    state.operation = { kind, phase: '준비 중', progress: 4 };
    publish();
    try {
      const passphrase = config.secret('passphrase');
      if (!passphrase) throw new DesktopError('설정에서 마스터 패스프레이즈를 지정하세요.');
      if (!Object.values(settings.preferences).some(Boolean)) throw new DesktopError('동기화할 항목을 하나 이상 선택하세요.');
      if (kind === 'pull') {
        const { status, progress, message } = await sync.pull(settings, passphrase, snapshotId);
        state.operation = { kind: null, phase: restorePhases[status], progress };
        return status === 'failed' ? { ok: false, message } : { ok: true };
      }
      backups.ensureSession();
      await sync.push(settings, passphrase);
      state.operation = { kind: null, phase: '로컬 백업 저장 완료', progress: 100 };
      return { ok: true };
    } catch (error) {
      const result = issue(error, kind === 'push' ? '현재 작업 환경을 백업하지 못했습니다.' : '작업 환경을 복원하지 못했습니다.');
      if (!result.ok) log('error', result.message);
      state.operation = kind === 'pull'
        ? { kind: null, phase: restorePhases.failed, progress: 0 }
        : { ...state.operation, kind: null, phase: '작업 중단' };
      return result;
    } finally { publish(); }
  }

  function on<Payload, Result>(channel: string, handler: (value: Payload) => Result) {
    ipcMain.handle(`workspace:${channel}`, (event, value: Payload) => {
      if (event.sender !== popup?.webContents || event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== rendererUrl) {
        throw new Error('Blocked IPC sender');
      }
      return handler(value);
    });
  }

  async function accountAction(action: () => Promise<void>): Promise<ActionResult> {
    if (state.operation.kind || accountBusy) return { ok: false, message: '현재 작업이 끝난 뒤 다시 시도하세요.' };
    accountBusy = true;
    try { await action(); return { ok: true }; }
    catch (error) { return issue(error, '계정 설정을 변경하지 못했습니다.'); }
    finally { accountBusy = false; publish(); }
  }

  on('get-state', () => state);
  on('hide', () => { popup?.hide(); });
  on('push', () => perform('push'));
  on('pull', (value): Promise<ActionResult> => {
    const id = z.uuidv4().optional().safeParse(value);
    return id.success ? perform('pull', id.data) : Promise.resolve({ ok: false, message: '올바른 백업을 선택하세요.' });
  });
  on('backup-history', async (): Promise<BackupHistoryResult> => {
    try { return { ok: true, snapshots: await account.snapshotHistory() }; }
    catch (error) { return { ok: false, message: error instanceof DesktopError ? error.message : '백업 기록을 불러오지 못했습니다.' }; }
  });
  on('retry-backups', (): ActionResult => {
    try { backups.retry(); return { ok: true }; }
    catch (error) { return issue(error, '백업을 다시 전송하지 못했습니다.'); }
  });
  on('preference', async (value): Promise<ActionResult> => {
    try {
      const { key, enabled } = preferenceChangeSchema.parse(value);
      await config.update((current) => ({ preferences: { ...current.preferences, [key]: enabled } }));
      publish();
      return { ok: true };
    } catch { return { ok: false, message: '동기화 항목을 저장하지 못했습니다.' }; }
  });
  on('pick-folder', async () => {
    if (!popup) return null;
    const selection = await dialog.showOpenDialog(popup, { title: '워크스페이스 폴더 선택', properties: ['openDirectory'] });
    const folder = selection.canceled ? undefined : selection.filePaths[0];
    if (folder) selectedFolders.add(folder);
    return folder ?? null;
  });
  on('settings', async (value): Promise<ActionResult> => {
    if (state.operation.kind || accountBusy) return { ok: false, message: '현재 작업이 끝난 뒤 설정을 저장하세요.' };
    const parsed = settingsUpdateSchema.safeParse(value);
    if (!parsed.success) return { ok: false, message: '별칭, 기기 이름 또는 패스프레이즈를 확인하세요.' };
    const { deviceName, workspaceRoots, passphrase } = parsed.data;
    if (Object.values(workspaceRoots).some((folder) => !selectedFolders.has(folder))) {
      return { ok: false, message: '폴더 선택 창에서 로컬 폴더를 지정하세요.' };
    }
    try {
      const saved = await config.update({ deviceName: config.view.deviceId ? config.view.deviceName : deviceName, workspaceRoots },
        passphrase === undefined ? {} : { passphrase });
      if (!saved) log('warning', 'OS 보안 저장소를 사용할 수 없어 패스프레이즈를 이번 실행 동안만 보관합니다.');
      publish();
      return { ok: true };
    } catch { return { ok: false, message: '로컬 설정 파일을 저장하지 못했습니다.' }; }
  });
  on('sign-in', (value): Promise<ActionResult> => {
    const parsed = signInSchema.safeParse(value);
    if (!parsed.success) return Promise.resolve({ ok: false, message: parsed.error.issues[0].message });
    return accountAction(() => account.signIn(parsed.data));
  });
  on('sign-out', () => accountAction(() => account.signOut()));
  on('registered-devices', async (): Promise<RegisteredDevicesResult> => {
    try { return { ok: true, devices: await account.registeredDevices() }; }
    catch (error) { return { ok: false, message: error instanceof DesktopError ? error.message : '등록 기기 목록을 불러오지 못했습니다.' }; }
  });
  on('revoke-device', (value): Promise<ActionResult> => {
    const parsed = deviceRevocationSchema.safeParse(value);
    if (!parsed.success) return Promise.resolve({ ok: false, message: '선택한 기기와 계정 비밀번호를 확인하세요.' });
    return accountAction(() => account.revokeDevice(parsed.data));
  });
  on('copy-bridge-token', (): ActionResult => {
    const token = config.secret('bridgeToken');
    if (!token) return { ok: false, message: '브라우저 연결 토큰을 사용할 수 없습니다.' };
    clipboard.writeText(token);
    return { ok: true };
  });

  popup = new BrowserWindow({
    width: WIDTH, height: HEIGHT, useContentSize: true, show: false, frame: false,
    resizable: false, maximizable: false, minimizable: false, skipTaskbar: true,
    backgroundColor: '#101019',
    webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  popup.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  popup.webContents.on('will-navigate', (event) => event.preventDefault());
  popup.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  popup.on('close', (event) => { if (!quitting) { event.preventDefault(); popup?.hide(); } });

  tray = new Tray(createTrayIcon());
  tray.setToolTip('Workspace Sync');
  async function backgroundPush() {
    const result = await perform('push');
    if (!result.ok) showPopup();
  }
  const menu = Menu.buildFromTemplate([
    { label: 'Workspace Sync 열기', click: showPopup },
    { label: '현재 환경 즉시 백업', click: () => { void backgroundPush(); } },
    { label: '최근 환경 불러오기', click: () => { showPopup(); void perform('pull'); } },
    { type: 'separator' },
    { label: '종료', click: () => app.quit() },
  ]);
  tray.on('click', () => { if (popup?.isVisible()) popup.hide(); else showPopup(); });
  tray.on('right-click', () => tray?.popUpContextMenu(menu));
  if (!globalShortcut.register(shortcut, () => { void backgroundPush(); })) {
    log('warning', '빠른 백업 단축키를 등록하지 못했습니다. 트레이 메뉴에서 백업할 수 있습니다.');
  }

  for (const warning of new Set(config.warnings)) log('warning', warning);
  app.once('will-quit', () => { backups.close(); account.close(); void browser.close().catch(() => undefined); });
  void browser.start().catch(() => log('warning', '브라우저 브릿지 포트를 열지 못했습니다. 기존 브릿지 실행 여부를 확인하세요.'));
  void account.resume().catch(() => log('warning', '저장된 로그인 상태를 복원하지 못했습니다.'));
  await popup.loadFile(renderer);
  showPopup();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', showPopup);
  app.on('activate', showPopup);
  app.on('window-all-closed', () => { /* Keep the agent alive in the tray. */ });
  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', () => { globalShortcut.unregisterAll(); tray?.destroy(); });
  void app.whenReady().then(async () => {
    if (process.platform === 'darwin') app.dock?.hide();
    await start();
  }).catch(() => {
    dialog.showErrorBox('Workspace Sync', '데스크톱 에이전트를 시작할 수 없습니다. 로컬 설정과 앱 빌드를 확인하세요.');
    app.quit();
  });
}
