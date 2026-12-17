import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { portablePathSchema, type EncryptedWorkspaceSnapshot, type LegacyWorkspaceSnapshot, type PortablePath, type WorkspaceSnapshot } from 'shared';
import { decryptWorkspaceSnapshot, encryptWorkspaceSnapshot } from 'shared/crypto';
import { PathNormalizer } from 'shared/path-normalizer';
import type { SnapshotNotice } from 'shared/realtime';
import { createWorkspaceAdapters } from '../adapters/index.js';
import { BrowserProfilesAmbiguous, type BrowserBridge } from '../collectors/BrowserBridge.js';
import { GitSyncManager } from '../git/GitSyncManager.js';
import { DesktopError, type SyncAccount } from './account.js';
import type { DesktopState, SettingsView } from './api.js';
import { mappedDirectory, type QueuedGitWip } from './git-backup.js';

type LogLevel = DesktopState['logs'][number]['level'];
interface SyncEvents {
  log(level: LogLevel, message: string): void;
  progress(phase: string, progress: number): void;
  saved(createdAt: string): void;
}

interface RestoreOutcome {
  status: 'completed' | 'partial' | 'failed' | 'empty' | 'layout-limited';
  progress: number;
  message: string;
}

function modernSnapshot(value: WorkspaceSnapshot | LegacyWorkspaceSnapshot): WorkspaceSnapshot {
  if ('tabs' in value) return value;
  return {
    tabs: value.urls.map((url, tabIndex) => ({ windowId: 0, tabIndex, url, title: '', pinned: false, active: tabIndex === 0 })),
    terminals: value.terminals.map(({ cwd }) => ({ app: 'Terminal', portableCwd: cwd, lastCommand: null, gitBranch: null })),
    editors: [],
  };
}

export class WorkspaceSync {
  constructor(
    private readonly browser: Pick<BrowserBridge, 'collectTabs' | 'restoreTabs' | 'setPathNormalizer'>,
    private readonly account: Pick<SyncAccount, 'pull'> & {
      enqueue(envelope: EncryptedWorkspaceSnapshot, git: readonly QueuedGitWip[]): Promise<SnapshotNotice | null>;
    },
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
    if (preferences.tabs) {
      if (browser.status === 'fulfilled' && browser.value && browser.value.source !== 'unavailable') {
        captured.tabs = browser.value.tabs;
        this.events.log('info', `브라우저 탭 ${captured.tabs.length}개 수집`);
        const privacy = browser.value.privacy;
        if (privacy?.omittedTabs) this.events.log('warning', `로컬 경로가 포함된 브라우저 탭 ${privacy.omittedTabs}개를 백업에서 제외했습니다.`);
        if (privacy?.clearedTitles) this.events.log('info', `로컬 경로가 포함된 브라우저 탭 제목 ${privacy.clearedTitles}개를 비웠습니다.`);
        if (browser.value.source === 'cdp') this.events.log('warning', 'CDP에서 브라우저 URL 목록을 수집했습니다. 창 구성을 저장하려면 브라우저 확장을 연결하세요.');
      } else {
        const message = browser.status === 'rejected' && browser.reason instanceof BrowserProfilesAmbiguous
          ? browser.reason.message : '브라우저 탭을 수집하지 못했습니다. 확장 연결을 확인하세요.';
        this.events.log('warning', message);
      }
    }
    const developmentResult = development.status === 'fulfilled' ? development.value : undefined;
    if (developmentResult) {
      const { snapshot, issues } = developmentResult;
      if (preferences.terminals) captured.terminals = snapshot.terminals;
      if (preferences.editors) captured.editors = snapshot.editors;
      const unmapped = issues.filter((issue) => issue.reason === 'unmapped').length;
      if (unmapped) this.events.log('warning', `경로 매핑 필요 ${unmapped}건`);
      if (issues.length > unmapped) this.events.log('warning', `터미널 또는 VS Code 수집 누락 ${issues.length - unmapped}건`);
    } else if (readDevelopment) this.events.log('warning', '터미널 또는 VS Code 환경을 수집하지 못했습니다.');

    let gitJobs: QueuedGitWip[] = [];
    if (preferences.gitWip) {
      this.events.progress('Git 작업 상태 수집 중', 45);
      const { git, jobs } = await this.captureGit(settings, paths, developmentResult?.snapshot);
      captured.git = git;
      gitJobs = jobs;
      if (captured.git.length === 0) this.events.log('warning', '스냅샷에 포함할 Git 작업 상태가 없습니다.');
    }

    const hasBackupItems = captured.tabs.length > 0 ||
      captured.terminals.length > 0 ||
      captured.editors.some(({ projects }) => projects.length > 0) ||
      (captured.git?.length ?? 0) > 0;
    if (!hasBackupItems) throw new DesktopError('수집된 항목이 없어 기존 백업을 유지했습니다.');

    this.events.progress('스냅샷 암호화 및 저장 중', 75);
    const envelope = await encryptWorkspaceSnapshot(captured, passphrase);
    const uploaded = await this.account.enqueue(envelope, gitJobs);
    if (gitJobs.length && !uploaded) this.events.log('info', `Git WIP ${gitJobs.length}건이 원격 확인 대기 중입니다.`);
    if (uploaded) {
      this.events.saved(uploaded.createdAt);
      this.events.log('success', '현재 작업 환경을 백업했습니다.');
    }
  }

  async pull(settings: SettingsView, passphrase: string, snapshotId?: string): Promise<RestoreOutcome> {
    this.events.progress('스냅샷 다운로드 중', 12);
    const remote = await this.account.pull(snapshotId);
    if (!remote) throw new DesktopError(snapshotId ? '선택한 백업을 더 이상 불러올 수 없습니다.' : '불러올 백업이 없습니다.');
    this.events.progress('스냅샷 복호화 중', 27);
    const decoded = await decryptWorkspaceSnapshot(remote.envelope, passphrase).catch(() => {
      throw new DesktopError('스냅샷을 열 수 없습니다. 마스터 패스프레이즈를 확인하세요.');
    });
    const snapshot = modernSnapshot(decoded);
    const { preferences, workspaceRoots } = settings;
    const paths = new PathNormalizer(workspaceRoots);
    this.browser.setPathNormalizer(paths);
    const counts = { restored: 0, existingTabs: 0, skipped: 0, failed: 0 };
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
            return 'skipped';
          }
          const restored = await manager.restoreGitState(directory, metadata);
          if (restored.status === 'not-repository') this.events.log('warning', `Git 저장소를 찾을 수 없습니다 · ${portablePath}`);
          return restored.status === 'restored' ? 'restored' : 'skipped';
        })()]);
        if (result.status === 'rejected') {
          counts.failed++;
          this.events.log('error', `Git 복원 실패 · ${portablePath}`);
        } else counts[result.value]++;
      }
    }

    const tabs = preferences.tabs ? snapshot.tabs : [];
    const terminals = preferences.terminals ? snapshot.terminals : [];
    const editors = preferences.editors ? snapshot.editors : [];
    const developmentItems = terminals.length + editors.reduce((count, editor) => count + editor.projects.length, 0);

    if (tabs.length || developmentItems) this.events.progress('브라우저 및 개발 환경 복원 중', 68);
    const [browser, development] = await Promise.allSettled([
      Promise.resolve().then(() => {
        if (!tabs.length) return undefined;
        return this.browser.restoreTabs(tabs,
          (portablePath) => this.events.log('warning', `브라우저 경로 매핑 필요 · ${portablePath}`));
      }),
      Promise.resolve().then(async () => {
        if (!developmentItems) return undefined;
        const { restore } = this.adapters(workspaceRoots);
        restore.on('path-mapping-needed', ({ portablePath }) => this.events.log('warning',
          portablePath ? `경로 매핑 필요 · ${portablePath}` : '경로 매핑 필요'));
        return restore.restore({ terminals, editors });
      }),
    ]);
    let browserLayoutUnknown = false;
    if (browser.status === 'rejected') {
      counts.failed += tabs.length;
      const message = browser.reason instanceof BrowserProfilesAmbiguous ? browser.reason.message : '브라우저 탭 복원에 실패했습니다.';
      this.events.log('error', message);
    } else if (browser.value) {
      const { source, opened, skipped, failed } = browser.value;
      counts.restored += opened;
      counts.existingTabs += skipped;
      counts.failed += failed;
      const level = source === 'unavailable' ? 'error' : failed ? 'warning' : 'info';
      this.events.log(level, `브라우저 탭 ${opened}개 복원 · 중복 ${skipped}개 · 실패 ${failed}개`);
      browserLayoutUnknown = source !== 'extension' && opened + skipped > 0;
      if (browserLayoutUnknown) this.events.log('warning', '브라우저 URL을 복원했습니다. 창 구성과 탭 상태를 보존하려면 브라우저 확장을 연결하세요.');
    }
    if (development.status === 'rejected') {
      counts.failed += developmentItems;
      this.events.log('error', '터미널 또는 VS Code 복원에 실패했습니다.');
    } else if (development.value) {
      const { opened, skipped, failed } = development.value;
      // The development adapter silently ignores projects from unsupported editors.
      const totalSkipped = Math.max(skipped, developmentItems - opened - failed);
      counts.restored += opened;
      counts.skipped += totalSkipped;
      counts.failed += failed;
      this.events.log(totalSkipped || failed ? 'warning' : 'info', `개발 환경 ${opened}개 복원 · 건너뜀 ${totalSkipped}개 · 실패 ${failed}개`);
    }

    const resolved = counts.restored + counts.existingTabs;
    const unresolved = counts.skipped + counts.failed;
    const total = resolved + unresolved;
    if (total === 0) {
      const message = '선택한 항목에 복원할 내용이 없습니다.';
      this.events.log('info', message);
      return { status: 'empty', progress: 0, message };
    }

    let status: RestoreOutcome['status'] = 'completed';
    if (resolved === 0) status = 'failed';
    else if (unresolved > 0) status = 'partial';
    else if (browserLayoutUnknown) status = 'layout-limited';
    const message = `복원 ${counts.restored}개 · 이미 열린 탭 ${counts.existingTabs}개 · 건너뜀 ${counts.skipped}개 · 실패 ${counts.failed}개`;
    const level = status === 'failed' ? 'error' : status === 'completed' ? 'success' : 'warning';
    this.events.log(level, message);
    return { status, progress: Math.floor(resolved / total * 100), message };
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
    const manager = new GitSyncManager({ deviceName: settings.deviceName });
    manager.on('git-sync-warning', ({ message }) => this.events.log('warning', message));
    const seen = new Set<string>();
    const git: NonNullable<WorkspaceSnapshot['git']> = [];
    const jobs: QueuedGitWip[] = [];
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
        const staged = await manager.stageGitSnapshot(directory);
        if (!staged) return;
        const { metadata, publication } = staged;
        const portablePath = mapped.data;
        if (publication) {
          jobs.push({ portablePath, publication });
          // This envelope can leave the queue only after origin confirms the commit.
          git.push({ portablePath, metadata: { ...metadata, wipPushed: true } });
        } else if (!metadata.hasUncommittedChanges && metadata.commitHash) {
          git.push({ portablePath, metadata });
        } else if (metadata.wipBranchName) {
          this.events.log('warning', `origin이 없어 Git WIP를 로컬에 보관했습니다 · ${portablePath}`);
        }
      })()]);
      if (result.status === 'rejected') this.events.log('error', `Git 백업 실패 · ${portable}`);
    }
    return { git, jobs };
  }
}
