import { z } from 'zod';
import { gitSnapshotMetadataSchema } from './git-snapshot.js';
import { legacyPortablePathSchema, portablePathSchema, UNMAPPED_PREFIX } from './portable-path.js';

export const osTypeSchema = z.enum(['win32', 'darwin']);
export type OsType = z.infer<typeof osTypeSchema>;

const portableText = z.string().refine((value) => !value.includes(UNMAPPED_PREFIX));

function workspaceUrlSchema(paths: typeof portablePathSchema) {
  return z.union([
    z.url({ protocol: /^https?$/u }),
    z.templateLiteral(['file:', paths])
      .refine((url) => paths.safeParse(url.slice('file:'.length)).success),
  ]);
}

export const browserTabSchema = z.strictObject({
  windowId: z.int().nonnegative(),
  tabIndex: z.int().nonnegative(),
  url: workspaceUrlSchema(portablePathSchema).refine((url) => !url.includes(UNMAPPED_PREFIX)),
  title: portableText,
  pinned: z.boolean(),
  active: z.boolean().optional(),
});

const terminalSchema = z.strictObject({
  app: portableText.trim().min(1),
  portableCwd: portablePathSchema,
  // Capture adapters normalize path arguments or use null when a command cannot be serialized safely.
  lastCommand: portableText.nullable(),
  gitBranch: portableText.nullable(),
});

const editorSchema = z.strictObject({
  ide: portableText.trim().min(1),
  projects: z.array(z.strictObject({ portablePath: portablePathSchema })),
});

export const workspaceSnapshotSchema = z.strictObject({
  tabs: z.array(browserTabSchema),
  terminals: z.array(terminalSchema),
  editors: z.array(editorSchema),
  git: z.array(z.strictObject({ portablePath: portablePathSchema, metadata: gitSnapshotMetadataSchema })).optional(),
});

export type BrowserTabSnapshot = z.infer<typeof browserTabSchema>;
export type TerminalSnapshot = z.infer<typeof terminalSchema>;
export type EditorSnapshot = z.infer<typeof editorSchema>;
export type WorkspaceSnapshot = z.infer<typeof workspaceSnapshotSchema>;

const legacyWorkspaceSnapshotSchema = z.strictObject({
  urls: z.array(workspaceUrlSchema(legacyPortablePathSchema)),
  files: z.array(legacyPortablePathSchema),
  terminals: z.array(z.strictObject({ cwd: legacyPortablePathSchema })),
});

export type LegacyWorkspaceSnapshot = z.infer<typeof legacyWorkspaceSnapshotSchema>;
export const storedWorkspaceSnapshotSchema = z.union([workspaceSnapshotSchema, legacyWorkspaceSnapshotSchema]);

export const MAX_SNAPSHOT_BYTES = 1024 * 1024;
export const SNAPSHOT_SALT_BYTES = 16;
export const SNAPSHOT_IV_BYTES = 12;
export const SNAPSHOT_TAG_BYTES = 16;
export const MAX_ENCRYPTED_PAYLOAD_LENGTH = Math.ceil(
  (1 + SNAPSHOT_SALT_BYTES + MAX_SNAPSHOT_BYTES) * 4 / 3,
);

export const encryptedSnapshotSchema = z.strictObject({
  encryptedPayload: z.base64url().min(24).max(MAX_ENCRYPTED_PAYLOAD_LENGTH),
  iv: z.base64url().length(16),
  authTag: z.base64url().length(22).regex(/[AQgw]$/u),
});

export type EncryptedWorkspaceSnapshot = z.infer<typeof encryptedSnapshotSchema>;
