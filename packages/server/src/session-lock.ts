import type { SessionIdentity } from './auth/tokens.js';
import type { Queryable } from './db.js';

export async function lockActiveSession(client: Queryable, { userId, deviceId, sessionId }: SessionIdentity): Promise<boolean> {
  // Session changes acquire the device lock first. Read the session after any competing change commits.
  const { rows: [device] } = await client.query(`
    SELECT id FROM workspace_sync.devices WHERE user_id = $1 AND id = $2 AND revoked_at IS NULL FOR SHARE`, [userId, deviceId]);
  if (!device) return false;

  const { rows: [session] } = await client.query(`
    SELECT device_id FROM workspace_sync.refresh_sessions
    WHERE user_id = $1 AND device_id = $2 AND session_id = $3 AND expires_at > clock_timestamp()`, [userId, deviceId, sessionId]);
  return !!session;
}
