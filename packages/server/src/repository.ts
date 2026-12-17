import type { EncryptedWorkspaceSnapshot, OsType } from 'shared';
import type { RegisteredDevice } from 'shared/auth';
import type { OnlineDevice, SnapshotNotice, StoredSnapshot } from 'shared/realtime';
import type { SessionIdentity } from './auth/tokens.js';

export const RETAINED_SNAPSHOTS = 20;
export const SNAPSHOT_PAGE_SIZE = 10;

export interface DeviceRegistration {
  deviceName: string;
  osType: OsType;
  publicKey: string;
}

export interface RefreshSession {
  tokenHash: Buffer;
  expiresAt: Date;
}

export interface Repository {
  checkHealth(): Promise<void>;
  createUser(email: string, passwordHash: string): Promise<string | null>;
  findUser(email: string): Promise<{ id: string; passwordHash: string } | null>;
  findPasswordHash(userId: string): Promise<string | undefined>;
  listDevices(userId: string): Promise<RegisteredDevice[]>;
  startSession(identity: SessionIdentity, session: RefreshSession, registration?: DeviceRegistration): Promise<boolean>;
  rotateSession(identity: SessionIdentity, previousHash: Buffer, session: RefreshSession): Promise<boolean>;
  endSession(identity: SessionIdentity): Promise<void>;
  revokeDevice(actor: SessionIdentity, deviceId: string): Promise<'revoked' | 'invalid_session' | 'not_found'>;
  findActiveDevice(identity: SessionIdentity): Promise<OnlineDevice | null>;
  saveSnapshot(identity: SessionIdentity, envelope: EncryptedWorkspaceSnapshot):
    Promise<{ snapshot: SnapshotNotice; inserted: boolean } | null>;
  latestSnapshot(identity: SessionIdentity): Promise<StoredSnapshot | null>;
  snapshotNotices(userId: string): Promise<SnapshotNotice[]>;
  findSnapshot(userId: string, snapshotId: string): Promise<StoredSnapshot | null>;
  snapshotHistory(userId: string, before: string | undefined): Promise<{ snapshots: StoredSnapshot[]; nextCursor: string | null }>;
}
