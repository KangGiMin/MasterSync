import type { EncryptedWorkspaceSnapshot, OsType } from 'shared';
import type { OnlineDevice, SnapshotNotice, StoredSnapshot } from 'shared/realtime';
import type { DeviceIdentity } from './auth/tokens.js';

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
  startSession(identity: DeviceIdentity, session: RefreshSession, registration?: DeviceRegistration): Promise<boolean>;
  rotateSession(identity: DeviceIdentity, previousHash: Buffer, session: RefreshSession): Promise<boolean>;
  findDevice(identity: DeviceIdentity): Promise<OnlineDevice | null>;
  saveSnapshot(identity: DeviceIdentity, envelope: EncryptedWorkspaceSnapshot):
    Promise<{ snapshot: SnapshotNotice; inserted: boolean } | null>;
  latestSnapshot(identity: DeviceIdentity): Promise<StoredSnapshot | null>;
  snapshotHistory(userId: string, before: string | undefined): Promise<{ snapshots: StoredSnapshot[]; nextCursor: string | null }>;
}
