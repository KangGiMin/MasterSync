import { execFile, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export class TaskQueue {
  private tail = Promise.resolve();
  private nextStart = 0;

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(async () => {
      while (this.nextStart > performance.now()) {
        await delay(Math.ceil(this.nextStart - performance.now()));
      }
      this.nextStart = performance.now() + 300;
      return task();
    });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}

export type CommandRunner = (request: {
  file: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  timeout?: number;
  detached?: boolean;
}) => Promise<string>;

export const runCommand: CommandRunner = async ({ file, args, cwd, env, timeout = 12_000, detached }) => {
  const childEnv = { ...process.env, ...env };
  delete childEnv.BROWSER_BRIDGE_TOKEN;
  delete childEnv.BROWSER_BRIDGE_ROOTS;
  delete childEnv.JWT_SECRET;
  delete childEnv.DATABASE_URL;

  if (detached) {
    return new Promise((resolve, reject) => {
      const child = spawn(file, args, { cwd, env: childEnv, detached: true, stdio: 'ignore', windowsHide: true });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(''); });
    });
  }
  const { stdout } = await execute(file, args, {
    cwd, env: childEnv, timeout, encoding: 'utf8', maxBuffer: 1024 * 1024, windowsHide: true,
  });
  return stdout;
};
