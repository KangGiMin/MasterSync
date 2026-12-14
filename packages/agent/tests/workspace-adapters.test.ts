import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  MacCaptureAdapter, MacRestoreAdapter, TaskQueue, WindowsCaptureAdapter, WindowsRestoreAdapter,
  type DevelopmentSnapshot, type PathMappingNeededEvent,
} from 'agent/adapters';
import type { PortablePath } from 'shared';
import { PathNormalizer } from 'shared/path-normalizer';
import { captureVscode } from '../dist/adapters/capture-support.js';
import type { CommandRunner } from '../dist/adapters/TaskQueue.js';

async function fixture(test: TestContext) {
  const root = path.resolve(tmpdir());
  const directory = await mkdtemp(path.join(root, 'workspace-adapters-'));
  test.after(async () => {
    assert.equal(path.dirname(directory), root);
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

const terminal = (portableCwd: PortablePath) => ({
  app: 'terminal', portableCwd, lastCommand: 'must not run', gitBranch: null,
});

it('paces queued processes by 300 ms and continues after a rejected process', async () => {
  const queue = new TaskQueue();
  const starts: number[] = [];
  const results = await Promise.allSettled([
    queue.run(async () => { starts.push(performance.now()); throw new Error('process failed'); }),
    queue.run(async () => { starts.push(performance.now()); return 'next'; }),
  ]);
  assert.equal(results[0].status, 'rejected');
  assert.deepEqual(results[1], { status: 'fulfilled', value: 'next' });
  assert.ok(starts[1] - starts[0] >= 299, `Process gap was ${starts[1] - starts[0]} ms`);
});

it('classifies Windows shells through intermediary processes and reads VS Code folders separately', async (test) => {
  const directory = await fixture(test);
  const storage = path.join(directory, 'storage.json');
  await writeFile(storage, JSON.stringify({ windowsState: {
    openedWindows: [{ folder: 'file:///D:/Projects/Open%20Project' }, { folder: 'vscode-remote://host/project' }],
    lastActiveWindow: { folder: 'file:///D:/Projects/Open%20Project' },
  } }));
  const base = { created: '1000', observed: true, interactive: false, cwd: null };
  const adapter = new WindowsCaptureAdapter({
    paths: new PathNormalizer({ work: 'D:\\Projects' }, 'win32'), vscodeStorage: storage,
    run: async ({ args }) => {
      const script = Buffer.from(args.at(-1)!, 'base64').toString('utf16le');
      assert.match(script, /Get-CimInstance Win32_Process/u);
      assert.match(script, /GetOwnerSid/u);
      return JSON.stringify([
        { ...base, image: 'WindowsTerminal.exe', pid: 10, parentPid: 1, cwd: 'D:\\Projects' },
        { ...base, image: 'OpenConsole.exe', observed: false, pid: 11, parentPid: 10 },
        { ...base, image: 'pwsh.exe', interactive: true, pid: 12, parentPid: 11, cwd: 'D:\\Projects\\app' },
        { ...base, image: 'cmd.exe', interactive: true, pid: 13, parentPid: 11 },
        { ...base, image: 'Code.exe', pid: 14, parentPid: 1, cwd: 'D:\\Projects\\Open Project' },
      ]);
    },
  });
  const result = await adapter.capture();
  assert.deepEqual(result.snapshot.terminals, [
    { app: 'Windows Terminal', portableCwd: '$ROOT_WORK/app', lastCommand: null, gitBranch: null },
  ]);
  assert.deepEqual(result.snapshot.editors, [{ ide: 'vscode', projects: [{ portablePath: '$ROOT_WORK/Open Project' }] }]);
  assert.equal(result.processes.find(({ pid }) => pid === 12)?.host, 'Windows Terminal');
  assert.equal(result.processes.find(({ pid }) => pid === 14)?.portableCwd, '$ROOT_WORK/Open Project');
  assert.deepEqual(result.issues, [{ component: 'terminal', reason: 'cwd-unavailable' }]);
});

it('expands local multi-root VS Code workspace files with JSONC and deduplicates folders', async (test) => {
  const root = await fixture(test);
  const config = path.join(root, 'demo.code-workspace');
  const storage = path.join(root, 'storage.json');
  await writeFile(config, '{ // workspace folders\n "folders": [{"path":"one"}, {"path":"two"},], }');
  await writeFile(storage, JSON.stringify({ windowsState: {
    openedWindows: [{ workspaceIdentifier: { configURIPath: pathToFileURL(config).href } }],
    lastActiveWindow: { folder: pathToFileURL(path.join(root, 'two')).href },
  } }));
  const result = await captureVscode(storage, new PathNormalizer({ work: root }), process.platform === 'win32' ? path.win32 : path.posix);
  assert.deepEqual(result, {
    editors: [{ ide: 'vscode', projects: [{ portablePath: '$ROOT_WORK/one' }, { portablePath: '$ROOT_WORK/two' }] }], issues: [],
  });
});

it('checks existence and real roots before invoking Windows Terminal and VS Code', async (test) => {
  const root = await fixture(test);
  const project = path.join(root, 'mapped');
  await mkdir(project);
  const outside = path.join(root, 'outside');
  await mkdir(outside);
  await mkdir(path.join(project, 'with;delimiter'));
  await mkdir(path.join(project, 'app'));
  await mkdir(path.join(project, '%USERPROFILE%'));
  await symlink(outside, path.join(project, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  const calls: Parameters<CommandRunner>[0][] = [];
  const events: PathMappingNeededEvent[] = [];
  const adapter = new WindowsRestoreAdapter({
    paths: new PathNormalizer({ work: project }), wtPath: 'test-wt.exe', codePath: 'test-code.exe',
    run: async (request) => { calls.push(request); if (calls.length === 1) throw new Error('launch failed'); return ''; },
  });
  adapter.on('path-mapping-needed', (event) => { events.push(event); });
  const snapshot: DevelopmentSnapshot = {
    terminals: [terminal('$ROOT_WORK/missing'), terminal('$ROOT_WORK/escape'), terminal('$ROOT_OTHER/app'),
      terminal('$ROOT_WORK/with;delimiter'), terminal('$ROOT_WORK/app'), terminal('$ROOT_WORK/%USERPROFILE%')],
    editors: [{ ide: 'vscode', projects: [{ portablePath: '$ROOT_WORK/app' }] }],
  };
  assert.deepEqual(await adapter.restore(snapshot), { opened: 3, skipped: 3, failed: 1 });
  assert.deepEqual(events.map(({ message, reason }) => [message, reason]), [
    ['경로 매핑 필요', 'missing-directory'], ['경로 매핑 필요', 'outside-root'], ['경로 매핑 필요', 'unmapped-root'],
  ]);
  assert.deepEqual(calls[0].args, ['-w', '0', 'new-tab', '-d', (await realpath(path.join(project, 'with;delimiter'))).replaceAll(';', '\\;')]);
  assert.deepEqual(calls[1].args, ['-w', '0', 'new-tab', '-d', await realpath(path.join(project, 'app'))]);
  assert.deepEqual(calls[2].args, ['-w', '0', 'new-tab', '-d', '.']);
  assert.equal(calls[2].cwd, await realpath(path.join(project, '%USERPROFILE%')));
  assert.deepEqual(calls[3].args, [await realpath(path.join(project, 'app'))]);
});

it('resolves macOS terminal TTYs to their current-user shells and reads each CWD', async (test) => {
  const root = await fixture(test);
  const calls: Parameters<CommandRunner>[0][] = [];
  const adapter = new MacCaptureAdapter({
    paths: new PathNormalizer({ work: '/Users/workspace-sync-test/dev' }, 'darwin'), vscodeStorage: path.join(root, 'missing.json'), uid: 501,
    run: async (request) => {
      calls.push(request);
      const { file, args } = request;
      if (file === '/bin/ps') return '10 1 501 ttys001 /bin/zsh\n20 10 501 ttys001 -bash\n30 1 501 ttys002 /bin/zsh\n40 30 502 ttys002 /bin/bash\n';
      if (file === '/usr/sbin/lsof') return args[2] === '20'
        ? 'p20\nfcwd\nn/Users/workspace-sync-test/dev/client\n' : 'p30\nn/Users/workspace-sync-test/dev/server\n';
      if (args[1].includes('NSRunningApplication')) return 'com.googlecode.iterm2\ncom.apple.Terminal\n';
      return args[1].includes('com.googlecode.iterm2') ? '/dev/ttys001\n' : '/dev/ttys002\n';
    },
  });
  const result = await adapter.capture();
  assert.deepEqual(result.snapshot.terminals.map(({ app, portableCwd }) => [app, portableCwd]), [
    ['iTerm2', '$ROOT_WORK/client'], ['Terminal.app', '$ROOT_WORK/server'],
  ]);
  assert.deepEqual(calls.filter(({ file }) => file === '/usr/sbin/lsof').map(({ args }) => args), [
    ['-a', '-p', '20', '-d', 'cwd', '-Fn'], ['-a', '-p', '30', '-d', 'cwd', '-Fn'],
  ]);
});

it('passes macOS directories as AppleScript arguments and selects Terminal.app if iTerm2 is absent', async (test) => {
  const root = await fixture(test);
  const directory = path.join(root, "person's project");
  await mkdir(directory);
  for (const app of ['iterm2', 'terminal']) {
    const requests: Parameters<CommandRunner>[0][] = [];
    const adapter = new MacRestoreAdapter({
      paths: new PathNormalizer({ work: directory }),
      run: async (request) => { requests.push(request); return requests.length === 1 ? `${app}\n` : ''; },
    });
    const snapshot = { terminals: [terminal('$ROOT_WORK/')], editors: [] };
    assert.deepEqual(await adapter.restore(snapshot), { opened: 1, skipped: 0, failed: 0 });
    const script = requests[1].args[1];
    assert.match(script, /quoted form of \(item 1 of argv\)/u);
    assert.doesNotMatch(script, /person's project|must not run/u);
    assert.match(script, app === 'terminal' ? /application id "com.apple.Terminal"/u : /application id "com.googlecode.iterm2"/u);
    assert.equal(requests[1].args[2], await realpath(directory));
  }
});
