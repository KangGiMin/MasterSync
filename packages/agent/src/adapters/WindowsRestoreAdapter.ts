import { existsSync } from 'node:fs';
import path from 'node:path';
import { DevelopmentRestoreAdapter } from './DevelopmentRestoreAdapter.js';
import type { AdapterOptions } from './types.js';
import { windowsLocalAppData } from './windows-processes.js';

function vscodeExecutable(): string | undefined {
  const installations = [
    path.win32.join(windowsLocalAppData(), 'Programs'), process.env.ProgramFiles, process.env['ProgramFiles(x86)'],
  ];
  const candidates = installations.flatMap((directory) => directory ? [path.win32.join(directory, 'Microsoft VS Code', 'Code.exe')] : []);
  for (const item of (process.env.PATH ?? '').split(';')) {
    const directory = item.replace(/^"|"$/gu, '');
    if (!path.win32.isAbsolute(directory)) continue;
    candidates.push(path.win32.join(directory, 'Code.exe'));
    if (existsSync(path.win32.join(directory, 'code.cmd'))) candidates.push(path.win32.join(directory, '..', 'Code.exe'));
  }
  return candidates.find((candidate) => existsSync(candidate));
}

export class WindowsRestoreAdapter extends DevelopmentRestoreAdapter {
  constructor(private readonly settings: AdapterOptions & { wtPath?: string; codePath?: string }) {
    super(settings);
  }

  protected launchers() {
    const terminal = this.settings.wtPath ?? path.win32.join(windowsLocalAppData(), 'Microsoft', 'WindowsApps', 'wt.exe');
    const code = this.settings.codePath ?? vscodeExecutable();
    return {
      terminal: (directory: string) => {
        // Windows Terminal expands percent-delimited variables in -d. For a literal
        // percentage path, pass the exact directory as the process CWD instead.
        const useProcessCwd = /%[^%]+%/u.test(directory);
        return this.run({ file: terminal, detached: true, cwd: useProcessCwd ? directory : undefined,
          args: ['-w', '0', 'new-tab', '-d', useProcessCwd ? '.' : directory.replaceAll(';', '\\;')] });
      },
      vscode: async (directory: string) => {
        if (!code) throw new Error('VS Code executable is unavailable');
        const cli = path.win32.join(path.win32.dirname(code), 'resources', 'app', 'out', 'cli.js');
        if (existsSync(cli)) {
          await this.run({ file: code, args: [cli, directory], env: { ELECTRON_RUN_AS_NODE: '1' } });
        } else {
          await this.run({ file: code, args: [directory], detached: true });
        }
      },
    };
  }
}
