import type { EncryptedWorkspaceSnapshot } from 'shared';
import type { SnapshotNotice, StoredSnapshot } from 'shared/realtime';
import type { SessionIdentity } from './auth/tokens.js';
import type { Database, Queryable } from './db.js';
import { RETAINED_SNAPSHOTS, SNAPSHOT_PAGE_SIZE } from './repository.js';
import { lockActiveSession } from './session-lock.js';

const NOTICE_COLUMNS = 'id, source_device_id AS "sourceDeviceId", created_at AS "createdAt"';
const SNAPSHOT_COLUMNS = `${NOTICE_COLUMNS}, encrypted_payload AS "encryptedPayload", iv, auth_tag AS "authTag"`;

type NoticeRow = Omit<SnapshotNotice, 'createdAt'> & { createdAt: Date };
type SnapshotRow = NoticeRow & EncryptedWorkspaceSnapshot;

function toWire<Row extends NoticeRow>(row: Row): Omit<Row, 'createdAt'> & { createdAt: string } {
  const { createdAt, ...fields } = row;
  return { ...fields, createdAt: createdAt.toISOString() };
}

export async function saveSnapshot(db: Database, identity: SessionIdentity, envelope: EncryptedWorkspaceSnapshot):
Promise<{ snapshot: SnapshotNotice; inserted: boolean } | null> {
  const { userId, deviceId } = identity;
  const { encryptedPayload, iv, authTag } = envelope;
  return db.transaction(async (client) => {
    // A per-user row lock serializes writers across instances. Subsequent statements see prior commits.
    const { rows: [owner] } = await client.query<{ id: string }>(
      'SELECT id FROM workspace_sync.users WHERE id = $1 FOR NO KEY UPDATE', [userId],
    );
    if (!owner) return null;

    if (!await lockActiveSession(client, identity)) return null;

    const args = [userId, deviceId, encryptedPayload, iv, authTag];
    const { rows: [existing] } = await client.query<NoticeRow>(`
      SELECT ${NOTICE_COLUMNS} FROM (
        SELECT id, source_device_id, created_at, encrypted_payload, iv, auth_tag
        FROM workspace_sync.workspace_snapshots WHERE user_id = $1
        ORDER BY created_at DESC, id DESC LIMIT $6
      ) AS retained
      WHERE source_device_id = $2 AND encrypted_payload = $3 AND iv = $4 AND auth_tag = $5
      ORDER BY created_at DESC, id DESC LIMIT 1`, [...args, RETAINED_SNAPSHOTS]);

    const snapshot = existing ?? (await client.query<NoticeRow>(`
      INSERT INTO workspace_sync.workspace_snapshots
        (user_id, source_device_id, encrypted_payload, iv, auth_tag, created_at)
      VALUES ($1, $2, $3, $4, $5, statement_timestamp())
      RETURNING ${NOTICE_COLUMNS}`, args)).rows[0];

    await client.query(`
      DELETE FROM workspace_sync.workspace_snapshots
      WHERE user_id = $1 AND id IN (
        SELECT id FROM workspace_sync.workspace_snapshots WHERE user_id = $1
        ORDER BY created_at DESC, id DESC OFFSET $2
      )`, [userId, RETAINED_SNAPSHOTS]);
    return { snapshot: toWire(snapshot), inserted: !existing };
  });
}

export async function latestSnapshot(db: Queryable, { userId, deviceId, sessionId }: SessionIdentity): Promise<StoredSnapshot | null> {
  const { rows: [snapshot] } = await db.query<SnapshotRow>(`
    SELECT ${SNAPSHOT_COLUMNS} FROM workspace_sync.workspace_snapshots
    WHERE user_id = $1 AND EXISTS (
      SELECT 1 FROM workspace_sync.refresh_sessions WHERE user_id = $1 AND device_id = $2 AND session_id = $3 AND expires_at > now()
    )
    ORDER BY created_at DESC, id DESC LIMIT 1`, [userId, deviceId, sessionId]);
  return snapshot ? toWire(snapshot) : null;
}

export async function snapshotNotices(db: Queryable, userId: string): Promise<SnapshotNotice[]> {
  const { rows } = await db.query<NoticeRow>(`
    SELECT ${NOTICE_COLUMNS} FROM workspace_sync.workspace_snapshots WHERE user_id = $1
    ORDER BY created_at DESC, id DESC LIMIT $2`, [userId, RETAINED_SNAPSHOTS]);
  return rows.map(toWire);
}

export async function findSnapshot(db: Queryable, userId: string, snapshotId: string): Promise<StoredSnapshot | null> {
  const { rows: [snapshot] } = await db.query<SnapshotRow>(`
    SELECT ${SNAPSHOT_COLUMNS} FROM workspace_sync.workspace_snapshots WHERE user_id = $1 AND id = $2`, [userId, snapshotId]);
  return snapshot ? toWire(snapshot) : null;
}

export async function snapshotHistory(db: Queryable, userId: string, before: string | undefined) {
  const { rows } = await db.query<SnapshotRow>(`
    SELECT ${SNAPSHOT_COLUMNS} FROM workspace_sync.workspace_snapshots
    WHERE user_id = $1 AND ($2::uuid IS NULL OR (created_at, id) < (
      SELECT created_at, id FROM workspace_sync.workspace_snapshots WHERE user_id = $1 AND id = $2
    ))
    ORDER BY created_at DESC, id DESC LIMIT $3`, [userId, before ?? null, SNAPSHOT_PAGE_SIZE + 1]);
  const snapshots = rows.slice(0, SNAPSHOT_PAGE_SIZE).map(toWire);
  const nextCursor = rows.length > SNAPSHOT_PAGE_SIZE ? snapshots[SNAPSHOT_PAGE_SIZE - 1].id : null;
  return { snapshots, nextCursor };
}
