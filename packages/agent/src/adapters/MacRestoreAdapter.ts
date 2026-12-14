import { existsSync } from 'node:fs';
import { DevelopmentRestoreAdapter } from './DevelopmentRestoreAdapter.js';
import { macPreferredTerminal, macRestoreIterm, macRestoreTerminal } from './mac-scripts.js';
import type { AdapterOptions } from './types.js';

export class MacRestoreAdapter extends DevelopmentRestoreAdapter {
  constructor(private readonly settings: AdapterOptions & { codePath?: string }) {
    super(settings);
  }

  protected launchers() {
    let preferred: Promise<string> | undefined;
    const installedCli = '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code';
    const code = this.settings.codePath ?? (existsSync(installedCli) ? installedCli : undefined);
    return {
      terminal: async (directory: string) => {
        if (/[\u0000-\u001f\u007f]/u.test(directory)) throw new Error('Unsupported terminal directory');
        preferred ??= this.run({ file: '/usr/bin/osascript', args: ['-e', macPreferredTerminal] });
        const terminal = (await preferred).trim();
        if (terminal !== 'terminal' && terminal !== 'iterm2') throw new Error('Unknown terminal application');
        await this.run({
          file: '/usr/bin/osascript', args: ['-e', terminal === 'iterm2' ? macRestoreIterm : macRestoreTerminal, directory],
        });
      },
      vscode: (directory: string) => this.run(code
        ? { file: code, args: [directory] }
        : { file: '/usr/bin/open', args: ['-b', 'com.microsoft.VSCode', directory] }),
    };
  }
}
