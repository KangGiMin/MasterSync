import { z } from 'zod';

const networkProtocols = new Set(['https:', 'http:', 'ssh:', 'git:']);

/** Drops authentication material and represents local filesystem remotes as null. */
export function portableGitRepoUrl(value: string): string | null {
  if (/^[a-z]:|^[a-z][a-z0-9+.-]*::|[\\\s\u0000-\u001f\u007f]/iu.test(value)) {
    return null;
  }
  const scp = /^(?:[^@/:]+@)?(\[[0-9a-f:]+\]|[a-z0-9][a-z0-9.-]*):([^:][^?#]*)$/iu.exec(value);
  try {
    const url = new URL(scp && !value.includes('://')
      ? `ssh://${scp[1]}/${scp[2].replace(/^\/+/, '')}` : value);
    if (!networkProtocols.has(url.protocol) || !url.hostname || url.pathname.length < 2) return null;
    url.hostname = url.hostname.toLowerCase();
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

export const gitObjectIdSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
const branchNameSchema = z.string().min(1).max(1024).refine((name) =>
  name !== '@' && name !== 'HEAD' && !name.startsWith('-') && !name.endsWith('.') && !name.includes('..') && !name.includes('@{') &&
  !/[\s\u0000-\u001f\u007f~^:?*\\\[]/u.test(name) &&
  name.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock')),
);

export const gitSnapshotMetadataSchema = z.strictObject({
  repoUrl: z.string().refine((value) => portableGitRepoUrl(value) === value).nullable(),
  branchName: branchNameSchema.nullable(),
  commitHash: gitObjectIdSchema.nullable(),
  hasUncommittedChanges: z.boolean(),
  wipBranchName: branchNameSchema.refine((name) => /^wip\/sync-[a-zA-Z0-9_-]+-\d+$/u.test(name)).nullable(),
  wipCommitHash: gitObjectIdSchema.optional(),
  wipPushed: z.boolean().optional(),
}).refine(({ hasUncommittedChanges, wipBranchName, wipCommitHash, wipPushed }) =>
  wipBranchName !== null ? hasUncommittedChanges : wipCommitHash === undefined && !wipPushed,
);

export type GitSnapshotMetadata = z.infer<typeof gitSnapshotMetadataSchema>;
