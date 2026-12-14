import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export interface IRestoreAdapter {
  open(url: string): Promise<void>;
}

function browserEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.BROWSER_BRIDGE_TOKEN;
  delete env.BROWSER_BRIDGE_ROOTS;
  delete env.JWT_SECRET;
  delete env.DATABASE_URL;
  return env;
}

class WindowsBrowserAdapter implements IRestoreAdapter {
  async open(url: string): Promise<void> {
    const powershell = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows',
      'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    await execute(powershell, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:WORKSPACE_SYNC_OPEN_URL",
    ], { env: { ...browserEnvironment(), WORKSPACE_SYNC_OPEN_URL: url }, timeout: 8000, windowsHide: true });
  }
}

class MacBrowserAdapter implements IRestoreAdapter {
  async open(url: string): Promise<void> {
    await execute('/usr/bin/open', [url], { env: browserEnvironment(), timeout: 8000 });
  }
}

export function defaultBrowserAdapter(platform = process.platform): IRestoreAdapter | undefined {
  if (platform === 'win32') return new WindowsBrowserAdapter();
  if (platform === 'darwin') return new MacBrowserAdapter();
  return undefined;
}
