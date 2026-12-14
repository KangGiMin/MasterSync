import type { EncryptedWorkspaceSnapshot, OsType } from './snapshot.js';

export const SYNC_NAMESPACE = '/sync';

export interface OnlineDevice {
  deviceId: string;
  deviceName: string;
  osType: OsType;
}

export interface SnapshotNotice {
  id: string;
  sourceDeviceId: string;
  createdAt: string;
}

export type StoredSnapshot = SnapshotNotice & EncryptedWorkspaceSnapshot;
export type SyncError = 'invalid_access_token' | 'invalid_snapshot_envelope' | 'invalid_request' | 'internal_error';
export type SyncResult<T> = { ok: true; data: T } | { ok: false; error: SyncError };

export interface SyncClientEvents {
  'snapshot:push': (envelope: EncryptedWorkspaceSnapshot, ack?: (reply: SyncResult<SnapshotNotice>) => void) => void;
  'snapshot:pull_latest': (ack: (reply: SyncResult<StoredSnapshot | null>) => void) => void;
}

export interface SyncServerEvents {
  'devices:presence': (devices: OnlineDevice[]) => void;
  'snapshot:available': (snapshot: SnapshotNotice) => void;
  'sync:error': (reply: { ok: false; error: SyncError }) => void;
}
