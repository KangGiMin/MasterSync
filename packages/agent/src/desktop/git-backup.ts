import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { portablePathSchema, type PortablePath } from 'shared';
import { PathNormalizer } from 'shared/path-normalizer';
import { z } from 'zod';
import { GitSyncManager, gitWipPublicationSchema } from '../git/GitSyncManager.js';

export const queuedGitWipSchema = z.strictObject({
  portablePath: portablePathSchema,
  publication: gitWipPublicationSchema,
});

export type QueuedGitWip = z.infer<typeof queuedGitWipSchema>;

export async function mappedDirectory(paths: PathNormalizer, portable: PortablePath): Promise<string | undefined> {
  try {
    const alias = portable.slice(0, portable.indexOf('/') + 1);
    const [root, directory] = await Promise.all([realpath(paths.toLocalPath(alias)), realpath(paths.toLocalPath(portable))]);
    const relative = path.relative(root, directory);
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) return undefined;
    return (await stat(directory)).isDirectory() ? directory : undefined;
  } catch { return undefined; }
}

export async function publishQueuedGitWip(roots: Record<string, string>, job: QueuedGitWip): Promise<boolean> {
  const directory = await mappedDirectory(new PathNormalizer(roots), job.portablePath);
  return directory !== undefined && await new GitSyncManager().publishGitSnapshot(directory, job.publication);
}
