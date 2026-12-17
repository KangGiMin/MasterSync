import type { OnlineDevice } from 'shared/realtime';
import type { RegisteredDevice } from 'shared/auth';
import type { Database } from './db.js';
import type { Repository } from './repository.js';
import { lockActiveSession } from './session-lock.js';
import { findSnapshot, latestSnapshot, saveSnapshot, snapshotHistory, snapshotNotices } from './snapshot-store.js';

export function createPostgresRepository(db: Database): Repository {
  return {
    async checkHealth() { await db.query('SELECT 1'); },

    async createUser(email, passwordHash) {
      const { rows: [user] } = await db.query<{ id: string }>(`
        INSERT INTO workspace_sync.users (email, password_hash) VALUES ($1, $2)
        ON CONFLICT (email) DO NOTHING
        RETURNING id`, [email, passwordHash]);
      return user?.id ?? null;
    },

    async findUser(email) {
      const { rows: [user] } = await db.query<{ id: string; passwordHash: string }>(`
        SELECT id, password_hash AS "passwordHash" FROM workspace_sync.users WHERE email = $1`, [email]);
      return user ?? null;
    },

    async findPasswordHash(userId) {
      const { rows: [user] } = await db.query<{ passwordHash: string }>(`
        SELECT password_hash AS "passwordHash" FROM workspace_sync.users WHERE id = $1`, [userId]);
      return user?.passwordHash;
    },

    async listDevices(userId) {
      const { rows } = await db.query<Omit<RegisteredDevice, 'lastSeenAt' | 'revokedAt'> & { lastSeenAt: Date; revokedAt: Date | null }>(`
        SELECT id AS "deviceId", device_name AS "deviceName", os_type AS "osType",
               last_seen_at AS "lastSeenAt", revoked_at AS "revokedAt"
        FROM workspace_sync.devices WHERE user_id = $1 ORDER BY last_seen_at DESC, id`, [userId]);
      return rows.map(({ lastSeenAt, revokedAt, ...device }) => ({
        ...device, lastSeenAt: lastSeenAt.toISOString(), revokedAt: revokedAt?.toISOString() ?? null,
      }));
    },

    async startSession({ userId, deviceId, sessionId }, { tokenHash, expiresAt }, registration) {
      const parameters = [userId, deviceId, tokenHash, expiresAt, sessionId];
      const deviceQuery = registration
        ? `INSERT INTO workspace_sync.devices (user_id, id, device_name, os_type, public_key)
           VALUES ($1, $2, $6, $7, $8) RETURNING user_id, id`
        : `UPDATE workspace_sync.devices SET last_seen_at = now()
           WHERE user_id = $1 AND id = $2 AND revoked_at IS NULL RETURNING user_id, id`;
      const { rows } = await db.query(`
        WITH device AS (${deviceQuery})
        INSERT INTO workspace_sync.refresh_sessions (user_id, device_id, token_hash, expires_at, session_id)
        SELECT user_id, id, $3, $4, $5 FROM device
        ON CONFLICT (device_id) DO UPDATE
        SET token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at, session_id = EXCLUDED.session_id
        RETURNING device_id`, registration
        ? [...parameters, registration.deviceName, registration.osType, registration.publicKey]
        : parameters);
      return rows.length > 0;
    },

    async rotateSession({ userId, deviceId, sessionId }, previousHash, { tokenHash, expiresAt }) {
      // Lock the device first, using the same lock order as login.
      const { rows } = await db.query(`
        WITH device AS (
          SELECT id, user_id FROM workspace_sync.devices
          WHERE user_id = $1 AND id = $2 AND revoked_at IS NULL FOR NO KEY UPDATE
        ), refreshed AS (
          UPDATE workspace_sync.refresh_sessions AS session
          SET token_hash = $4, expires_at = $5
          FROM device
          WHERE session.user_id = device.user_id AND session.device_id = device.id
            AND session.token_hash = $3 AND session.expires_at > now() AND session.session_id = $6
          RETURNING session.device_id
        )
        UPDATE workspace_sync.devices SET last_seen_at = now()
        WHERE user_id = $1 AND id IN (SELECT device_id FROM refreshed)
        RETURNING id AS device_id`, [userId, deviceId, previousHash, tokenHash, expiresAt, sessionId]);
      return rows.length > 0;
    },

    async endSession({ userId, deviceId, sessionId }) {
      await db.transaction(async (client) => {
        await client.query(`SELECT id FROM workspace_sync.devices WHERE user_id = $1 AND id = $2 FOR NO KEY UPDATE`, [userId, deviceId]);
        await client.query(`DELETE FROM workspace_sync.refresh_sessions WHERE user_id = $1 AND device_id = $2 AND session_id = $3`,
          [userId, deviceId, sessionId]);
      });
    },

    async revokeDevice(actor, deviceId) {
      const { userId } = actor;
      return db.transaction(async (client) => {
        // An account can revoke two devices concurrently. Take the account lock before either device lock.
        await client.query(`SELECT id FROM workspace_sync.users WHERE id = $1 FOR NO KEY UPDATE`, [userId]);
        if (!await lockActiveSession(client, actor)) return 'invalid_session';
        const { rows } = await client.query(`
          UPDATE workspace_sync.devices SET revoked_at = COALESCE(revoked_at, now())
          WHERE user_id = $1 AND id = $2 RETURNING id`, [userId, deviceId]);
        if (rows.length === 0) return 'not_found';
        await client.query(`DELETE FROM workspace_sync.refresh_sessions WHERE user_id = $1 AND device_id = $2`, [userId, deviceId]);
        return 'revoked';
      });
    },

    async findActiveDevice({ userId, deviceId, sessionId }) {
      const { rows: [device] } = await db.query<OnlineDevice & Record<string, unknown>>(`
        SELECT devices.id AS "deviceId", devices.device_name AS "deviceName", devices.os_type AS "osType"
        FROM workspace_sync.devices AS devices
        JOIN workspace_sync.refresh_sessions AS session ON session.user_id = devices.user_id AND session.device_id = devices.id
        WHERE devices.user_id = $1 AND devices.id = $2 AND devices.revoked_at IS NULL
          AND session.session_id = $3 AND session.expires_at > now()`, [userId, deviceId, sessionId]);
      return device ?? null;
    },

    saveSnapshot: (identity, envelope) => saveSnapshot(db, identity, envelope),
    latestSnapshot: (identity) => latestSnapshot(db, identity),
    snapshotNotices: (userId) => snapshotNotices(db, userId),
    findSnapshot: (userId, snapshotId) => findSnapshot(db, userId, snapshotId),
    snapshotHistory: (userId, before) => snapshotHistory(db, userId, before),
  };
}
