#!/usr/bin/env node
// Native scriptc entry. Keep this graph small: the compatibility server is lazy.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { issueNativeSession } from "./native/sessionFile.ts";
import { runLeanServe } from "./native/leanServe.ts";

interface ServeFlags {
  readonly baseDir: string;
  readonly host: string;
  readonly port: number;
}

const valueAfter = (args: ReadonlyArray<string>, name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const serveFlags = (args: ReadonlyArray<string>): ServeFlags => ({
  baseDir:
    valueAfter(args, "--base-dir") ??
    (process.env.T3CODE_HOME === undefined || process.env.T3CODE_HOME.length === 0
      ? process.cwd()
      : process.env.T3CODE_HOME),
  host: valueAfter(args, "--host") ?? "127.0.0.1",
  port: Number(valueAfter(args, "--port") ?? "13773"),
});

const delegate = (args: ReadonlyArray<string>): Promise<number> =>
  new Promise((resolve, reject) => {
    const bin = NodePath.join(NodePath.dirname(process.execPath), "bin.mjs");
    const child = NodeChildProcess.spawn(
      process.env.T3_NATIVE_FALLBACK_NODE ?? "node",
      [bin, ...args],
      {
        stdio: "inherit",
        env: process.env,
      },
    );
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });

const main = async () => {
  const args = process.argv.slice(2);
  if (args[0] === "auth" && args[1] === "session" && args[2] === "issue") {
    process.stdout.write(`${issueNativeSession(serveFlags(args).baseDir)}\n`);
    return;
  }
  if (args[0] === "pair") {
    process.exitCode = await delegate(args);
    return;
  }
  if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    process.exitCode = await delegate(args);
    return;
  }
  const commandArgs = args[0] === "serve" || args[0] === "start" ? args.slice(1) : args;
  const command = args[0] ?? "";
  if (
    args.length > 0 &&
    command !== "serve" &&
    command !== "start" &&
    command.startsWith("--") === false
  ) {
    process.exitCode = await delegate(args);
    return;
  }
  await runLeanServe(serveFlags(commandArgs));
};

void main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode = 1;
});
