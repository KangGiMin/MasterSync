import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { portablePathSchema, type LegacyWorkspaceSnapshot, type PortablePath, type WorkspaceSnapshot } from 'shared';
import { decryptWorkspaceSnapshot, encryptWorkspaceSnapshot } from 'shared/crypto';
import { PathNormalizer } from 'shared/path-normalizer';
import { createWorkspaceAdapters } from '../adapters/index.js';
import type { BrowserBridge } from '../collectors/BrowserBridge.js';
import { GitSyncManager } from '../git/GitSyncManager.js';
import { DesktopError, type SyncAccount } from './account.js';
import type { DesktopState, SettingsView } from './api.js';

type LogLevel = DesktopState['logs'][number]['level'];
interface SyncEvents {
  log(level: LogLevel, message: string): void;
  progress(phase: string, progress: number): void;
  saved(createdAt: string): void;
}

function modernSnapshot(value: WorkspaceSnapshot | LegacyWorkspaceSnapshot): WorkspaceSnapshot {
  if ('tabs' in value) return value;
  return {
    tabs: value.urls.map((url, tabIndex) => ({ windowId: 0, tabIndex, url, title: '', pinned: false, active: tabIndex === 0 })),
    terminals: value.terminals.map(({ cwd }) => ({ app: 'Terminal', portableCwd: cwd, lastCommand: null, gitBranch: null })),
    editors: [],
  };
}

async function mappedDirectory(paths: PathNormalizer, portable: PortablePath): Promise<string | undefined> {
  try {
    const alias = portable.slice(0, portable.indexOf('/') + 1);
    const [root, directory] = await Promise.all([realpath(paths.toLocalPath(alias)), realpath(paths.toLocalPath(portable))]);
    const relative = path.relative(root, directory);
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) return undefined;
    return (await stat(directory)).isDirectory() ? directory : undefined;
  } catch { return undefined; }
}

export class WorkspaceSync {
  constructor(
    private readonly browser: Pick<BrowserBridge, 'collectTabs' | 'restoreTabs' | 'setPathNormalizer'>,
    private readonly account: Pick<SyncAccount, 'push' | 'pull'>,
    private readonly events: SyncEvents,
    private readonly adapters = createWorkspaceAdapters,
  ) {}

  async push(settings: SettingsView, passphrase: string) {
    const { preferences, workspaceRoots } = settings;
    const paths = new PathNormalizer(workspaceRoots);
    this.browser.setPathNormalizer(paths);
    this.events.progress('현재 작업 환경 수집 중', 15);
    const readDevelopment = preferences.terminals || preferences.editors || preferences.gitWip;
    const [browser, development] = await Promise.allSettled([
      preferences.tabs ? this.browser.collectTabs() : Promise.resolve(undefined),
      readDevelopment ? Promise.resolve().then(() => this.adapters(workspaceRoots).capture.capture()) : Promise.resolve(undefined),
    ]);
    const captured: WorkspaceSnapshot = { tabs: [], terminals: [], editors: [] };
    let successes = 0;
    if (preferences.tabs) {
      if (browser.status === 'fulfilled' && browser.value && browser.value.source !== 'unavailable') {
        captured.tabs = browser.value.tabs;
        this.events.log('info', `브라우저 탭 ${captured.tabs.length}개 수집`);
        successes++;
      } else this.events.log('warning', '브라우저 탭을 수집하지 못했습니다. 확장 연결을 확인하세요.');
    }
    const developmentResult = development.status === 'fulfilled' ? development.value : undefined;
    if (developmentResult) {
      const { snapshot, issues } = developmentResult;
      if (preferences.terminals) captured.terminals = snapshot.terminals;
      if (preferences.editors) captured.editors = snapshot.editors;
      if (preferences.terminals && (snapshot.terminals.length > 0 || !issues.some((issue) => issue.component === 'terminal'))) successes++;
      if (preferences.editors && (snapshot.editors.length > 0 || !issues.some((issue) => issue.component === 'vscode'))) successes++;
      const unmapped = issues.filter((issue) => issue.reason === 'unmapped').length;
      if (unmapped) this.events.log('warning', `경로 매핑 필요 ${unmapped}건`);
      if (issues.length > unmapped) this.events.log('warning', `터미널 또는 VS Code 수집 누락 ${issues.length - unmapped}건`);
    } else if (readDevelopment) this.events.log('warning', '터미널 또는 VS Code 환경을 수집하지 못했습니다.');

    if (preferences.gitWip) {
      this.events.progress('Git 작업 상태 백업 중', 45);
      captured.git = await this.captureGit(settings, paths, developmentResult?.snapshot);
      if (captured.git.length) successes++;
      else this.events.log('warning', '매핑된 작업 환경에서 백업할 Git 저장소를 찾지 못했습니다.');
    }
    if (!successes) throw new DesktopError('수집된 항목이 없어 기존 백업을 유지했습니다.');
    this.events.progress('스냅샷 암호화 및 업로드 중', 75);
    const envelope = await encryptWorkspaceSnapshot(captured, passphrase);
    const uploaded = await this.account.push(envelope);
    this.events.saved(uploaded.createdAt);
    this.events.log('success', '현재 작업 환경을 백업했습니다.');
  }

  async pull(settings: SettingsView, passphrase: string) {
    this.events.progress('최근 스냅샷 다운로드 중', 12);
    const remote = await this.account.pull();
    if (!remote) throw new DesktopError('불러올 백업이 없습니다.');
    this.events.progress('스냅샷 복호화 중', 27);
    const decoded = await decryptWorkspaceSnapshot(remote.envelope, passphrase).catch(() => {
      throw new DesktopError('스냅샷을 열 수 없습니다. 마스터 패스프레이즈를 확인하세요.');
    });
    const snapshot = modernSnapshot(decoded);
    const { preferences, workspaceRoots } = settings;
    const paths = new PathNormalizer(workspaceRoots);
    this.browser.setPathNormalizer(paths);
    if (preferences.gitWip && snapshot.git?.length) {
      this.events.progress('Git 작업 환경 복원 중', 45);
      const manager = new GitSyncManager({ deviceName: settings.deviceName });
      manager.on('git-conflict', ({ message }) => this.events.log('warning', message));
      for (const { portablePath, metadata } of snapshot.git) {
        const [result] = await Promise.allSettled([(async () => {
          const directory = await mappedDirectory(paths, portablePath);
          const worktree = directory && await manager.findWorktree(directory);
          if (!directory || !worktree || path.relative(directory, worktree) !== '') {
            this.events.log('warning', `Git 경로 매핑 필요 · ${portablePath}`);
          } else await manager.restoreGitState(directory, metadata);
        })()]);
        if (result.status === 'rejected') this.events.log('error', `Git 복원 실패 · ${portablePath}`);
      }
    }

    this.events.progress('브라우저 및 개발 환경 복원 중', 68);
    const [browser, development] = await Promise.allSettled([
      preferences.tabs && snapshot.tabs.length ? this.browser.restoreTabs(snapshot.tabs,
        (portablePath) => this.events.log('warning', `브라우저 경로 매핑 필요 · ${portablePath}`)) : Promise.resolve(undefined),
      Promise.resolve().then(async () => {
        const terminals = preferences.terminals ? snapshot.terminals : [];
        const editors = preferences.editors ? snapshot.editors : [];
        if (!terminals.length && !editors.length) return undefined;
        const { restore } = this.adapters(workspaceRoots);
        restore.on('path-mapping-needed', ({ portablePath }) => this.events.log('warning',
          portablePath ? `경로 매핑 필요 · ${portablePath}` : '경로 매핑 필요'));
        return restore.restore({ terminals, editors });
      }),
    ]);
    if (browser.status === 'rejected' || browser.value?.source === 'unavailable') {
      this.events.log('error', '브라우저 탭 복원에 실패했습니다.');
    } else if (browser.value) {
      const { opened, skipped, failed } = browser.value;
      this.events.log(failed ? 'warning' : 'info', `브라우저 탭 ${opened}개 복원 · 중복 ${skipped}개 · 실패 ${failed}개`);
    }
    if (development.status === 'rejected') this.events.log('error', '터미널 또는 VS Code 복원에 실패했습니다.');
    else if (development.value) {
      const { opened, skipped, failed } = development.value;
      this.events.log(skipped || failed ? 'warning' : 'info', `개발 환경 ${opened}개 복원 · 건너뜀 ${skipped}개 · 실패 ${failed}개`);
    }
    this.events.log('info', '선택 항목의 복원 처리가 끝났습니다.');
  }

  private async captureGit(settings: SettingsView, paths: PathNormalizer, development?: Pick<WorkspaceSnapshot, 'terminals' | 'editors'>) {
    const rootEntries = await Promise.allSettled(Object.entries(settings.workspaceRoots).map(async ([alias, directory]) =>
      [alias, await realpath(directory)] as const));
    const canonicalPaths = new PathNormalizer(Object.fromEntries(rootEntries.flatMap((entry) =>
      entry.status === 'fulfilled' ? [entry.value] : [])));
    const projects = new Set<PortablePath>([
      ...Object.keys(settings.workspaceRoots).map((alias) => portablePathSchema.parse(`$ROOT_${alias}/`)),
      ...development?.terminals.map(({ portableCwd }) => portableCwd) ?? [],
      ...development?.editors.flatMap(({ projects }) => projects.map(({ portablePath }) => portablePath)) ?? [],
    ]);
    const manager = new GitSyncManager({ deviceName: settings.deviceName, autoPushWip: true });
    manager.on('git-sync-warning', ({ message }) => this.events.log('warning', message));
    const seen = new Set<string>();
    const git: NonNullable<WorkspaceSnapshot['git']> = [];
    for (const portable of projects) {
      const [result] = await Promise.allSettled([(async () => {
        const candidate = await mappedDirectory(paths, portable);
        const directory = candidate && await manager.findWorktree(candidate);
        if (!directory || seen.has(directory)) return;
        const mapped = portablePathSchema.safeParse(canonicalPaths.toPortablePath(directory));
        if (!mapped.success) {
          this.events.log('warning', `Git 저장소 루트 매핑 필요 · ${portable}`);
          return;
        }
        seen.add(directory);
        const metadata = await manager.prepareGitSnapshot(directory);
        if (metadata) git.push({ portablePath: mapped.data, metadata });
      })()]);
      if (result.status === 'rejected') this.events.log('error', `Git 백업 실패 · ${portable}`);
    }
    return git;
  }
}
