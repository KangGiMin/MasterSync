import { homedir } from 'node:os';
import path from 'node:path';
import type { PortablePath, TerminalSnapshot } from 'shared';
import { z } from 'zod';
import { captureTerminal, captureVscode, portableDirectory } from './capture-support.js';
import { queuedCommands, type AdapterOptions, type CaptureIssue, type CaptureResult, type ICaptureAdapter } from './types.js';
import { windowsPowerShell, windowsProcessScript } from './windows-processes.js';

const processList = z.array(z.object({
  pid: z.int().positive(), parentPid: z.int().nonnegative(), image: z.string(),
  created: z.string().regex(/^\d+$/u).transform(BigInt),
  observed: z.boolean(), interactive: z.boolean(), cwd: z.string().nullable(),
}));

type ProcessRow = z.infer<typeof processList>[number];

export interface WindowsProcessObservation {
  pid: number;
  parentPid: number;
  image: string;
  host?: 'Windows Terminal' | 'vscode';
  portableCwd?: PortablePath;
}

function hostOf(process: ProcessRow, byPid: ReadonlyMap<number, ProcessRow>): WindowsProcessObservation['host'] {
  let child = process;
  const visited = new Set([child.pid]);
  for (let parent = byPid.get(child.parentPid); parent; parent = byPid.get(child.parentPid)) {
    if (visited.has(parent.pid) || parent.created === 0n || parent.created > child.created) return undefined;
    if (parent.observed && parent.image.toLowerCase() === 'windowsterminal.exe') return 'Windows Terminal';
    if (parent.observed && parent.image.toLowerCase() === 'code.exe') return 'vscode';
    visited.add(parent.pid);
    child = parent;
  }
  return undefined;
}

export class WindowsCaptureAdapter implements ICaptureAdapter {
  private readonly run;
  private readonly storage: string;

  constructor(private readonly options: AdapterOptions & { vscodeStorage?: string }) {
    this.run = queuedCommands(options);
    const appData = process.env.APPDATA ?? path.win32.join(homedir(), 'AppData', 'Roaming');
    this.storage = options.vscodeStorage ?? path.win32.join(appData, 'Code', 'User', 'globalStorage', 'storage.json');
  }

  async capture(): Promise<CaptureResult & { processes: WindowsProcessObservation[] }> {
    const [terminal, editor] = await Promise.allSettled([
      this.captureProcesses(), captureVscode(this.storage, this.options.paths, path.win32),
    ]);
    const issues: CaptureIssue[] = [];
    if (terminal.status === 'fulfilled') issues.push(...terminal.value.issues);
    else issues.push({ component: 'terminal', reason: 'unavailable' });
    if (editor.status === 'fulfilled') issues.push(...editor.value.issues);
    else issues.push({ component: 'vscode', reason: 'unavailable' });
    return {
      snapshot: {
        terminals: terminal.status === 'fulfilled' ? terminal.value.terminals : [],
        editors: editor.status === 'fulfilled' ? editor.value.editors : [],
      },
      processes: terminal.status === 'fulfilled' ? terminal.value.processes : [],
      issues,
    };
  }

  private async captureProcesses() {
    const input = await this.run({ file: windowsPowerShell(), args: [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(windowsProcessScript, 'utf16le').toString('base64'),
    ], timeout: 20_000 });
    const rows = processList.parse(JSON.parse(input.replace(/^\uFEFF/u, '')));
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    const processes: WindowsProcessObservation[] = [];
    const terminals: TerminalSnapshot[] = [];
    const issues: CaptureIssue[] = [];
    for (const row of rows) {
      if (!row.observed) continue;
      const host = hostOf(row, byPid);
      const portableCwd = row.cwd ? portableDirectory(row.cwd, this.options.paths) : undefined;
      processes.push({ pid: row.pid, parentPid: row.parentPid, image: row.image, host, portableCwd });
      if (!row.interactive) continue;
      if (!row.cwd || !portableCwd) {
        issues.push({ component: 'terminal', reason: row.cwd ? 'unmapped' : 'cwd-unavailable' });
        continue;
      }
      const app = host ?? (row.image.toLowerCase() === 'cmd.exe' ? 'Command Prompt' : 'PowerShell');
      const [captured] = await Promise.allSettled([captureTerminal(app, row.cwd, this.options.paths, path.win32)]);
      if (captured.status === 'fulfilled' && captured.value) terminals.push(captured.value);
      else issues.push({ component: 'terminal', reason: 'unavailable' });
    }
    return { terminals, processes, issues };
  }
}
