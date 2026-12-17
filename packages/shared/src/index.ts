export {
  browserTabSchema,
  encryptedSnapshotSchema,
  MAX_ENCRYPTED_PAYLOAD_LENGTH,
  osTypeSchema,
  workspaceSnapshotSchema,
  type BrowserTabSnapshot,
  type EditorSnapshot,
  type EncryptedWorkspaceSnapshot,
  type LegacyWorkspaceSnapshot,
  type OsType,
  type TerminalSnapshot,
  type WorkspaceSnapshot,
} from './snapshot.js';
export { portablePathSchema, type PortablePath, type UnmappedPath } from './portable-path.js';
export { gitObjectIdSchema, gitSnapshotMetadataSchema, portableGitRepoUrl, type GitSnapshotMetadata } from './git-snapshot.js';
export { hasLocalPathInBrowserTitle, hasLocalPathInWebUrl } from './browser-privacy.js';
