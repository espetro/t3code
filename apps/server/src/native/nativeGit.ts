// @effect-diagnostics nodeBuiltinImport:off -- Native git probes bind node:child_process directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const GIT_TIMEOUT_MS = 8_000;
const DIFF_CAP = 512 * 1024;

export interface NativeVcsFile {
  readonly path: string;
  readonly insertions: number;
  readonly deletions: number;
}

export interface NativeVcsLocal {
  readonly isRepo: boolean;
  readonly hasPrimaryRemote: boolean;
  readonly isDefaultRef: boolean;
  readonly refName: string | null;
  readonly hasWorkingTreeChanges: boolean;
  readonly workingTree: {
    readonly rootPath?: string;
    readonly files: ReadonlyArray<NativeVcsFile>;
    readonly insertions: number;
    readonly deletions: number;
  };
}

export interface NativeVcsRemote {
  readonly hasUpstream: boolean;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly aheadOfDefaultCount: number;
  readonly pr: null;
}

export interface NativeVcsSnapshot {
  readonly _tag: "snapshot";
  readonly local: NativeVcsLocal;
  readonly remote: NativeVcsRemote | null;
}

const emptyLocal = (rootPath?: string): NativeVcsLocal => ({
  isRepo: false,
  hasPrimaryRemote: false,
  isDefaultRef: false,
  refName: null,
  hasWorkingTreeChanges: false,
  workingTree: {
    ...(rootPath === undefined ? {} : { rootPath }),
    files: [],
    insertions: 0,
    deletions: 0,
  },
});

export const gitExec = (
  cwd: string,
  args: ReadonlyArray<string>,
): { readonly stdout: string; readonly stderr: string; readonly code: number } => {
  const result = NodeChildProcess.spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return {
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    code: result.status ?? 1,
  };
};

export const parsePorcelain = (stdout: string): ReadonlyArray<string> => {
  const files: Array<string> = [];
  for (const raw of stdout.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.length < 4) continue;
    const path = line.slice(3).split(" -> ").pop() ?? "";
    if (path.length > 0) files.push(path);
  }
  return files;
};

export const parseNumstat = (
  stdout: string,
): { readonly files: Array<NativeVcsFile>; readonly insertions: number; readonly deletions: number } => {
  const files: Array<NativeVcsFile> = [];
  let insertions = 0;
  let deletions = 0;
  for (const raw of stdout.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.length === 0) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const added = parts[0] === "-" ? 0 : Number(parts[0]);
    const removed = parts[1] === "-" ? 0 : Number(parts[1]);
    const path = parts[2] ?? "";
    if (path.length === 0 || !Number.isFinite(added) || !Number.isFinite(removed)) continue;
    files.push({ path, insertions: added, deletions: removed });
    insertions += added;
    deletions += removed;
  }
  return { files, insertions, deletions };
};

const firstLine = (text: string): string => {
  const line = text.split("\n")[0] ?? "";
  return line.replace(/\r$/, "").trim();
};

export const readVcsSnapshot = (cwd: string): NativeVcsSnapshot => {
  const root = NodePath.resolve(cwd);
  if (!NodeFS.existsSync(root)) {
    return { _tag: "snapshot", local: emptyLocal(), remote: null };
  }
  const inside = gitExec(root, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || firstLine(inside.stdout) !== "true") {
    return { _tag: "snapshot", local: emptyLocal(root), remote: null };
  }
  const worktreeRoot = firstLine(gitExec(root, ["rev-parse", "--show-toplevel"]).stdout) || root;
  const refNameRaw = firstLine(gitExec(root, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout);
  const refName = refNameRaw.length === 0 || refNameRaw === "HEAD" ? null : refNameRaw;
  const defaultRef = firstLine(
    gitExec(root, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]).stdout,
  ).replace(/^refs\/remotes\/origin\//, "");
  const isDefaultRef =
    refName !== null &&
    (defaultRef.length === 0 ? refName === "main" || refName === "master" : refName === defaultRef);
  const remotes = gitExec(root, ["remote"]);
  const hasPrimaryRemote = remotes.stdout.split("\n").some((name) => name.trim() === "origin");
  const numstat = parseNumstat(gitExec(root, ["diff", "--numstat"]).stdout);
  const untracked = parsePorcelain(gitExec(root, ["status", "--porcelain", "-uall"]).stdout);
  const files = [...numstat.files];
  for (const path of untracked) {
    if (!files.some((file) => file.path === path)) files.push({ path, insertions: 0, deletions: 0 });
  }
  const local: NativeVcsLocal = {
    isRepo: true,
    hasPrimaryRemote,
    isDefaultRef,
    refName,
    hasWorkingTreeChanges: files.length > 0,
    workingTree: {
      rootPath: worktreeRoot,
      files,
      insertions: numstat.insertions,
      deletions: numstat.deletions,
    },
  };
  const upstream = gitExec(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  if (upstream.code !== 0) {
    return { _tag: "snapshot", local, remote: null };
  }
  const counts = gitExec(root, ["rev-list", "--left-right", "--count", "@{u}...HEAD"]);
  const [behindText, aheadText] = firstLine(counts.stdout).split(/\s+/);
  const behindCount = Number(behindText ?? "0");
  const aheadCount = Number(aheadText ?? "0");
  const remote: NativeVcsRemote = {
    hasUpstream: true,
    aheadCount: Number.isFinite(aheadCount) ? aheadCount : 0,
    behindCount: Number.isFinite(behindCount) ? behindCount : 0,
    aheadOfDefaultCount: 0,
    pr: null,
  };
  return { _tag: "snapshot", local, remote };
};

export const gitDiff = (cwd: string, ignoreWhitespace = false): string => {
  const args = ["diff", "--no-color", ...(ignoreWhitespace ? ["-w"] : [])];
  const result = gitExec(cwd, args);
  if (result.code !== 0 && result.stdout.length === 0) return "";
  if (result.stdout.length > DIFF_CAP) return `${result.stdout.slice(0, DIFF_CAP)}\n\n[truncated]`;
  return result.stdout;
};

export const noRepoSnapshot = (): NativeVcsSnapshot => ({
  _tag: "snapshot",
  local: emptyLocal(),
  remote: null,
});
