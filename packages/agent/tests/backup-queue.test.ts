import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { SnapshotNotice } from 'shared/realtime';
import { BackupQueue } from '../dist/desktop/backup-queue.js';

const envelope = {
  encryptedPayload: randomBytes(20).toString('base64url'),
  iv: randomBytes(12).toString('base64url'),
  authTag: randomBytes(16).toString('base64url'),
};
const session = { serverUrl: 'https://sync.example.test', deviceId: randomUUID() };
const notice = { id: randomUUID(), sourceDeviceId: session.deviceId, createdAt: new Date().toISOString() };

async function until(predicate: () => boolean) {
  for (let i = 0; i < 125; i++) {
    if (predicate()) return;
    await wait(20);
  }
  assert.fail('Expected queue state was not reached');
}

it('retries an unacknowledged upload with exactly the same encrypted envelope', async (test) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'mastersync-retry-'));
  const attempts: unknown[] = [];
  const uploaded: SnapshotNotice[] = [];
  let pending = 0;
  const queue = new BackupQueue(directory, async (value) => {
    attempts.push(value);
    if (attempts.length === 1) throw new Error('Acknowledgment lost');
    return notice;
  }, { pending(count) { pending = count; }, uploaded(value) { uploaded.push(value); }, warning() {} });
  test.after(async () => { queue.close(); await rm(directory, { recursive: true, force: true }); });

  queue.setSession(session, true);
  await queue.enqueue(envelope);
  await until(() => pending === 0 && uploaded.length === 1);
  assert.deepEqual(attempts, [envelope, envelope]);
  assert.deepEqual(uploaded, [notice]);
});

it('keeps offline backups through a restart and delivers them in order only for the original session', async (test) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'mastersync-outbox-'));
  const nextEnvelope = { ...envelope, iv: randomBytes(12).toString('base64url') };
  const uploaded: unknown[] = [];
  let pending = 0;
  const events = { pending(count: number) { pending = count; }, uploaded() {}, warning() {} };
  const offline = new BackupQueue(directory, async () => assert.fail('An offline device must not send backups'), events);
  const restarted = new BackupQueue(directory, async (value) => { uploaded.push(value); return notice; }, events);
  test.after(async () => { offline.close(); restarted.close(); await rm(directory, { recursive: true, force: true }); });

  offline.setSession(session, false);
  await Promise.all([offline.enqueue(envelope), offline.enqueue(nextEnvelope)]);
  assert.equal(pending, 2);
  offline.close();

  restarted.setSession({ ...session, deviceId: randomUUID() }, true);
  restarted.setSession({ ...session, serverUrl: 'https://other.example.test' }, true);
  await wait(50);
  assert.equal(pending, 0);
  assert.deepEqual(uploaded, []);
  restarted.setSession(session, true);
  await until(() => uploaded.length === 2 && pending === 0);
  assert.deepEqual(uploaded, [envelope, nextEnvelope]);
});
