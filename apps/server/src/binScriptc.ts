#!/usr/bin/env node
// Native scriptc entry. Keep this graph small: the compatibility server is lazy.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { QrCode } from "@t3tools/shared/qrCode";

import { issueNativeSession } from "./native/sessionFile.ts";
import { runLeanServe } from "./native/leanServe.ts";

interface DesktopBootstrap {
  readonly mode: "desktop";
  readonly port: number;
  readonly t3Home?: string;
  readonly host: string;
  readonly desktopBootstrapToken: string;
  readonly desktopBootstrapSecret?: string;
  readonly desktopReadinessSecret?: string;
  readonly desktopTelemetryControlFd?: number;
}

const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const optionalPositiveInteger = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;

const readDesktopBootstrap = (fd: number): DesktopBootstrap => {
  const firstLine = NodeFS.readFileSync(fd, "utf8").split(/\r?\n/, 1)[0] ?? "";
  const parsed: unknown = JSON.parse(firstLine);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Desktop bootstrap envelope is not an object.");
  }
  const mode = Reflect.get(parsed, "mode");
  const port = Reflect.get(parsed, "port");
  const host = Reflect.get(parsed, "host");
  const token = Reflect.get(parsed, "desktopBootstrapToken");
  if (mode !== "desktop" || typeof port !== "number" || typeof host !== "string") {
    throw new Error("Desktop bootstrap envelope is missing its desktop launch fields.");
  }
  if (typeof token !== "string" || token.length === 0) {
    throw new Error("Desktop bootstrap envelope is missing desktopBootstrapToken.");
  }
  const t3Home = optionalString(Reflect.get(parsed, "t3Home"));
  const desktopBootstrapSecret = optionalString(Reflect.get(parsed, "desktopBootstrapSecret"));
  const desktopReadinessSecret = optionalString(Reflect.get(parsed, "desktopReadinessSecret"));
  const desktopTelemetryControlFd = optionalPositiveInteger(
    Reflect.get(parsed, "desktopTelemetryControlFd"),
  );
  return {
    mode,
    port,
    host,
    desktopBootstrapToken: token,
    ...(t3Home === undefined ? {} : { t3Home }),
    ...(desktopBootstrapSecret === undefined ? {} : { desktopBootstrapSecret }),
    ...(desktopReadinessSecret === undefined ? {} : { desktopReadinessSecret }),
    ...(desktopTelemetryControlFd === undefined ? {} : { desktopTelemetryControlFd }),
  };
};

interface ServeFlags {
  readonly baseDir: string;
  readonly host: string;
  readonly port: number;
  readonly projectPath?: string;
}

const valueAfter = (args: ReadonlyArray<string>, name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const positionalArgs = (args: ReadonlyArray<string>): ReadonlyArray<string> => {
  const flagsWithValues = new Set(["--base-dir", "--host", "--port"]);
  const positional: Array<string> = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (flagsWithValues.has(arg)) {
      index++;
      continue;
    }
    if (!arg.startsWith("-")) positional.push(arg);
  }
  return positional;
};

const serveFlags = (args: ReadonlyArray<string>): ServeFlags => ({
  baseDir:
    valueAfter(args, "--base-dir") ??
    (process.env.T3CODE_HOME === undefined || process.env.T3CODE_HOME.length === 0
      ? process.cwd()
      : process.env.T3CODE_HOME),
  host: valueAfter(args, "--host") ?? "127.0.0.1",
  port: Number(valueAfter(args, "--port") ?? "13773"),
  ...(positionalArgs(args)[0] === undefined ? {} : { projectPath: positionalArgs(args)[0] }),
});

const NATIVE_SERVE_FLAGS = new Set(["--base-dir", "--host", "--port"]);

const canRunNatively = (args: ReadonlyArray<string>): boolean => {
  for (const arg of args) {
    if (!arg.startsWith("-")) continue;
    if (!NATIVE_SERVE_FLAGS.has(arg)) return false;
  }
  return true;
};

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

const renderTerminalQrCode = (value: string, margin = 2): string => {
  const ecc = QrCode.Ecc;
  const qrCode = QrCode.encodeText(value, ecc.MEDIUM);
  const rows: Array<string> = [];
  const isDark = (x: number, y: number): boolean =>
    x >= 0 && x < qrCode.size && y >= 0 && y < qrCode.size && qrCode.getModule(x, y);
  for (let y = -margin; y < qrCode.size + margin; y += 2) {
    let row = "";
    for (let x = -margin; x < qrCode.size + margin; x += 1) {
      const top = isDark(x, y);
      const bottom = isDark(x, y + 1);
      row += top ? (bottom ? "█" : "▀") : bottom ? "▄" : " ";
    }
    rows.push(row);
  }
  return rows.join("\n");
};

const runNativePair = (args: ReadonlyArray<string>): number => {
  const baseDir = serveFlags(args).baseDir;
  const runtimePath = NodePath.join(baseDir, "userdata", "server-runtime.json");
  let origin = "";
  try {
    const runtime: unknown = JSON.parse(NodeFS.readFileSync(runtimePath, "utf8"));
    const value =
      typeof runtime === "object" && runtime !== null ? Reflect.get(runtime, "origin") : undefined;
    if (typeof value === "string") origin = value;
  } catch {
    // Handled as no running server below.
  }
  if (origin.length === 0) {
    process.stderr.write("No running T3 Code server found.\n");
    return 1;
  }
  const token = issueNativeSession(baseDir);
  const pairingUrl = `${origin}/pair#token=${token}`;
  const appLink = `t3code://pair?pairingUrl=${encodeURIComponent(pairingUrl)}`;
  process.stdout.write(
    `Pairing with native server (${origin}).\n\n${renderTerminalQrCode(pairingUrl)}\n\nPairing URL: ${pairingUrl}\nToken: ${token}\nApp link: ${appLink}\n`,
  );
  return 0;
};

const main = async () => {
  const args = process.argv.slice(2);
  const bootstrapFdValue = valueAfter(args, "--bootstrap-fd");
  if (bootstrapFdValue !== undefined) {
    const bootstrap = readDesktopBootstrap(Number(bootstrapFdValue));
    const fallbackFlags = serveFlags(args);
    await runLeanServe({
      baseDir: bootstrap.t3Home ?? fallbackFlags.baseDir,
      host: bootstrap.host,
      port: bootstrap.port,
      desktopBootstrapToken: bootstrap.desktopBootstrapToken,
      ...(bootstrap.desktopBootstrapSecret === undefined
        ? {}
        : { desktopBootstrapSecret: bootstrap.desktopBootstrapSecret }),
      ...(bootstrap.desktopReadinessSecret === undefined
        ? {}
        : { desktopReadinessSecret: bootstrap.desktopReadinessSecret }),
      ...(bootstrap.desktopTelemetryControlFd === undefined
        ? {}
        : { desktopTelemetryControlFd: bootstrap.desktopTelemetryControlFd }),
    });
    return;
  }
  if (args[0] === "auth" && args[1] === "session" && args[2] === "issue") {
    process.stdout.write(`${issueNativeSession(serveFlags(args).baseDir)}\n`);
    return;
  }
  if (args[0] === "pair") {
    process.exitCode = args.includes("--tailscale")
      ? await delegate(args)
      : runNativePair(args.slice(1));
    return;
  }
  if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    process.exitCode = await delegate(args);
    return;
  }
  const commandArgs = args[0] === "serve" || args[0] === "start" ? args.slice(1) : args;
  const command = args[0] ?? "";
  if (
    (args.length > 0 &&
      command !== "serve" &&
      command !== "start" &&
      command.startsWith("--") === false) ||
    !canRunNatively(commandArgs)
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
