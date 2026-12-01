import * as NodeFS from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

export interface FallbackInvocation {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

const isJsBundle = (file: string): boolean =>
  file.endsWith(".mjs") || file.endsWith(".cjs") || file.endsWith(".js");

const existingFile = (file: string): string | undefined =>
  NodeFS.existsSync(file) && NodeFS.statSync(file).isFile() ? file : undefined;

const runtimeBinary = (baseDir: string, version: string): string | undefined =>
  existingFile(NodePath.join(baseDir, "runtime", "versions", version, "t3"));

const versionParts = (name: string): ReadonlyArray<number> =>
  name.split(/[^\d]+/).filter((part) => part.length > 0).map((part) => Number(part));

const compareVersions = (left: string, right: string): number => {
  const a = versionParts(left);
  const b = versionParts(right);
  const n = Math.max(a.length, b.length);
  for (let index = 0; index < n; index++) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
};

const newestRuntimeBinary = (baseDir: string): string | undefined => {
  const root = NodePath.join(baseDir, "runtime", "versions");
  if (!NodeFS.existsSync(root)) return undefined;
  const versions = NodeFS.readdirSync(root).sort(compareVersions).reverse();
  for (const version of versions) {
    const file = runtimeBinary(baseDir, version);
    if (file !== undefined) return file;
  }
  return undefined;
};

export const resolveFallbackInvocation = (input: {
  readonly execPath: string;
  readonly baseDir: string;
  readonly env?: NodeJS.ProcessEnv;
}): FallbackInvocation | undefined => {
  const env = input.env ?? {};
  const configured = env.T3_NATIVE_FALLBACK_BIN;
  const node = env.T3_NATIVE_FALLBACK_NODE;
  const commandFor = (file: string): FallbackInvocation =>
    isJsBundle(file)
      ? { command: node !== undefined && node.length > 0 ? node : "node", args: [file] }
      : { command: file, args: [] };

  if (configured !== undefined && configured.length > 0) {
    const file = existingFile(configured);
    if (file !== undefined) return commandFor(file);
  }
  const beside = existingFile(NodePath.join(NodePath.dirname(input.execPath), "bin.mjs"));
  if (beside !== undefined) return commandFor(beside);
  const homes: Array<string> = [input.baseDir];
  const official = env.T3_OFFICIAL_HOME;
  if (official !== undefined && official.length > 0) homes.push(official);
  const userHome = env.HOME !== undefined && env.HOME.length > 0 ? env.HOME : NodeOs.homedir();
  const defaultOfficial = NodePath.join(userHome, ".t3");
  if (!homes.includes(defaultOfficial)) homes.push(defaultOfficial);
  for (const home of homes) {
    const newest = newestRuntimeBinary(home);
    if (newest !== undefined) return commandFor(newest);
  }
  return undefined;
};
