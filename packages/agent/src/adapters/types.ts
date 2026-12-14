import type { WorkspaceSnapshot } from 'shared';
import type { PathNormalizer } from 'shared/path-normalizer';
import { runCommand, TaskQueue, type CommandRunner } from './TaskQueue.js';

export type DevelopmentSnapshot = Pick<WorkspaceSnapshot, 'terminals' | 'editors'>;
export type Component = 'terminal' | 'vscode';

export interface CaptureIssue {
  component: Component;
  reason: 'unavailable' | 'unmapped' | 'cwd-unavailable';
}

export interface CaptureResult {
  snapshot: DevelopmentSnapshot;
  issues: CaptureIssue[];
}

export interface PathMappingNeededEvent {
  message: '경로 매핑 필요';
  component: Component;
  portablePath?: string;
  reason: 'invalid-path' | 'unmapped-root' | 'missing-directory' | 'outside-root';
}

export interface RestoreResult {
  opened: number;
  skipped: number;
  failed: number;
}

export interface ICaptureAdapter {
  capture(): Promise<CaptureResult>;
}

export interface IRestoreAdapter {
  restore(snapshot: DevelopmentSnapshot): Promise<RestoreResult>;
  on(event: 'path-mapping-needed', listener: (detail: PathMappingNeededEvent) => void): this;
}

export interface AdapterOptions {
  paths: PathNormalizer;
  queue?: TaskQueue;
  run?: CommandRunner;
}

export function queuedCommands(options: AdapterOptions): CommandRunner {
  const queue = options.queue ?? new TaskQueue();
  const run = options.run ?? runCommand;
  return (request) => queue.run(() => run(request));
}
