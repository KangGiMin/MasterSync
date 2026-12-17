import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { GitSyncManager } from 'agent/git';
import type { EncryptedWorkspaceSnapshot, WorkspaceSnapshot } from 'shared';
import { decryptWorkspaceSnapshot, encryptWorkspaceSnapshot } from 'shared/crypto';
import { runCommand } from '../dist/adapters/TaskQueue.js';
import { BackupQueue } from '../dist/desktop/backup-queue.js';
import { publishQueuedGitWip } from '../dist/desktop/git-backup.js';
import { WorkspaceSync } from '../dist/desktop/sync.js';

function git(cwd: string, ...args: string[]): Promise<string> {
  return runCommand({ file: 'git', cwd, args, env: { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } });
}

async function repositories(test: TestContext) {
  const temp = path.resolve(tmpdir());
  const directory = await mkdtemp(path.join(temp, 'workspace-sync-git-test-'));
  test.after(async () => {
    assert.equal(path.dirname(directory), temp);
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const remote = path.join(directory, 'origin.git');
  const source = path.join(directory, 'source');
  const target = path.join(directory, 'target');
  await git(directory, 'init', '--bare', '--initial-branch=main', remote);
  await git(directory, 'init', '--initial-branch=main', source);
  await writeFile(path.join(source, 'tracked.txt'), 'base\n');
  await writeFile(path.join(source, '.gitignore'), 'ignored.txt\n');
  await git(source, 'add', '--all');
  await git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'base');
  await git(source, 'remote', 'add', 'origin', remote);
  await git(source, 'push', 'origin', 'main');
  await git(directory, 'clone', '--single-branch', '--branch', 'main', remote, target);
  return { directory, remote, source, target };
}

it('publishes a WIP from an isolated index and restores staged, unstaged and untracked contents', async (test) => {
  const { source, target, remote } = await repositories(test);
  const sourceFile = path.join(source, 'tracked.txt');
  await mkdir(path.join(source, 'nested'));
  await writeFile(sourceFile, 'staged version\n');
  await writeFile(path.join(source, 'index-only.txt'), 'only in index\n');
  await git(source, 'add', '--all');
  await writeFile(sourceFile, 'unstaged version\n');
  await unlink(path.join(source, 'index-only.txt'));
  await writeFile(path.join(source, 'nested', 'untracked.txt'), 'new file\n');
  await writeFile(path.join(source, 'ignored.txt'), 'do not publish\n');

  const originalHead = (await git(source, 'rev-parse', 'HEAD')).trim();
  const originalStatus = await git(source, 'status', '--porcelain', '-z', '--untracked-files=all');
  const originalIndex = await readFile(path.join(source, '.git', 'index'));
  const manager = new GitSyncManager({ deviceName: 'desk one', autoPushWip: true });
  const meta = await manager.prepareGitSnapshot(path.join(source, 'nested'));
  assert.ok(meta && meta.wipBranchName && meta.wipCommitHash);
  assert.deepEqual({ ...meta, wipCommitHash: undefined, wipBranchName: undefined }, {
    repoUrl: null, branchName: 'main', commitHash: originalHead, hasUncommittedChanges: true,
    wipBranchName: undefined, wipCommitHash: undefined, wipPushed: true,
  });
  assert.match(meta.wipBranchName, /^wip\/sync-desk-one-\d+$/u);
  assert.equal((await git(remote, 'rev-parse', `refs/heads/${meta.wipBranchName}`)).trim(), meta.wipCommitHash);
  assert.equal((await git(remote, 'rev-parse', 'refs/heads/main')).trim(), originalHead);
  assert.equal((await git(source, 'symbolic-ref', '--short', 'HEAD')).trim(), 'main');
  assert.equal((await git(source, 'rev-parse', 'HEAD')).trim(), originalHead);
  assert.equal(await git(source, 'status', '--porcelain', '-z', '--untracked-files=all'), originalStatus);
  assert.deepEqual(await readFile(path.join(source, '.git', 'index')), originalIndex);
  assert.equal((await git(source, 'show', `${meta.wipCommitHash}^:tracked.txt`)).trim(), 'staged version');
  assert.equal((await git(source, 'show', `${meta.wipCommitHash}^:index-only.txt`)).trim(), 'only in index');

  const snapshot: WorkspaceSnapshot = { tabs: [], terminals: [], editors: [], git: [{ portablePath: '$ROOT_WORK/', metadata: meta }] };
  assert.deepEqual(await decryptWorkspaceSnapshot(await encryptWorkspaceSnapshot(snapshot, 'test passphrase'), 'test passphrase'), snapshot);

  assert.deepEqual(await manager.restoreGitState(target, meta), {
    status: 'restored', branchName: meta.wipBranchName, commitHash: meta.wipCommitHash,
  });
  assert.equal((await readFile(path.join(target, 'tracked.txt'), 'utf8')).trim(), 'unstaged version');
  assert.equal((await readFile(path.join(target, 'nested', 'untracked.txt'), 'utf8')).trim(), 'new file');
  await assert.rejects(readFile(path.join(target, 'ignored.txt')), { code: 'ENOENT' });
  assert.equal(await git(target, 'status', '--porcelain'), '');
  assert.deepEqual(await manager.restoreGitState(target, meta), {
    status: 'restored', branchName: meta.wipBranchName, commitHash: meta.wipCommitHash,
  });
});

it('retains local WIP when publishing is disabled or origin cannot be used', async (test) => {
  const { source, remote, directory } = await repositories(test);
  const offline = new GitSyncManager();
  assert.equal(await offline.prepareGitSnapshot(directory), null);
  await writeFile(path.join(source, 'scratch.txt'), 'draft\n');
  const local = await offline.prepareGitSnapshot(source);
  assert.ok(local?.wipBranchName);
  assert.equal(local.wipPushed, false);
  assert.equal(await git(remote, 'for-each-ref', '--format=%(refname)', 'refs/heads/wip'), '');

  await git(source, 'remote', 'remove', 'origin');
  const enabled = new GitSyncManager({ autoPushWip: true });
  const warnings: string[] = [];
  enabled.on('git-sync-warning', ({ reason }) => warnings.push(reason));
  const retained = await enabled.prepareGitSnapshot(source);
  assert.ok(retained?.wipBranchName);
  assert.equal(retained.wipPushed, false);
  assert.equal(retained.repoUrl, null);
  assert.deepEqual(warnings, ['wip-push-failed']);
  assert.equal((await git(source, 'show', `${retained.wipBranchName}:scratch.txt`)).trim(), 'draft');
});

it('queues the workspace before pushing WIP and retries the same backup after failures and restart',
  { timeout: 30_000 }, async (test) => {
    const { directory, source, remote } = await repositories(test);
    const workspaceRoots = { WORK: source };
    const settings = { deviceName: 'desktop', serverUrl: 'https://sync.example.test', workspaceRoots, passphraseConfigured: true,
      preferences: { tabs: false, terminals: false, editors: false, gitWip: true } };
    const session = { serverUrl: settings.serverUrl, deviceId: randomUUID() };
    const notice = { id: randomUUID(), sourceDeviceId: session.deviceId, createdAt: new Date().toISOString() };
    const passphrase = 'workspace queue test';
    const backupDirectory = path.join(directory, 'backups');
    const pendingGit = Promise.withResolvers<void>();
    const pendingSnapshot = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const uploads: EncryptedWorkspaceSnapshot[] = [];
    const publish = (job: Parameters<typeof publishQueuedGitWip>[1]) => publishQueuedGitWip(workspaceRoots, job);
    const first = new BackupQueue(backupDirectory, async (envelope) => {
      uploads.push(envelope);
      throw new Error('Acknowledgment lost');
    }, { pending() {}, uploaded() {}, warning(message) {
      if (message.includes('Git WIP')) pendingGit.resolve();
      if (message.includes('백업 전송 확인')) pendingSnapshot.resolve();
    } }, publish);
    const second = new BackupQueue(backupDirectory, async (envelope) => {
      uploads.push(envelope);
      return notice;
    }, { pending() {}, uploaded() { finished.resolve(); }, warning() {} }, publish);
    test.after(() => { first.close(); second.close(); });

    function sync(enqueue: BackupQueue['enqueue']) {
      return new WorkspaceSync({ setPathNormalizer() {}, async collectTabs() { assert.fail('Unexpected tabs capture'); },
        async restoreTabs() { assert.fail('Unexpected tabs restore'); } },
      { enqueue, async pull() { assert.fail('Unexpected download'); } },
      { log() {}, progress() {}, saved() {} }, () => ({
        capture: { async capture() { return { snapshot: { terminals: [], editors: [] }, issues: [] }; } },
        get restore(): never { assert.fail('Unexpected development restore'); },
      }));
    }

    const draft = path.join(source, 'draft.txt');
    await writeFile(draft, 'captured contents\n');
    await assert.rejects(sync(async () => { throw new Error('Queue write failed'); }).push(settings, passphrase), /Queue write failed/u);
    assert.equal(await git(remote, 'for-each-ref', '--format=%(refname)', 'refs/heads/wip'), '');

    first.setSession(session, false);
    await sync((envelope, jobs) => first.enqueue(envelope, jobs)).push(settings, passphrase);
    assert.equal(await git(remote, 'for-each-ref', '--format=%(refname)', 'refs/heads/wip'), '');
    assert.deepEqual(uploads, []);
    await writeFile(draft, 'new local edit after capture\n');

    await git(source, 'remote', 'set-url', '--push', 'origin', path.join(directory, 'different.git'));
    first.setSession(session, true);
    await pendingGit.promise;
    assert.deepEqual(uploads, []);
    assert.equal(await git(remote, 'for-each-ref', '--format=%(refname)', 'refs/heads/wip'), '');

    await git(source, 'config', '--unset', 'remote.origin.pushurl');
    first.retry();
    await pendingSnapshot.promise;
    first.close();
    const workspace = await decryptWorkspaceSnapshot(uploads[0], passphrase);
    assert.ok('git' in workspace && workspace.git?.length === 1);
    const [{ metadata }] = workspace.git;
    assert.ok(metadata.wipPushed && metadata.wipBranchName);
    const ref = `refs/heads/${metadata.wipBranchName}`;
    assert.equal((await git(remote, 'for-each-ref', '--format=%(refname)', 'refs/heads/wip')).trim(), ref);
    assert.equal((await git(remote, 'rev-parse', ref)).trim(), metadata.wipCommitHash);
    assert.equal(await git(remote, 'show', `${ref}:draft.txt`), 'captured contents\n');
    assert.equal(await readFile(draft, 'utf8'), 'new local edit after capture\n');

    second.setSession(session, true);
    await finished.promise;
    assert.deepEqual(uploads, [uploads[0], uploads[0]]);
    assert.equal((await git(remote, 'for-each-ref', '--format=%(refname)', 'refs/heads/wip')).trim(), ref);
  });

it('checks local changes before fetch and rechecks for changes made during fetch', async (test) => {
  const { source, target } = await repositories(test);
  const initial = await new GitSyncManager().prepareGitSnapshot(source);
  assert.ok(initial);
  let fetches = 0;
  const scratch = path.join(target, 'scratch.txt');
  const manager = new GitSyncManager({ run: async (command) => {
    if (command.args.includes('fetch')) {
      fetches++;
      await writeFile(scratch, 'created during fetch\n');
    }
    return runCommand(command);
  } });
  const conflicts: string[] = [];
  manager.on('git-conflict', ({ reason }) => conflicts.push(reason));
  await writeFile(scratch, 'local draft\n');
  assert.deepEqual(await manager.restoreGitState(target, initial), { status: 'blocked', reason: 'dirty-worktree' });
  assert.equal(fetches, 0);
  assert.equal((await readFile(scratch, 'utf8')).trim(), 'local draft');
  await unlink(scratch);
  assert.deepEqual(await manager.restoreGitState(target, initial), { status: 'blocked', reason: 'dirty-worktree' });
  assert.equal(fetches, 1);
  assert.equal((await readFile(scratch, 'utf8')).trim(), 'created during fetch');
  assert.deepEqual(conflicts, ['dirty-worktree', 'dirty-worktree']);
});

it('protects ignored files that would be overwritten by a WIP checkout', async (test) => {
  const { source, target } = await repositories(test);
  const manager = new GitSyncManager({ autoPushWip: true });
  await writeFile(path.join(source, 'personal.txt'), 'from source\n');
  const meta = await manager.prepareGitSnapshot(source);
  assert.ok(meta?.wipPushed);
  const localFile = path.join(target, 'personal.txt');
  await writeFile(localFile, 'local ignored data\n');
  await writeFile(path.join(target, '.git', 'info', 'exclude'), 'personal.txt\n');
  assert.equal(await git(target, 'status', '--porcelain'), '');
  assert.deepEqual(await manager.restoreGitState(target, meta), { status: 'blocked', reason: 'checkout-blocked' });
  assert.equal((await readFile(localFile, 'utf8')).trim(), 'local ignored data');
  assert.equal((await git(target, 'symbolic-ref', '--short', 'HEAD')).trim(), 'main');
});

it('uses origin from the target configuration, redacts credentials and blocks a different repository', async (test) => {
  const { source, target } = await repositories(test);
  await git(source, 'remote', 'set-url', 'origin', 'https://user:secret@example.test/owner/repo.git?auth=secret');
  const manager = new GitSyncManager();
  const meta = await manager.prepareGitSnapshot(source);
  assert.ok(meta);
  assert.equal(meta.repoUrl, 'https://example.test/owner/repo.git');
  assert.deepEqual(await manager.restoreGitState(target, meta), { status: 'blocked', reason: 'origin-mismatch' });
});

it('does not move an existing local branch that has diverged from the recorded commit', async (test) => {
  const { source, target } = await repositories(test);
  const manager = new GitSyncManager();
  const meta = await manager.prepareGitSnapshot(source);
  assert.ok(meta);
  await git(target, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'local commit');
  const localHead = await git(target, 'rev-parse', 'HEAD');
  assert.deepEqual(await manager.restoreGitState(target, meta), { status: 'blocked', reason: 'branch-diverged' });
  assert.equal(await git(target, 'rev-parse', 'HEAD'), localHead);
});

it('fetches and checks out the exact clean snapshot in a single-branch clone', async (test) => {
  const { source, target } = await repositories(test);
  await git(source, 'switch', '-c', 'feature');
  await writeFile(path.join(source, 'feature.txt'), 'feature snapshot\n');
  await git(source, 'add', '--all');
  await git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'feature');
  await git(source, 'push', 'origin', 'feature');

  const manager = new GitSyncManager();
  const meta = await manager.prepareGitSnapshot(source);
  assert.ok(meta?.commitHash);
  assert.equal(meta.hasUncommittedChanges, false);
  assert.equal(meta.wipBranchName, null);
  await git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'later');
  await git(source, 'push', 'origin', 'feature');

  assert.deepEqual(await manager.restoreGitState(target, meta), { status: 'restored', branchName: 'feature', commitHash: meta.commitHash });
  assert.equal((await git(target, 'rev-parse', 'HEAD')).trim(), meta.commitHash);
  assert.equal((await readFile(path.join(target, 'feature.txt'), 'utf8')).trim(), 'feature snapshot');
});

it('reports an untracked nested Git repository instead of silently committing a gitlink', async (test) => {
  const { source } = await repositories(test);
  const nested = path.join(source, 'nested');
  await git(source, 'init', '--initial-branch=main', nested);
  await writeFile(path.join(nested, 'nested.txt'), 'separate repository\n');
  await git(nested, 'add', '--all');
  await git(nested, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'nested');
  const manager = new GitSyncManager();
  const warnings: string[] = [];
  manager.on('git-sync-warning', ({ reason }) => warnings.push(reason));
  const meta = await manager.prepareGitSnapshot(source);
  assert.ok(meta?.hasUncommittedChanges);
  assert.equal(meta.wipBranchName, null);
  assert.deepEqual(warnings, ['unsupported-changes']);
});

it('can retain a WIP before the first commit and blocks a clean snapshot with no commit', async (test) => {
  const { directory } = await repositories(test);
  const empty = path.join(directory, 'unborn');
  await git(directory, 'init', '--initial-branch=main', empty);
  const manager = new GitSyncManager();
  const initial = await manager.prepareGitSnapshot(empty);
  assert.ok(initial);
  assert.equal(initial.commitHash, null);
  assert.deepEqual(await manager.restoreGitState(empty, initial), { status: 'blocked', reason: 'snapshot-unavailable' });
  await writeFile(path.join(empty, 'draft.txt'), 'before first commit\n');
  const meta = await manager.prepareGitSnapshot(empty);
  assert.ok(meta?.wipBranchName);
  assert.equal(meta.commitHash, null);
  assert.equal((await git(empty, 'show', `${meta.wipBranchName}:draft.txt`)).trim(), 'before first commit');
  assert.equal((await git(empty, 'symbolic-ref', '--short', 'HEAD')).trim(), 'main');
});
