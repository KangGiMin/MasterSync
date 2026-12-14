import { EventEmitter } from 'node:events';
import { existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { portablePathSchema } from 'shared';
import {
  queuedCommands, type AdapterOptions, type Component, type DevelopmentSnapshot, type IRestoreAdapter,
  type PathMappingNeededEvent, type RestoreResult,
} from './types.js';

type Launcher = (directory: string) => Promise<unknown>;

export abstract class DevelopmentRestoreAdapter extends EventEmitter<{
  'path-mapping-needed': [PathMappingNeededEvent];
}> implements IRestoreAdapter {
  protected readonly run;
  private tail = Promise.resolve();

  constructor(private readonly options: AdapterOptions) {
    super();
    this.run = queuedCommands(options);
  }

  protected abstract launchers(): Record<Component, Launcher>;

  restore(snapshot: DevelopmentSnapshot): Promise<RestoreResult> {
    const result = this.tail.then(() => this.restoreSnapshot(snapshot));
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  private async restoreSnapshot(snapshot: DevelopmentSnapshot): Promise<RestoreResult> {
    const launch = this.launchers();
    const items: Array<{ component: Component; portable: string }> = [
      ...snapshot.terminals.map(({ portableCwd }) => ({ component: 'terminal' as const, portable: portableCwd })),
      ...snapshot.editors.filter(({ ide }) => ide.toLowerCase() === 'vscode').flatMap(({ projects }) =>
        projects.map(({ portablePath }) => ({ component: 'vscode' as const, portable: portablePath }))),
    ];
    const result = { opened: 0, skipped: 0, failed: 0 };
    for (const { component, portable } of items) {
      const directory = this.resolveDirectory(component, portable);
      if (!directory) { result.skipped++; continue; }
      const [opened] = await Promise.allSettled([Promise.resolve().then(() => launch[component](directory))]);
      if (opened.status === 'fulfilled') result.opened++;
      else result.failed++;
    }
    return result;
  }

  private resolveDirectory(component: Component, value: string): string | undefined {
    const validated = portablePathSchema.safeParse(value);
    const notify = (reason: PathMappingNeededEvent['reason']) => {
      this.emit('path-mapping-needed', { message: '경로 매핑 필요', component, portablePath: validated.data, reason });
    };
    if (!validated.success) { notify('invalid-path'); return undefined; }

    let localPath: string;
    let root: string;
    try {
      localPath = this.options.paths.toLocalPath(validated.data);
      root = this.options.paths.toLocalPath(value.slice(0, value.indexOf('/') + 1));
    } catch { notify('unmapped-root'); return undefined; }

    if (!existsSync(localPath)) { notify('missing-directory'); return undefined; }
    let physicalPath: string;
    let physicalRoot: string;
    try {
      physicalPath = realpathSync.native(localPath);
      physicalRoot = realpathSync.native(root);
      if (!statSync(physicalPath).isDirectory()) throw new Error('Expected a directory');
    } catch { notify('missing-directory'); return undefined; }

    const relative = path.relative(physicalRoot, physicalPath);
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
      notify('outside-root');
      return undefined;
    }
    return physicalPath;
  }
}
