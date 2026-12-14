import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, type ParseError } from 'jsonc-parser';
import { portablePathSchema, type EditorSnapshot, type PortablePath, type TerminalSnapshot } from 'shared';
import type { PathNormalizer } from 'shared/path-normalizer';
import { z } from 'zod';
import type { CaptureIssue } from './types.js';

const codeState = z.object({ windowsState: z.object({
  openedWindows: z.array(z.unknown()).default([]), lastActiveWindow: z.unknown().optional(),
}).optional() });
const codeWindow = z.object({
  folder: z.string().optional(),
  workspaceIdentifier: z.object({ configURIPath: z.string() }).optional(),
  remoteAuthority: z.string().optional(),
});
const workspace = z.object({ folders: z.array(z.unknown()) });
const workspaceFolder = z.union([z.object({ path: z.string().min(1) }), z.object({ uri: z.string() })]);

export function portableDirectory(directory: string, paths: PathNormalizer): PortablePath | undefined {
  try {
    const result = portablePathSchema.safeParse(paths.toPortablePath(directory));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

function fromFileUri(uri: string, platform: typeof path.posix): string | undefined {
  try { return fileURLToPath(uri, { windows: platform === path.win32 }); }
  catch { return undefined; }
}

async function readWorkspace(file: string, platform: typeof path.posix): Promise<string[]> {
  const errors: ParseError[] = [];
  const data: unknown = parse(await readFile(file, 'utf8'), errors, { allowTrailingComma: true });
  if (errors.length) throw new Error('Invalid VS Code workspace');
  return workspace.parse(data).folders.flatMap((entry) => {
    const folder = workspaceFolder.safeParse(entry);
    if (!folder.success) return [];
    if ('path' in folder.data) return [platform.resolve(platform.dirname(file), folder.data.path)];
    const local = fromFileUri(folder.data.uri, platform);
    return local === undefined ? [] : [local];
  });
}

export async function captureVscode(file: string, paths: PathNormalizer, platform: typeof path.posix): Promise<{
  editors: EditorSnapshot[]; issues: CaptureIssue[];
}> {
  let input: string;
  try { input = await readFile(file, 'utf8'); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { editors: [], issues: [] };
    throw error;
  }
  const { windowsState } = codeState.parse(JSON.parse(input.replace(/^\uFEFF/u, '')));
  const projects = new Set<PortablePath>();
  const visitedWorkspaces = new Set<string>();
  const issues: CaptureIssue[] = [];
  for (const record of [...(windowsState?.openedWindows ?? []), windowsState?.lastActiveWindow]) {
    const window = codeWindow.safeParse(record);
    if (!window.success || window.data.remoteAuthority) continue;
    const { folder, workspaceIdentifier } = window.data;
    const local = folder && fromFileUri(folder, platform);
    const config = workspaceIdentifier && fromFileUri(workspaceIdentifier.configURIPath, platform);
    let directories = local ? [local] : [];
    if (config && !visitedWorkspaces.has(config)) {
      visitedWorkspaces.add(config);
      const [result] = await Promise.allSettled([readWorkspace(config, platform)]);
      if (result.status === 'fulfilled') directories = [...directories, ...result.value];
      else issues.push({ component: 'vscode', reason: 'unavailable' });
    }
    for (const directory of directories) {
      const portable = portableDirectory(directory, paths);
      if (portable) projects.add(portable);
      else issues.push({ component: 'vscode', reason: 'unmapped' });
    }
  }
  return { editors: projects.size ? [{ ide: 'vscode', projects: [...projects].map((portablePath) => ({ portablePath })) }] : [], issues };
}

export async function captureTerminal(
  app: string, directory: string, paths: PathNormalizer, platform: typeof path.posix,
): Promise<TerminalSnapshot | undefined> {
  const portableCwd = portableDirectory(directory, paths);
  if (!portableCwd) return undefined;
  let ancestor = directory;
  let gitBranch: string | null = null;
  for (;;) {
    const dotGit = platform.join(ancestor, '.git');
    let gitDirectory = dotGit;
    try {
      const kind = await stat(dotGit);
      if (kind.isFile() && kind.size <= 32_768) {
        const pointer = /^gitdir: ([^\r\n]+)\r?\n?$/u.exec(await readFile(dotGit, 'utf8'));
        if (pointer) gitDirectory = platform.resolve(ancestor, pointer[1]);
      }
    } catch { /* This ancestor may be outside a repository. */ }
    try {
      const headPath = platform.join(gitDirectory, 'HEAD');
      const metadata = await stat(headPath);
      if (metadata.isFile() && metadata.size <= 4096) {
        const head = await readFile(headPath, 'utf8');
        const branch = /^ref: refs\/heads\/([^\s~^:?*\\\[\u0000-\u001f\u007f]+)\r?\n?$/u.exec(head)?.[1];
        if (branch && !branch.includes('$UNMAPPED/')) gitBranch = branch;
        break;
      }
    } catch { /* Continue to the next ancestor. */ }
    const parent = platform.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  return { app, portableCwd, lastCommand: null, gitBranch };
}
