import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  lstat,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  gitObjectIdSchema,
  gitSnapshotMetadataSchema,
  portableGitRepoUrl,
  type GitSnapshotMetadata,
} from "shared";
import { z } from "zod";
import { runCommand, type CommandRunner } from "../adapters/TaskQueue.js";

export type { GitSnapshotMetadata } from "shared";

type ConflictReason =
  | "dirty-worktree"
  | "operation-in-progress"
  | "origin-mismatch"
  | "branch-diverged"
  | "checkout-blocked"
  | "snapshot-unavailable"
  | "remote-unavailable";
type Conflict = { reason: ConflictReason; message: string };
type SyncWarning = {
  reason: "wip-push-failed" | "unsupported-changes" | "worktree-changed";
  message: string;
};
type RestoreResult =
  | { status: "restored"; branchName: string | null; commitHash: string }
  | { status: "blocked"; reason: ConflictReason }
  | { status: "not-repository" };

interface GitSyncOptions {
  deviceName?: string;
  autoPushWip?: boolean;
  run?: CommandRunner;
}

type Remote = { key: string; url: string | null };

export const gitWipPublicationSchema = z.strictObject({
  branchName: z.string().regex(/^wip\/sync-[a-zA-Z0-9_-]+-\d+$/u).max(160),
  commitHash: gitObjectIdSchema,
  repositoryFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
});

export type GitWipPublication = z.infer<typeof gitWipPublicationSchema>;

interface StagedGitSnapshot {
  metadata: GitSnapshotMetadata;
  publication?: GitWipPublication;
}

function repositoryFingerprint(worktree: string, origin: Remote): string {
  return createHash("sha256").update(JSON.stringify([worktree, origin.url ?? origin.key])).digest("hex");
}

const gitEnvKeys = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG",
]);
const statusArgs = [
  "status",
  "--porcelain=v2",
  "-z",
  "--untracked-files=all",
  "--ignore-submodules=none",
  "--no-renames",
];
const operationMarkers = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-apply",
  "rebase-merge",
  "sequencer",
];
const conflictMessages: Record<ConflictReason, string> = {
  "dirty-worktree":
    "대상 저장소에 로컬 변경사항이 있어 Git 복원을 중단했습니다.",
  "operation-in-progress":
    "대상 저장소에서 진행 중인 Git 작업이 있어 복원을 중단했습니다.",
  "origin-mismatch":
    "대상 저장소의 origin이 스냅샷의 저장소와 일치하지 않습니다.",
  "branch-diverged": "대상 로컬 브랜치가 스냅샷과 다른 커밋을 가리킵니다.",
  "checkout-blocked":
    "Git이 대상 파일이나 브랜치를 보호하기 위해 체크아웃을 거부했습니다.",
  "snapshot-unavailable":
    "스냅샷의 Git 커밋 또는 WIP 브랜치를 확인할 수 없습니다.",
  "remote-unavailable": "origin에서 스냅샷을 가져올 수 없습니다.",
};

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

function line(output: string): string {
  return output.replace(/\r?\n$/u, "");
}

function hasUnsupportedChanges(status: string): boolean {
  // Rename detection is disabled. The last two submodule flags report tracked and untracked changes.
  return status
    .split("\0")
    .some(
      (entry) =>
        entry.startsWith("u ") ||
        /^1 \S+ S.(?:M.|.U) /u.test(entry) ||
        (entry.startsWith("? ") && entry.endsWith("/")),
    );
}

async function optional<T>(
  operation: Promise<T>,
  missingCode: string | number,
): Promise<T | null> {
  try {
    return await operation;
  } catch (error) {
    if (errorCode(error) === missingCode) return null;
    throw error;
  }
}

function identifyRemote(value: string, root: string): Remote | null {
  const url = portableGitRepoUrl(value);
  if (url) {
    const { host, pathname } = new URL(url);
    return {
      url,
      key: `network:${host.toLowerCase()}${pathname.replace(/\/+$/u, "").replace(/\.git$/u, "")}`,
    };
  }
  try {
    if (/^file:\/\//iu.test(value)) value = fileURLToPath(value);
    else if (
      value.includes("::") ||
      (!path.isAbsolute(value) && /[:\r\n]/u.test(value))
    )
      return null;
    if (
      value === "" ||
      value.startsWith("-") ||
      /[\u0000-\u001f\u007f]/u.test(value)
    )
      return null;
    const local = path.resolve(root, value);
    return {
      url: null,
      key: `local:${process.platform === "win32" ? local.toLowerCase() : local}`,
    };
  } catch {
    return null;
  }
}

/** Operates only on existing worktrees. Publishing WIP requires explicit opt-in. */
export class GitSyncManager extends EventEmitter<{
  "git-conflict": [Conflict];
  "git-sync-warning": [SyncWarning];
}> {
  private static lastTimestamp = 0;
  private readonly device: string;
  private readonly run: CommandRunner;
  private tail = Promise.resolve();

  constructor(private readonly options: GitSyncOptions = {}) {
    super();
    this.device =
      (options.deviceName ?? hostname())
        .replace(/[^a-zA-Z0-9_-]+/gu, "-")
        .slice(0, 64) || "device";
    this.run = options.run ?? runCommand;
  }

  findWorktree(localPath: string): Promise<string | null> {
    return this.worktree(localPath);
  }

  prepareGitSnapshot(localPath: string): Promise<GitSnapshotMetadata | null> {
    return this.serialize(async () => {
      const staged = await this.stage(localPath);
      if (!staged) return null;
      const { metadata, publication } = staged;
      if (!this.options.autoPushWip || !metadata.wipBranchName) return metadata;
      const wipPushed = publication !== undefined && await this.publishStaged(localPath, publication);
      if (!wipPushed) {
        this.emit("git-sync-warning", {
          reason: "wip-push-failed",
          message:
            "origin에 WIP를 푸시하지 못해 로컬 WIP 브랜치를 보관했습니다.",
        });
      }
      return { ...metadata, wipPushed };
    });
  }

  stageGitSnapshot(localPath: string): Promise<StagedGitSnapshot | null> {
    return this.serialize(() => this.stage(localPath));
  }

  publishGitSnapshot(localPath: string, publication: GitWipPublication): Promise<boolean> {
    return this.serialize(() => this.publishStaged(localPath, publication));
  }

  private async stage(localPath: string): Promise<StagedGitSnapshot | null> {
    const root = await this.worktree(localPath);
    if (!root) return null;
    const initial = await this.state(root);
    const origin = await this.origin(root);
    const metadata: GitSnapshotMetadata = {
      repoUrl: origin?.url ?? null,
      branchName: initial.branchName,
      commitHash: initial.commitHash,
      hasUncommittedChanges: initial.status !== "",
      wipBranchName: null,
    };
    if (!metadata.hasUncommittedChanges) return { metadata };
    if ((await this.inProgress(root)) || hasUnsupportedChanges(initial.status)) {
      this.emit("git-sync-warning", {
        reason: "unsupported-changes",
        message: "진행 중인 Git 작업 또는 하위 저장소의 변경을 먼저 정리해 주세요.",
      });
      return { metadata };
    }

    const wipCommitHash = await this.createWip(root, initial);
    if (!wipCommitHash) {
      this.emit("git-sync-warning", {
        reason: "worktree-changed",
        message: "캡처 중 Git 상태가 바뀌어 WIP 생성을 중단했습니다.",
      });
      return { metadata };
    }
    GitSyncManager.lastTimestamp = Math.max(Date.now(), GitSyncManager.lastTimestamp + 1);
    const wipBranchName = `wip/sync-${this.device}-${GitSyncManager.lastTimestamp}`;
    await this.git(root, ["update-ref", "--no-deref", `refs/heads/${wipBranchName}`, wipCommitHash, ""]);

    return {
      metadata: { ...metadata, wipBranchName, wipCommitHash, wipPushed: false },
      publication: origin ? {
        branchName: wipBranchName,
        commitHash: wipCommitHash,
        repositoryFingerprint: repositoryFingerprint(root, origin),
      } : undefined,
    };
  }

  private async publishStaged(localPath: string, publication: GitWipPublication): Promise<boolean> {
    const parsed = gitWipPublicationSchema.safeParse(publication);
    if (!parsed.success) return false;
    const { branchName, commitHash, repositoryFingerprint: expected } = parsed.data;
    const [result] = await Promise.allSettled([(async () => {
      const root = await this.worktree(localPath);
      if (!root) return false;
      const origin = await this.origin(root);
      return origin !== null && repositoryFingerprint(root, origin) === expected &&
        await this.publish(root, origin, `refs/heads/${branchName}`, commitHash);
    })()]);
    return result.status === "fulfilled" && result.value;
  }

  restoreGitState(
    localPath: string,
    gitMeta: GitSnapshotMetadata,
  ): Promise<RestoreResult> {
    return this.serialize(async () => {
      const root = await this.worktree(localPath);
      if (!root) return { status: "not-repository" };
      const blocked = await this.checkRestoreTarget(root);
      if (blocked) return this.conflict(blocked);
      const parsed = gitSnapshotMetadataSchema.safeParse(gitMeta);
      if (!parsed.success) return this.conflict("snapshot-unavailable");

      const metadata = parsed.data;
      const branch = metadata.wipBranchName ?? metadata.branchName;
      const expected = metadata.wipBranchName
        ? metadata.wipCommitHash
        : metadata.commitHash;
      if (
        !metadata.wipBranchName &&
        (metadata.hasUncommittedChanges || !metadata.commitHash)
      ) {
        return this.conflict("snapshot-unavailable");
      }
      const ref = branch === null ? null : `refs/heads/${branch}`;
      const origin = await this.origin(root);
      if (
        metadata.repoUrl &&
        origin?.key !== identifyRemote(metadata.repoUrl, root)?.key
      ) {
        return this.conflict("origin-mismatch");
      }

      const fetched = origin ? await this.fetch(root, ref ?? expected!) : null;
      const local = ref ? await this.resolveCommit(root, ref) : null;
      if (!fetched && origin && !(local && local === expected)) {
        return this.conflict("remote-unavailable");
      }
      if (
        metadata.wipBranchName &&
        fetched &&
        expected &&
        fetched !== expected
      ) {
        return this.conflict("branch-diverged");
      }
      const commit = expected ?? fetched ?? local;
      if (!commit || (await this.resolveCommit(root, commit)) !== commit)
        return this.conflict("snapshot-unavailable");
      if (metadata.wipBranchName && !expected && metadata.commitHash) {
        const [ancestor] = await Promise.allSettled([
          this.git(root, [
            "merge-base",
            "--is-ancestor",
            metadata.commitHash,
            commit,
          ]),
        ]);
        if (ancestor.status === "rejected")
          return this.conflict("branch-diverged");
      }
      if (local && local !== commit) return this.conflict("branch-diverged");

      const changed = await this.checkRestoreTarget(root);
      if (changed) return this.conflict(changed);
      const destination =
        branch === null
          ? ["--detach", commit]
          : local
            ? ["--", branch]
            : ["--no-track", "-c", branch, commit];
      const [checkout] = await Promise.allSettled([
        this.git(root, [
          "switch",
          "--no-guess",
          "--no-overwrite-ignore",
          "--no-recurse-submodules",
          ...destination,
        ]),
      ]);
      if (checkout.status === "rejected")
        return this.conflict("checkout-blocked");
      if ((await this.resolveCommit(root, "HEAD")) !== commit)
        return this.conflict("branch-diverged");
      return { status: "restored", branchName: branch, commitHash: commit };
    });
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async git(
    cwd: string,
    args: string[],
    env?: NodeJS.ProcessEnv,
    timeout = 30_000,
  ): Promise<string> {
    const cleanEnv: NodeJS.ProcessEnv = {};
    for (const name of Object.keys(process.env))
      if (gitEnvKeys.has(name.toUpperCase())) cleanEnv[name] = undefined;
    return this.run({
      file: "git",
      cwd,
      args: [
        "--no-replace-objects",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "protocol.ext.allow=never",
        ...args,
      ],
      timeout,
      env: {
        ...cleanEnv,
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        ...env,
      },
    });
  }

  private async worktree(localPath: string): Promise<string | null> {
    const resolved = await optional(realpath(localPath), "ENOENT");
    if (!resolved || !(await stat(resolved)).isDirectory()) return null;
    let root = resolved;
    for (;;) {
      const marker = await optional(lstat(path.join(root, ".git")), "ENOENT");
      if (
        marker?.isDirectory() ||
        marker?.isFile() ||
        marker?.isSymbolicLink()
      ) {
        const top = await optional(
          this.git(root, ["rev-parse", "--show-toplevel"]),
          128,
        );
        return top && path.relative(root, await realpath(line(top))) === ""
          ? root
          : null;
      }
      const parent = path.dirname(root);
      if (parent === root) return null;
      root = parent;
    }
  }

  private async resolveCommit(
    root: string,
    revision: string,
  ): Promise<string | null> {
    const result = await optional(
      this.git(root, [
        "rev-parse",
        "--verify",
        "--quiet",
        `${revision}^{commit}`,
      ]),
      1,
    );
    return result === null ? null : gitObjectIdSchema.parse(line(result));
  }

  private async state(root: string) {
    const symbolic = await optional(
      this.git(root, ["symbolic-ref", "--quiet", "HEAD"]),
      1,
    );
    const ref = symbolic === null ? null : line(symbolic);
    return {
      branchName: ref?.startsWith("refs/heads/")
        ? ref.slice("refs/heads/".length)
        : null,
      commitHash: await this.resolveCommit(root, "HEAD"),
      status: await this.git(root, statusArgs),
    };
  }

  private async origin(root: string): Promise<Remote | null> {
    // remote exits with status 2 when the named remote is absent.
    const url = await optional(
      this.git(root, ["remote", "get-url", "origin"]),
      2,
    );
    return url === null ? null : identifyRemote(line(url), root);
  }

  private async inProgress(root: string): Promise<boolean> {
    const directory = line(
      await this.git(root, ["rev-parse", "--absolute-git-dir"]),
    );
    for (const marker of operationMarkers) {
      if (await optional(lstat(path.join(directory, marker)), "ENOENT"))
        return true;
    }
    return false;
  }

  private async checkRestoreTarget(
    root: string,
  ): Promise<ConflictReason | null> {
    if (await this.git(root, statusArgs)) return "dirty-worktree";
    return (await this.inProgress(root)) ? "operation-in-progress" : null;
  }

  private async createWip(
    root: string,
    initial: Awaited<ReturnType<GitSyncManager["state"]>>,
  ): Promise<string | null> {
    const indexPath = line(
      await this.git(root, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "index",
      ]),
    );
    const originalIndex = await optional(readFile(indexPath), "ENOENT");
    const temporary = await mkdtemp(
      path.join(tmpdir(), "workspace-git-index-"),
    );
    const env = { GIT_INDEX_FILE: path.join(temporary, "index") };
    try {
      if (originalIndex)
        await writeFile(env.GIT_INDEX_FILE, originalIndex, { flag: "wx" });
      else await this.git(root, ["read-tree", "--empty"], env);
      const stagedTree = gitObjectIdSchema.parse(
        line(await this.git(root, ["write-tree"], env)),
      );
      await this.git(root, ["add", "-A", "--", "."], env);
      const workingTree = gitObjectIdSchema.parse(
        line(await this.git(root, ["write-tree"], env)),
      );
      const latest = await this.state(root);
      const latestIndex = await optional(readFile(indexPath), "ENOENT");
      const indexChanged =
        originalIndex === null
          ? latestIndex !== null
          : !latestIndex?.equals(originalIndex);
      if (
        indexChanged ||
        initial.branchName !== latest.branchName ||
        initial.commitHash !== latest.commitHash ||
        initial.status !== latest.status ||
        (await this.inProgress(root))
      )
        return null;

      const headTree = initial.commitHash
        ? line(
            await this.git(root, [
              "rev-parse",
              "--verify",
              `${initial.commitHash}^{tree}`,
            ]),
          )
        : null;
      let parent = initial.commitHash;
      if (stagedTree !== headTree && stagedTree !== workingTree) {
        parent = await this.commitTree(
          root,
          stagedTree,
          parent,
          "Workspace Sync staged changes",
        );
      }
      return await this.commitTree(
        root,
        workingTree,
        parent,
        "Workspace Sync working tree",
      );
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  private async commitTree(
    root: string,
    tree: string,
    parent: string | null,
    message: string,
  ): Promise<string> {
    const env = {
      GIT_AUTHOR_NAME: "Workspace Sync",
      GIT_AUTHOR_EMAIL: "workspace-sync@localhost",
      GIT_COMMITTER_NAME: "Workspace Sync",
      GIT_COMMITTER_EMAIL: "workspace-sync@localhost",
    };
    const committed = await this.git(
      root,
      [
        "commit-tree",
        "--no-gpg-sign",
        tree,
        ...(parent ? ["-p", parent] : []),
        "-m",
        message,
      ],
      env,
    );
    return gitObjectIdSchema.parse(line(committed));
  }

  private async publish(
    root: string,
    origin: Remote,
    ref: string,
    commit: string,
  ): Promise<boolean> {
    const urls = line(await this.git(root, ["remote", "get-url", "--push", "--all", "origin"])).split(/\r?\n/u);
    if (urls.length !== 1 || identifyRemote(urls[0], root)?.key !== origin.key) return false;

    // An earlier push may have reached origin before its acknowledgment was lost.
    const existing = await optional(this.git(root, ["ls-remote", "--exit-code", "--refs", "origin", ref], undefined, 120_000), 2);
    const expected = `${commit}\t${ref}`;
    if (existing !== null) return line(existing) === expected;

    await this.git(root, [
      "-c", "remote.origin.mirror=false", "push", "--no-follow-tags", "--recurse-submodules=no",
      `--force-with-lease=${ref}:`, "origin", `${commit}:${ref}`,
    ], undefined, 120_000);
    const confirmed = await this.git(root, ["ls-remote", "--exit-code", "--refs", "origin", ref], undefined, 120_000);
    return line(confirmed) === expected;
  }

  private async fetch(root: string, revision: string): Promise<string | null> {
    const temporaryRef = `refs/workspace-sync/fetch/${randomUUID()}`;
    const [result] = await Promise.allSettled([
      (async () => {
        try {
          await this.git(
            root,
            [
              "fetch",
              "--no-tags",
              "--no-recurse-submodules",
              "--no-write-fetch-head",
              "--no-prune",
              "--refmap=",
              "origin",
              `${revision}:${temporaryRef}`,
            ],
            undefined,
            120_000,
          );
          return await this.resolveCommit(root, temporaryRef);
        } finally {
          await this.git(root, ["update-ref", "-d", temporaryRef]);
        }
      })(),
    ]);
    return result.status === "fulfilled" ? result.value : null;
  }

  private conflict(reason: ConflictReason): RestoreResult {
    this.emit("git-conflict", { reason, message: conflictMessages[reason] });
    return { status: "blocked", reason };
  }
}
