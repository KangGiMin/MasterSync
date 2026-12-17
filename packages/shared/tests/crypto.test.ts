import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { workspaceSnapshotSchema, type LegacyWorkspaceSnapshot, type WorkspaceSnapshot } from 'shared';
import { decryptWorkspaceSnapshot, encryptWorkspaceSnapshot } from 'shared/crypto';

const snapshot = {
  tabs: [
    { windowId: 1, tabIndex: 0, url: 'https://example.com/작업', title: '작업', pinned: true },
    { windowId: 1, tabIndex: 1, url: 'file:$ROOT_WORK/문서/README.md', title: 'README', pinned: false },
  ],
  terminals: [{ app: 'Windows Terminal', portableCwd: '$ROOT_WORK/', lastCommand: 'git status', gitBranch: 'main' }],
  editors: [{ ide: 'vscode', projects: [{ portablePath: '$ROOT_WORK/문서' }] }],
} satisfies WorkspaceSnapshot;

describe('client snapshot encryption', () => {
  it('round trips Unicode and generates a new salt and IV per encryption', async () => {
    const passphrase = '정확히 같은 마스터 패스프레이즈';
    const first = await encryptWorkspaceSnapshot(snapshot, passphrase);
    const second = await encryptWorkspaceSnapshot(snapshot, passphrase);
    assert.notEqual(first.iv, second.iv);
    assert.notEqual(first.encryptedPayload.slice(0, 22), second.encryptedPayload.slice(0, 22));
    assert.equal(first.iv.length, 16);
    assert.equal(first.authTag.length, 22);
    assert.deepEqual(await decryptWorkspaceSnapshot(first, passphrase), snapshot);
    assert.deepEqual(await decryptWorkspaceSnapshot(second, passphrase), snapshot);
  });

  it('rejects a bad passphrase, modified ciphertext or modified authentication tag', async () => {
    const envelope = await encryptWorkspaceSnapshot(snapshot, 'master passphrase');
    const first = envelope.authTag.startsWith('A') ? 'B' : 'A';
    const changedTag = { ...envelope, authTag: first + envelope.authTag.slice(1) };
    const payload = envelope.encryptedPayload;
    const changedPayload = {
      ...envelope, encryptedPayload: payload.slice(0, 24) + (payload[24] === 'A' ? 'B' : 'A') + payload.slice(25),
    };
    await assert.rejects(decryptWorkspaceSnapshot(envelope, 'wrong passphrase'));
    await assert.rejects(decryptWorkspaceSnapshot(changedTag, 'master passphrase'));
    await assert.rejects(decryptWorkspaceSnapshot(changedPayload, 'master passphrase'));
  });

  it('rejects directory traversal and local file URLs before encryption', async () => {
    await assert.rejects(encryptWorkspaceSnapshot({
      ...snapshot, editors: [{ ide: 'vscode', projects: [{ portablePath: '$ROOT_WORK/../notes.md' }] }],
    }, 'master passphrase'), /Invalid workspace snapshot/u);
    await assert.rejects(encryptWorkspaceSnapshot({
      ...snapshot, tabs: [{ ...snapshot.tabs[0], url: 'file:///C:/notes.md' }],
    }, 'master passphrase'), /Invalid workspace snapshot/u);
  });

  it('rejects literal and encoded local paths in modern and legacy browser data before encryption', async () => {
    for (const url of [
      'https://example.com/?root=C:\\Projects\\private',
      'https://example.com/?root=%252Fcustom%252Fprivate',
      'https://example.com/?%2Fcustom%2Fprivate=1',
      'https://example.com/?root=%FF%3D%252Fcustom%252Fprivate',
      'https://example.com/?root=file%3A%2F%2F%2FVolumes%2FPrivate',
      'https://example.com/?next=https%3A%2F%2Fdocs.example.com%2Fview%3Fq%3DReport%2B%252Fcustom%252Fprivate',
      'https://example.com/preview/D:/Projects/private',
      'https://example.com/preview/%2Fcustom%2Fprivate',
      'https://example.com/preview/Users/alex/private',
      'https://example.com/#/editor?file=%2Fcustom%2Fprivate',
      'https://example.com/#source=%5C%5Cserver%5Cshare%5Cprivate',
    ]) {
      const modern = { ...snapshot, tabs: [{ ...snapshot.tabs[0], url }] };
      const legacy = { urls: [url], files: [], terminals: [] };
      for (const candidate of [modern, legacy]) {
        await assert.rejects(encryptWorkspaceSnapshot(candidate, 'master passphrase'), {
          message: 'Workspace snapshot contains a local path in browser data',
        });
      }
    }
    for (const title of ['App (D:\\Projects\\private)', 'Editor · /custom/private', 'file:///Users/alex/private']) {
      await assert.rejects(encryptWorkspaceSnapshot({ ...snapshot, tabs: [{ ...snapshot.tabs[0], title }] }, 'master passphrase'),
        /local path in browser data/u);
    }
  });

  it('keeps the unmapped-path sentinel out of snapshots and their commands', () => {
    for (const field of ['portableCwd', 'lastCommand'] as const) {
      const terminal = { ...snapshot.terminals[0], [field]: '$UNMAPPED/D:\\private' };
      assert.equal(workspaceSnapshotSchema.safeParse({ ...snapshot, terminals: [terminal] }).success, false);
    }
  });

  it('continues to decrypt the legacy snapshot shape without inventing metadata', async () => {
    const legacy = {
      urls: ['https://example.com/work'],
      files: ['$ROOT_WORK/notes.md'],
      terminals: [{ cwd: '$ROOT_WORK/' }],
    } satisfies LegacyWorkspaceSnapshot;
    const envelope = await encryptWorkspaceSnapshot(legacy, 'master passphrase');
    assert.deepEqual(await decryptWorkspaceSnapshot(envelope, 'master passphrase'), legacy);
  });
});
