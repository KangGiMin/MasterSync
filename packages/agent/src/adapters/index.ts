import { PathNormalizer } from "shared/path-normalizer";
import { MacCaptureAdapter } from "./MacCaptureAdapter.js";
import { MacRestoreAdapter } from "./MacRestoreAdapter.js";
import { TaskQueue } from "./TaskQueue.js";
import type { ICaptureAdapter, IRestoreAdapter } from "./types.js";
import { WindowsCaptureAdapter } from "./WindowsCaptureAdapter.js";
import { WindowsRestoreAdapter } from "./WindowsRestoreAdapter.js";

export {
  MacCaptureAdapter,
  MacRestoreAdapter,
  TaskQueue,
  WindowsCaptureAdapter,
  WindowsRestoreAdapter,
};
export type {
  CaptureResult,
  DevelopmentSnapshot,
  ICaptureAdapter,
  IRestoreAdapter,
  PathMappingNeededEvent,
  RestoreResult,
} from "./types.js";

export function createWorkspaceAdapters(
  roots: Readonly<Record<string, string>>,
  platform = process.platform,
): {
  capture: ICaptureAdapter;
  restore: IRestoreAdapter;
} {
  const options = {
    paths: new PathNormalizer(roots, platform),
    queue: new TaskQueue(),
  };
  if (platform === "win32")
    return {
      capture: new WindowsCaptureAdapter(options),
      restore: new WindowsRestoreAdapter(options),
    };
  if (platform === "darwin")
    return {
      capture: new MacCaptureAdapter(options),
      restore: new MacRestoreAdapter(options),
    };
  throw new Error("Workspace adapters support Windows and macOS");
}
