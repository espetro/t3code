// @effect-diagnostics nodeBuiltinImport:off -- Native workflow-script reads bind node builtins directly.
import * as NodeFS from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

const BYTE_CAP = 256 * 1024;

export type WorkflowScriptFailure =
  | "invalid-path"
  | "root-unavailable"
  | "not-found"
  | "outside-root"
  | "wrong-extension"
  | "not-regular-file"
  | "read-failed";

export type WorkflowScriptResult =
  | { readonly scriptPath: string; readonly contents: string; readonly truncated: boolean }
  | { readonly error: WorkflowScriptFailure; readonly scriptPath: string };

const workflowFilesRoot = (home: string, configDir?: string): string =>
  NodePath.join(configDir?.trim() || NodePath.join(home, ".claude"), "projects");

export const readNativeWorkflowScript = (input: {
  readonly scriptPath: string;
  readonly home?: string;
  readonly configDir?: string;
}): WorkflowScriptResult => {
  if (!NodePath.isAbsolute(input.scriptPath) || NodePath.extname(input.scriptPath) !== ".js") {
    return { error: "invalid-path", scriptPath: input.scriptPath };
  }
  const home = input.home ?? NodeOs.homedir();
  let root: string;
  try {
    root = NodeFS.realpathSync(workflowFilesRoot(home, input.configDir));
  } catch {
    return { error: "root-unavailable", scriptPath: input.scriptPath };
  }
  let resolved: string;
  try {
    resolved = NodeFS.realpathSync(input.scriptPath);
  } catch {
    return { error: "not-found", scriptPath: input.scriptPath };
  }
  if (resolved !== root && !resolved.startsWith(`${root}${NodePath.sep}`)) {
    return { error: "outside-root", scriptPath: resolved };
  }
  if (NodePath.extname(resolved) !== ".js") {
    return { error: "wrong-extension", scriptPath: resolved };
  }
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.statSync(resolved);
  } catch {
    return { error: "not-found", scriptPath: input.scriptPath };
  }
  if (!stat.isFile()) return { error: "not-regular-file", scriptPath: resolved };
  try {
    const buffer = NodeFS.readFileSync(resolved);
    const truncated = buffer.length > BYTE_CAP;
    const contents = buffer.subarray(0, BYTE_CAP).toString("utf8");
    return { scriptPath: resolved, contents, truncated };
  } catch {
    return { error: "read-failed", scriptPath: resolved };
  }
};
