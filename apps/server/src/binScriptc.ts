#!/usr/bin/env node
// Native scriptc entry. Keep this graph small: the compatibility server is lazy.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { QrCode } from "../../../packages/shared/src/qrCode.ts";

import {
  createPairingLink,
  issueAuthSession,
  listAuthSessions,
  listPairingLinks,
  revokeAuthSession,
  revokePairingLink,
} from "./native/authStore.ts";
import { gitExec } from "./native/nativeGit.ts";
import { formatDoctorRuntime } from "./native/nativeRuntimeStatus.ts";
import { runLeanServe } from "./native/leanServe.ts";
import { resolveFallbackInvocation } from "./native/nativeFallbackResolve.ts";
import {
  canRunServeNatively,
  NATIVE_SERVE_VALUE_FLAGS,
  resolveNativeServeBind,
} from "./native/nativeServeBind.ts";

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
  const flagsWithValues = new Set<string>(NATIVE_SERVE_VALUE_FLAGS);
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

const serveFlags = (args: ReadonlyArray<string>): ServeFlags => {
  const bind = resolveNativeServeBind({
    hostFlag: valueAfter(args, "--host"),
    portFlag: valueAfter(args, "--port"),
    lanFlag: args.includes("--lan"),
  });
  return {
    baseDir:
      valueAfter(args, "--base-dir") ??
      (process.env.T3CODE_HOME === undefined || process.env.T3CODE_HOME.length === 0
        ? NodePath.join(NodeOs.homedir(), ".t3")
        : process.env.T3CODE_HOME),
    host: bind.host,
    port: bind.port,
    ...(positionalArgs(args)[0] === undefined ? {} : { projectPath: positionalArgs(args)[0] }),
  };
};

const delegate = (args: ReadonlyArray<string>): Promise<number> =>
  new Promise((resolve, reject) => {
    const invocation = resolveFallbackInvocation({
      execPath: process.execPath,
      baseDir: serveFlags(args).baseDir,
      env: process.env,
    });
    if (invocation === undefined) {
      reject(
        new Error(
          "Compatibility server is missing. Place bin.mjs next to this binary, set T3_NATIVE_FALLBACK_BIN, or install official t3 so ~/.t3/runtime/versions/<version>/t3 exists.",
        ),
      );
      return;
    }
    const child = NodeChildProcess.spawn(invocation.command, [...invocation.args, ...args], {
      stdio: "inherit",
      env: process.env,
    });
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
  const token = createPairingLink(baseDir, {}).credential;
  const pairingUrl = `${origin}/pair#token=${token}`;
  const appLink = `t3code://pair?pairingUrl=${encodeURIComponent(pairingUrl)}`;
  process.stdout.write(
    `Pairing with native server (${origin}).\n\n${renderTerminalQrCode(pairingUrl)}\n\nPairing URL: ${pairingUrl}\nToken: ${token}\nApp link: ${appLink}\n`,
  );
  return 0;
};

const nativeCliVersion = "0.1.13 (scriptc native)";

const readNativeShellFile = (
  baseDir: string,
): { readonly projects: Array<Record<string, unknown>>; readonly threads: Array<Record<string, unknown>> } => {
  const file = NodePath.join(baseDir, "userdata", "native-shell.json");
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return { projects: [], threads: [] };
    const projects = Reflect.get(parsed, "projects");
    const threads = Reflect.get(parsed, "threads");
    return {
      projects: Array.isArray(projects) ? (projects as Array<Record<string, unknown>>) : [],
      threads: Array.isArray(threads) ? (threads as Array<Record<string, unknown>>) : [],
    };
  } catch {
    return { projects: [], threads: [] };
  }
};

const binaryOnPath = (name: string): boolean => {
  const pathValue = process.env.PATH ?? "";
  const delimiter = process.platform === "win32" ? ";" : ":";
  for (const directory of pathValue.split(delimiter)) {
    if (directory.length === 0) continue;
    if (NodeFS.existsSync(NodePath.join(directory, name))) return true;
  }
  return false;
};

const runNativeDoctor = (baseDir: string): number => {
  const sqlite = NodePath.join(baseDir, "userdata", "statev2.sqlite");
  const shell = NodePath.join(baseDir, "userdata", "native-shell.json");
  const git = gitExec(process.cwd(), ["--version"]);
  const runtime = formatDoctorRuntime(baseDir);
  const lines = [
    `native: ${nativeCliVersion}`,
    `home: ${baseDir}`,
    `sqlite: ${NodeFS.existsSync(sqlite) ? sqlite : "missing"}`,
    `native-shell: ${NodeFS.existsSync(shell) ? "present" : "empty"}`,
    `git: ${git.code === 0 ? git.stdout.trim() : "missing"}`,
    `claude: ${binaryOnPath("claude") ? "on PATH" : "not found"}`,
    `codex: ${binaryOnPath("codex") ? "on PATH" : "not found"}`,
    ...(runtime === undefined ? [] : [runtime]),
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
  return git.code === 0 ? 0 : 1;
};

const runNativeThread = (args: ReadonlyArray<string>): number => {
  const sub = args[0];
  const flags = serveFlags(args.slice(1));
  const shell = readNativeShellFile(flags.baseDir);
  if (sub === "list") {
    if (shell.threads.length === 0) {
      process.stdout.write("No threads.\n");
      return 0;
    }
    for (const row of shell.threads) {
      const thread =
        typeof Reflect.get(row, "thread") === "object" && Reflect.get(row, "thread") !== null
          ? (Reflect.get(row, "thread") as Record<string, unknown>)
          : row;
      if (Reflect.get(thread, "deletedAt") != null) continue;
      process.stdout.write(
        `${String(Reflect.get(thread, "id") ?? "")}\t${String(Reflect.get(thread, "title") ?? "")}\t${String(Reflect.get(thread, "status") ?? "")}\n`,
      );
    }
    return 0;
  }
  if (sub === "show") {
    const id = args.find((arg, index) => index > 0 && !arg.startsWith("-"));
    if (id === undefined) {
      process.stderr.write("Usage: t3 thread show <thread-id>\n");
      return 1;
    }
    const row = shell.threads.find((candidate) => {
      const thread =
        typeof Reflect.get(candidate, "thread") === "object" && Reflect.get(candidate, "thread") !== null
          ? (Reflect.get(candidate, "thread") as Record<string, unknown>)
          : candidate;
      return Reflect.get(thread, "id") === id;
    });
    if (row === undefined) {
      process.stderr.write(`Thread ${id} not found.\n`);
      return 1;
    }
    process.stdout.write(`${JSON.stringify(row, null, 2)}\n`);
    return 0;
  }
  process.stderr.write("Usage: t3 thread <list|show> [id]\n");
  return 1;
};

const runNativeProjectList = (baseDir: string): number => {
  const shell = readNativeShellFile(baseDir);
  if (shell.projects.length === 0) {
    process.stdout.write("No projects.\n");
    return 0;
  }
  for (const project of shell.projects) {
    process.stdout.write(
      `${String(Reflect.get(project, "id") ?? "")}\t${String(Reflect.get(project, "title") ?? "")}\t${String(Reflect.get(project, "workspaceRoot") ?? "")}\n`,
    );
  }
  return 0;
};

const nativeHelpTopics: ReadonlySet<string> = new Set([
  "serve",
  "start",
  "pair",
  "session-issue",
  "doctor",
  "thread",
  "project",
]);

const nativeHelpText = (topic: string | undefined): string => {
  if (topic === "pair") {
    return `t3 pair - Pair a browser or device with the running server.

Usage: t3 pair [--port <port>] [--host <host>] [--base-dir <dir>]

Prints the pairing URL, token, app link, and a terminal QR code for the
server in the base directory. Use --tailscale for pairing over Tailscale
(runs through the compatibility server).
`;
  }
  if (topic === "session-issue") {
    return `t3 session-issue - Issue a session token for the server in the base directory.

Usage: t3 session-issue [--base-dir <dir>]
`;
  }
  return `t3 - T3 Code (scriptc native build 0.1.13)

Usage: t3 [command] [flags]

Natively implemented commands:
  serve, start     Run the server in this terminal (default command)
  pair             Pair a browser or device with the running server
  session-issue    Issue a session token
  doctor           Check git, sqlite, provider CLIs, and native runtime snapshot
  thread list|show Read threads from native shell state
  project list     Read projects from native shell state
  version          Print the version
  help             Show this help

Flags for serve/start:
  --port <port>       Port to listen on
  --host <host>       Host to bind (default 127.0.0.1)
  --base-dir <dir>    Server state directory

Any other command runs through the bundled compatibility server with full
feature parity. See https://github.com/espetro/t3code for documentation.
`;
};


const AUTH_STANDARD_CLIENT_SCOPES: ReadonlyArray<string> = [
  "orchestration:read",
  "orchestration:operate",
  "settings:write",
  "providers:manage",
  "environment:maintain",
  "preview:operate",
  "diagnostics:read",
  "terminal:read",
];

const parseTtlSeconds = (value: string): number | undefined => {
  const compact = /^(\d+)\s*(s|sec|seconds?|m|min|minutes?|h|hours?|d|days?|w|weeks?)$/i.exec(value.trim());
  if (compact === null) return undefined;
  const amount = Number(compact[1]);
  const unit = (compact[2] ?? "s").toLowerCase();
  const factor = unit.startsWith("w")
    ? 7 * 24 * 3600
    : unit.startsWith("d")
      ? 24 * 3600
      : unit.startsWith("h")
        ? 3600
        : unit.startsWith("m")
          ? 60
          : 1;
  return amount * factor;
};

const iso = (ms: number): string => new Date(ms).toISOString();

const nativeClientLine = (label: string | undefined): string =>
  label !== undefined && label.length > 0 ? label : "unlabeled client";


const runNativeAuthPairing = (args: ReadonlyArray<string>): number => {
  const baseDir = serveFlags(args).baseDir;
  const json = args.includes("--json");
  const sub = args[0];
  if (sub === "create") {
    const label = valueAfter(args, "--label");
    const ttlValue = valueAfter(args, "--ttl");
    const scopesValue = valueAfter(args, "--scopes");
    const baseUrl = valueAfter(args, "--base-url");
    let expiresAt: number | undefined;
    if (ttlValue !== undefined) {
      const seconds = parseTtlSeconds(ttlValue);
      if (seconds === undefined) {
        process.stderr.write(`Invalid TTL: ${ttlValue}. Use for example 5m, 1h, 30d, or 15 minutes.\n`);
        return 1;
      }
      expiresAt = Date.now() + seconds * 1000;
    }
    const scopes = scopesValue !== undefined
      ? scopesValue.split(",").map((scope) => scope.trim()).filter((scope) => scope.length > 0)
      : AUTH_STANDARD_CLIENT_SCOPES;
    const credential = createPairingLink(baseDir, {
      ...(label === undefined ? {} : { label }),
      scopes,
      ...(expiresAt === undefined ? {} : { ttlMs: expiresAt - Date.now() }),
    });
    const pairUrl = baseUrl !== undefined && baseUrl.length > 0
      ? `${baseUrl.replace(/\/$/, "")}/pair#token=${credential.credential}`
      : undefined;
    const expires = credential.expiresAt;
    if (json) {
      process.stdout.write(`${JSON.stringify({
        id: credential.id,
        credential: credential.credential,
        ...(credential.label === undefined ? {} : { label: credential.label }),
        scopes,
        expiresAt: iso(expires),
        ...(pairUrl === undefined ? {} : { pairUrl }),
      }, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(
      [
        `Issued client pairing token ${credential.id}.`,
        `Token: ${credential.credential}`,
        ...(pairUrl === undefined ? [] : [`Pair URL: ${pairUrl}`]),
        `Expires at: ${iso(expires)}`,
      ].join("\n") + "\n",
    );
    return 0;
  }
  if (sub === "list") {
    const credentials = listPairingLinks(baseDir);
    if (json) {
      process.stdout.write(`${JSON.stringify(credentials.map((row) => ({
        id: row.id,
        ...(row.label === undefined ? {} : { label: row.label }),
        scopes: row.scopes,
        createdAt: iso(row.createdAt),
        expiresAt: iso(row.expiresAt),
      })), null, 2)}\n`);
      return 0;
    }
    if (credentials.length === 0) {
      process.stdout.write("No active pairing credentials.\n");
      return 0;
    }
    process.stdout.write(
      credentials
        .map((row) =>
          [
            `${row.id}${row.label !== null ? ` (${row.label})` : ""}`,
            `  scopes: ${row.scopes.join(" ")}`,
            `  created: ${iso(row.createdAt)}`,
            `  expires: ${iso(row.expiresAt)}`,
          ].join("\n"),
        )
        .join("\n\n") + "\n",
    );
    return 0;
  }
  if (sub === "revoke") {
    const id = args.find((arg) => !arg.startsWith("-") && arg !== "revoke");
    if (id === undefined) {
      process.stderr.write("Usage: t3 auth pairing revoke <id>\n");
      return 1;
    }
    const revoked = revokePairingLink(baseDir, id);
    process.stdout.write(
      revoked
        ? `Revoked pairing credential ${id}.\n`
        : `No active pairing credential found for ${id}.\n`,
    );
    return 0;
  }
  process.stderr.write("Usage: t3 auth pairing <create|list|revoke> [flags]\n");
  return 1;
};

const runNativeAuthSession = (args: ReadonlyArray<string>): number => {
  const baseDir = serveFlags(args).baseDir;
  const json = args.includes("--json");
  const sub = args[0];
  if (sub === "issue") {
    const label = valueAfter(args, "--label");
    const subject = valueAfter(args, "--subject");
    const ttlValue = valueAfter(args, "--ttl");
    const scopesValue = valueAfter(args, "--scopes");
    let expiresAt: number | undefined;
    if (ttlValue !== undefined) {
      const seconds = parseTtlSeconds(ttlValue);
      if (seconds === undefined) {
        process.stderr.write(`Invalid TTL: ${ttlValue}. Use for example 5m, 1h, 30d, or 15 minutes.\n`);
        return 1;
      }
      expiresAt = Date.now() + seconds * 1000;
    }
    const scopes = scopesValue !== undefined
      ? scopesValue.split(",").map((scope) => scope.trim()).filter((scope) => scope.length > 0)
      : AUTH_STANDARD_CLIENT_SCOPES;
    const session = issueAuthSession(baseDir, {
      ...(label === undefined ? {} : { label }),
      ...(subject === undefined ? {} : { subject }),
      scopes,
      ...(expiresAt === undefined ? {} : { ttlMs: expiresAt - Date.now() }),
      deviceType: "bot",
    });
    if (args.includes("--token-only")) {
      process.stdout.write(`${session.token}\n`);
      return 0;
    }
    const sessionId = session.sessionId;
    const sessionScopes = session.scopes;
    const sessionSubject = session.subject;
    const client = nativeClientLine(label);
    const expires = session.expiresAt;
    if (json) {
      process.stdout.write(`${JSON.stringify({
        sessionId,
        token: session.token,
        method: "bearer-access-token",
        scopes: sessionScopes,
        subject: sessionSubject,
        client: { ...(label === undefined ? {} : { label }), deviceType: "bot" },
        expiresAt: iso(expires),
      }, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(
      [
        `Issued bearer access token ${sessionId}.`,
        `Scopes: ${sessionScopes.join(" ")}`,
        `Token: ${session.token}`,
        `Subject: ${sessionSubject}`,
        `Client: ${client}`,
        `Expires at: ${iso(expires)}`,
      ].join("\n") + "\n",
    );
    return 0;
  }
  if (sub === "list") {
    const detailed = listAuthSessions(baseDir);
    if (json) {
      process.stdout.write(`${JSON.stringify(detailed.map((row) => ({
        sessionId: row.sessionId,
        method: row.method,
        scopes: row.scopes,
        subject: row.subject,
        client: { ...(row.label === null ? {} : { label: row.label }), deviceType: row.deviceType },
        connected: false,
        issuedAt: iso(row.issuedAt),
        expiresAt: iso(row.expiresAt),
        lastConnectedAt: null,
      })), null, 2)}\n`);
      return 0;
    }
    if (detailed.length === 0) {
      process.stdout.write("No active sessions.\n");
      return 0;
    }
    process.stdout.write(
      detailed
        .map((row) =>
          [
            `${row.sessionId}`,
            `  scopes: ${row.scopes.join(" ")}`,
            `  method: ${row.method}`,
            `  subject: ${row.subject}`,
            `  client: ${nativeClientLine(row.label ?? undefined)}`,
            `  issued: ${iso(row.issuedAt)}`,
            `  last connected: never`,
            `  expires: ${iso(row.expiresAt)}`,
          ].join("\n"),
        )
        .join("\n\n") + "\n",
    );
    return 0;
  }
  if (sub === "revoke") {
    const sessionId = args.find((arg) => !arg.startsWith("-") && arg !== "revoke");
    if (sessionId === undefined) {
      process.stderr.write("Usage: t3 auth session revoke <session-id>\n");
      return 1;
    }
    const revoked = revokeAuthSession(baseDir, sessionId);
    process.stdout.write(
      revoked
        ? `Revoked session ${sessionId}.\n`
        : `No active session found for ${sessionId}.\n`,
    );
    return 0;
  }
  process.stderr.write("Usage: t3 auth session <issue|list|revoke> [flags]\n");
  return 1;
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
  if (args[0] === "auth" && args[1] === "session" && args[2] === "issue" && args.length === 3) {
    process.stdout.write(`${issueAuthSession(serveFlags(args).baseDir).token}\n`);
    return;
  }
  if (args[0] === "auth" && args[1] === "session") {
    process.exitCode = runNativeAuthSession(args.slice(2));
    return;
  }
  if (args[0] === "auth" && args[1] === "pairing") {
    process.exitCode = runNativeAuthPairing(args.slice(2));
    return;
  }
  if (args[0] === "doctor") {
    process.exitCode = runNativeDoctor(serveFlags(args.slice(1)).baseDir);
    return;
  }
  if (args[0] === "thread") {
    process.exitCode = runNativeThread(args.slice(1));
    return;
  }
  if (args[0] === "project" && args[1] === "list") {
    process.exitCode = runNativeProjectList(serveFlags(args.slice(2)).baseDir);
    return;
  }
  if (args[0] === "pair") {
    process.exitCode = args.includes("--tailscale")
      ? await delegate(args)
      : runNativePair(args.slice(1));
    return;
  }
  if (args[0] === "--version" || args[0] === "-v" || args[0] === "version") {
    process.stdout.write(`${nativeCliVersion}\n`);
    return;
  }
  if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    // Native help covers the commands this binary runs without the compatibility server;
    // any other command's detailed help still delegates.
    if (args.length === 1 || (args[1] !== undefined && nativeHelpTopics.has(args[1]))) {
      process.stdout.write(nativeHelpText(args[1]));
      return;
    }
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
    !canRunServeNatively(commandArgs)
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
