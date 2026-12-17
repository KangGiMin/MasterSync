import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { encryptedSnapshotSchema, type EncryptedWorkspaceSnapshot } from 'shared';
import type { SnapshotNotice } from 'shared/realtime';
import { z } from 'zod';
import { DesktopError, SnapshotRejected } from './account.js';
import { queuedGitWipSchema, type QueuedGitWip } from './git-backup.js';

const QUEUE_LIMIT = 20;
const INITIAL_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;

const queuedBackupSchema = z.union([
  z.strictObject({ envelope: encryptedSnapshotSchema, git: z.array(queuedGitWipSchema).min(1) }),
  encryptedSnapshotSchema.transform((envelope) => ({ envelope, git: [] })),
]);

class GitPublicationPending extends Error {}

interface QueueEvents {
  pending(count: number): void;
  uploaded(snapshot: SnapshotNotice): void;
  warning(message: string): void;
}

export class BackupQueue {
  private directory?: string;
  private online = false;
  private active = false;
  private requested = false;
  private paused = false;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryMs = INITIAL_RETRY_MS;
  private countRevision = 0;
  private writes = Promise.resolve();

  constructor(
    private readonly root: string,
    private readonly upload: (envelope: EncryptedWorkspaceSnapshot) => Promise<SnapshotNotice>,
    private readonly events: QueueEvents,
    private readonly publishGit?: (job: QueuedGitWip) => Promise<boolean>,
  ) {}

  setSession(session: { serverUrl: string; deviceId: string } | undefined, online: boolean) {
    const directory = session && path.join(this.root, createHash('sha256').update(JSON.stringify([session.serverUrl, session.deviceId])).digest('hex'));
    const connected = !!directory && online;
    if (this.directory === directory && this.online === connected) return;

    const changedOwner = this.directory !== directory;
    this.directory = directory;
    this.online = connected;
    this.resetRetry();
    if (changedOwner) {
      this.countRevision++;
      this.events.pending(0);
      if (directory) void this.publishPending(directory).catch(() => this.events.warning('전송 대기 목록을 읽지 못했습니다.'));
    }
    if (connected) this.requestDrain();
  }

  ensureSession(): string {
    if (!this.directory) throw new DesktopError('백업을 저장하려면 이 기기에서 먼저 로그인하세요.');
    return this.directory;
  }

  enqueue(envelope: EncryptedWorkspaceSnapshot, git: readonly QueuedGitWip[] = []): Promise<null> {
    const directory = this.ensureSession();
    const operation = this.writes.then(async () => {
      try {
        const files = await this.files(directory);
        if (files.length >= QUEUE_LIMIT) throw new DesktopError('전송 대기 중인 백업이 20개입니다. 연결을 확인하고 대기 백업을 먼저 전송하세요.');
        const next = Math.max(Date.now(), Number(files.at(-1)?.slice(0, 16) ?? 0) + 1);
        const name = `${String(next).padStart(16, '0')}.json`;
        const temporary = path.join(directory, `${randomUUID()}.tmp`);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        try {
          const backup = git.length ? { envelope, git } : envelope;
          await writeFile(temporary, JSON.stringify(backup), { flag: 'wx', mode: 0o600, flush: true });
          await rename(temporary, path.join(directory, name));
        } finally { await rm(temporary, { force: true }); }
      } catch (error) {
        if (error instanceof DesktopError) throw error;
        throw new DesktopError('암호화된 백업을 전송 대기열에 저장하지 못했습니다.');
      }
      await this.publishPending(directory).catch(() => this.events.warning('전송 대기 목록을 읽지 못했습니다.'));
      if (this.directory === directory) this.requestDrain();
      return null;
    });
    this.writes = operation.then(() => undefined, () => undefined);
    return operation;
  }

  retry() {
    if (!this.online) throw new DesktopError('서버에 연결되면 대기 중인 백업을 자동으로 전송합니다.');
    this.resetRetry();
    this.requestDrain();
  }

  close() { this.setSession(undefined, false); }

  private resetRetry() {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryMs = INITIAL_RETRY_MS;
    this.paused = false;
  }

  private requestDrain() {
    this.requested = true;
    const directory = this.directory;
    if (!directory || !this.online || this.active || this.retryTimer || this.paused) return;
    this.active = true;
    this.requested = false;
    void this.drain(directory).catch((error: unknown) => {
      if (this.directory !== directory || !this.online) return;
      if (error instanceof SnapshotRejected) {
        this.paused = true;
        this.events.warning(error.message);
        return;
      }
      if (this.retryMs === INITIAL_RETRY_MS) {
        this.events.warning(error instanceof GitPublicationPending
          ? error.message : '백업 전송 확인을 받지 못했습니다. 대기 중인 백업을 다시 전송합니다.');
      }
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        this.requestDrain();
      }, this.retryMs);
      this.retryTimer.unref();
      this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
    }).finally(() => {
      this.active = false;
      if (this.requested) this.requestDrain();
    });
  }

  private async drain(directory: string) {
    while (this.directory === directory && this.online) {
      const [name] = await this.files(directory);
      if (!name) return;
      const file = path.join(directory, name);
      const { envelope, git } = queuedBackupSchema.parse(JSON.parse(await readFile(file, 'utf8')));
      for (const job of git) {
        if (this.directory !== directory || !this.online) return;
        const [published] = await Promise.allSettled([Promise.resolve().then(() => this.publishGit?.(job))]);
        if (published.status === 'rejected' || !published.value) {
          throw new GitPublicationPending(`Git WIP 원격 확인 대기 · ${job.portablePath}. 경로 매핑과 origin 연결 및 권한을 확인하세요.`);
        }
      }
      if (this.directory !== directory || !this.online) return;
      const notice = await this.upload(envelope);
      await rm(file);
      if (this.directory !== directory) return;
      this.retryMs = INITIAL_RETRY_MS;
      this.events.uploaded(notice);
      await this.publishPending(directory);
    }
  }

  private async files(directory: string) {
    try { return (await readdir(directory)).filter((file) => /^\d{16}\.json$/u.test(file)).sort(); }
    catch (error) {
      if (typeof error === 'object' && error && 'code' in error && error.code === 'ENOENT') return [];
      throw error;
    }
  }

  private async publishPending(directory: string) {
    if (this.directory !== directory) return;
    const revision = ++this.countRevision;
    const files = await this.files(directory);
    if (this.directory === directory && this.countRevision === revision) this.events.pending(files.length);
  }
}
