import type { DeviceRevocation, RegisteredDevice } from 'shared/auth';
import type { OnlineDevice, SnapshotNotice } from 'shared/realtime';

export interface SyncPreferences {
  tabs: boolean;
  terminals: boolean;
  editors: boolean;
  gitWip: boolean;
}

export type ConnectionStatus = 'signed-out' | 'connecting' | 'online' | 'offline';

export interface SettingsView {
  serverUrl: string;
  email?: string;
  deviceName: string;
  deviceId?: string;
  workspaceRoots: Record<string, string>;
  preferences: SyncPreferences;
  passphraseConfigured: boolean;
}

export interface DesktopState {
  settings: SettingsView;
  connection: ConnectionStatus;
  onlineDevices: OnlineDevice[];
  pendingBackups: number;
  operation: { kind: 'push' | 'pull' | null; phase: string; progress: number };
  logs: Array<{ id: number; level: 'info' | 'success' | 'warning' | 'error'; message: string; at: string }>;
  latestBackupAt?: string;
  latestAvailableAt?: string;
}

export interface SettingsUpdate {
  deviceName: string;
  workspaceRoots: Record<string, string>;
  passphrase?: string;
}

export interface SignInInput {
  serverUrl: string;
  email: string;
  password: string;
  deviceName?: string;
  register: boolean;
}

export type ActionResult = { ok: true } | { ok: false; message: string };
export type BackupHistoryResult = { ok: true; snapshots: SnapshotNotice[] } | { ok: false; message: string };
export type RegisteredDevicesResult = { ok: true; devices: RegisteredDevice[] } | { ok: false; message: string };

export interface WorkspaceApi {
  getState(): Promise<DesktopState>;
  subscribe(listener: (state: DesktopState) => void): () => void;
  hide(): Promise<void>;
  push(): Promise<ActionResult>;
  pull(snapshotId?: string): Promise<ActionResult>;
  backupHistory(): Promise<BackupHistoryResult>;
  retryBackups(): Promise<ActionResult>;
  setPreference(key: keyof SyncPreferences, enabled: boolean): Promise<ActionResult>;
  pickFolder(): Promise<string | null>;
  saveSettings(settings: SettingsUpdate): Promise<ActionResult>;
  signIn(credentials: SignInInput): Promise<ActionResult>;
  signOut(): Promise<ActionResult>;
  registeredDevices(): Promise<RegisteredDevicesResult>;
  revokeDevice(input: DeviceRevocation): Promise<ActionResult>;
  copyBridgeToken(): Promise<ActionResult>;
}
