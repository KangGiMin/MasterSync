import { homedir } from 'node:os';
import path from 'node:path';
import type { TerminalSnapshot } from 'shared';
import { captureTerminal, captureVscode } from './capture-support.js';
import { macItermTtys, macRunningTerminals, macTerminalTtys } from './mac-scripts.js';
import { queuedCommands, type AdapterOptions, type CaptureIssue, type CaptureResult, type ICaptureAdapter } from './types.js';

const terminalApps = [
  { app: 'iTerm2', id: 'com.googlecode.iterm2', script: macItermTtys },
  { app: 'Terminal.app', id: 'com.apple.Terminal', script: macTerminalTtys },
];
const shells = new Set(['ash', 'bash', 'csh', 'dash', 'fish', 'ksh', 'nu', 'pwsh', 'sh', 'tcsh', 'zsh']);
const ttyName = (tty: string) => tty.replace(/^\/dev\//u, '');

interface ShellProcess { pid: number; parent: number; tty: string }

function shellsByTty(stdout: string, uid: number): Map<string, ShellProcess> {
  const candidates: ShellProcess[] = [];
  const parents = new Map<number, number>();
  for (const line of stdout.split(/\r?\n/u)) {
    const parsed = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/u.exec(line);
    if (!parsed || Number(parsed[3]) !== uid) continue;
    const [, rawPid, rawParent, , tty, command] = parsed;
    const pid = Number(rawPid);
    const parent = Number(rawParent);
    parents.set(pid, parent);
    if (shells.has(path.posix.basename(command).replace(/^-/u, ''))) candidates.push({ pid, parent, tty: ttyName(tty) });
  }

  const depth = (process: ShellProcess) => {
    const seen = new Set([process.pid]);
    let parent = process.parent;
    while (parents.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      parent = parents.get(parent)!;
    }
    return seen.size;
  };
  // Prefer the deepest login or nested shell attached to each TTY over its ancestor shell.
  const byTty = new Map<string, ShellProcess>();
  for (const shell of candidates) {
    const previous = byTty.get(shell.tty);
    if (!previous || depth(shell) > depth(previous)) byTty.set(shell.tty, shell);
  }
  return byTty;
}

export class MacCaptureAdapter implements ICaptureAdapter {
  private readonly run;
  private readonly storage: string;
  private readonly uid: number | undefined;

  constructor(private readonly options: AdapterOptions & { vscodeStorage?: string; uid?: number }) {
    this.run = queuedCommands(options);
    this.uid = options.uid ?? process.getuid?.();
    this.storage = options.vscodeStorage ?? path.posix.join(homedir(), 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'storage.json');
  }

  async capture(): Promise<CaptureResult> {
    const [terminal, editor] = await Promise.allSettled([
      this.captureTerminals(), captureVscode(this.storage, this.options.paths, path.posix),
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
      issues,
    };
  }

  private async captureTerminals() {
    const terminals: TerminalSnapshot[] = [];
    const issues: CaptureIssue[] = [];
    const active = new Set((await this.run({ file: '/usr/bin/osascript', args: ['-e', macRunningTerminals] })).split(/\s+/u));
    const apps = terminalApps.filter(({ id }) => active.has(id));
    if (apps.length === 0) return { terminals, issues };
    if (this.uid === undefined) throw new Error('No local user ID');

    const ttys = await Promise.allSettled(apps.map(({ script }) => this.run({ file: '/usr/bin/osascript', args: ['-e', script] })));
    const listed = ttys.flatMap((result, index) => {
      if (result.status === 'rejected') { issues.push({ component: 'terminal', reason: 'unavailable' }); return []; }
      const devices = new Set(result.value.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean));
      return [...devices].map((tty) => ({ tty, app: apps[index].app }));
    });
    if (listed.length === 0) return { terminals, issues };

    const processes = shellsByTty(await this.run({ file: '/bin/ps', args: ['-ww', '-axo', 'pid=,ppid=,uid=,tty=,comm='] }), this.uid);
    for (const { tty, app } of listed) {
      const shell = processes.get(ttyName(tty));
      if (!shell) { issues.push({ component: 'terminal', reason: 'cwd-unavailable' }); continue; }
      const [cwd] = await Promise.allSettled([this.run({
        file: '/usr/sbin/lsof', args: ['-a', '-p', String(shell.pid), '-d', 'cwd', '-Fn'], env: { LC_ALL: 'en_US.UTF-8' },
      })]);
      const found = cwd.status === 'fulfilled' ? /^p(\d+)\r?\n(?:fcwd\r?\n)?n(\/[^\r\n]*)\r?\n?$/u.exec(cwd.value) : null;
      if (!found || Number(found[1]) !== shell.pid) { issues.push({ component: 'terminal', reason: 'cwd-unavailable' }); continue; }
      const [captured] = await Promise.allSettled([captureTerminal(app, found[2], this.options.paths, path.posix)]);
      if (captured.status === 'fulfilled' && captured.value) terminals.push(captured.value);
      else issues.push({ component: 'terminal', reason: captured.status === 'fulfilled' ? 'unmapped' : 'unavailable' });
    }
    return { terminals, issues };
  }
}
