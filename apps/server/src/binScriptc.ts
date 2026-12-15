#!/usr/bin/env node
// Native scriptc entry. Keep this graph small: the compatibility server is lazy.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { QrCode } from "@t3tools/shared/qrCode";

import {
  createPairingLink,
  issueAuthSession,
  listAuthSessions,
  listPairingLinks,
  revokeAuthSession,
  revokePairingLink,
} from "./native/authStore.ts";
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
  const token = createPairingLink(baseDir, {}).credential;
  const pairingUrl = `${origin}/pair#token=${token}`;
  const appLink = `t3code://pair?pairingUrl=${encodeURIComponent(pairingUrl)}`;
  process.stdout.write(
    `Pairing with native server (${origin}).\n\n${renderTerminalQrCode(pairingUrl)}\n\nPairing URL: ${pairingUrl}\nToken: ${token}\nApp link: ${appLink}\n`,
  );
  return 0;
};

const CLI_APP_RESPONSE_TIMEOUT_MS = 17_000;
const MAX_APP_RESPONSE_BYTES = 64 * 1024;

const shortStateHash = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value).digest().subarray(0, 12).toString("hex");

const defaultT3Home = (): string => NodePath.join(NodeOS.homedir(), ".t3");

const expandHomePath = (value: string): string => {
  if (value === "~") return NodeOS.homedir();
  if (value.startsWith("~/")) return NodePath.join(NodeOS.homedir(), value.slice(2));
  return value;
};

const appControlAddress = (baseDir: string, stateSubdirectory: "userdata" | "dev") => {
  const stateDir = NodePath.join(baseDir, stateSubdirectory);
  const userId = typeof process.getuid === "function" ? process.getuid() : 0;
  const directory = NodePath.join(NodeOS.tmpdir(), `t3code-${String(userId)}`);
  return {
    directory,
    address: NodePath.join(directory, `${shortStateHash(stateDir)}.sock`),
  };
};

const validateAppControlDirectory = (directory: string): void => {
  const stat = NodeFS.lstatSync(directory);
  const userId = typeof process.getuid === "function" ? process.getuid() : 0;
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.uid !== userId ||
    (stat.mode & 0o077) !== 0
  ) {
    throw new Error("The desktop app socket directory is not private or owned by this user.");
  }
};

const sendAppActivation = (
  address: { readonly directory: string; readonly address: string },
  request: {
    readonly version: 1;
    readonly requestId: string;
    readonly type: "open-workspace";
    readonly workspaceRoot: string;
    readonly platform: "linux";
  },
): Promise<Record<string, unknown>> =>
  new Promise((resolve, reject) => {
    try {
      validateAppControlDirectory(address.directory);
    } catch (error) {
      reject(error);
      return;
    }
    const socket = NodeNet.createConnection(address.address);
    socket.setEncoding("utf8");
    let buffer = "";
    let settled = false;
    const timeout = setTimeout(() => {
      finish(new Error("The desktop app did not respond in time."));
    }, CLI_APP_RESPONSE_TIMEOUT_MS);
    const finish = (error: Error | null, response?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      if (error !== null) reject(error);
      else if (response !== undefined) resolve(response);
    };
    socket.once("connect", () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > MAX_APP_RESPONSE_BYTES) {
        finish(new Error("The desktop app response is too large."));
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      try {
        const parsed: unknown = JSON.parse(buffer.slice(0, newline));
        if (typeof parsed !== "object" || parsed === null) {
          finish(new Error("The desktop app response is invalid."));
          return;
        }
        const response = parsed as Record<string, unknown>;
        if (response.requestId !== request.requestId) {
          finish(new Error("The desktop app response did not match this request."));
          return;
        }
        finish(null, response);
      } catch {
        finish(new Error("The desktop app response is not valid JSON."));
      }
    });
    socket.once("error", (error) => finish(error));
    socket.once("end", () => finish(new Error("The desktop app closed the connection.")));
  });

const runNativeApp = async (args: ReadonlyArray<string>): Promise<number> => {
  if (process.env.SSH_CONNECTION !== undefined || process.env.SSH_TTY !== undefined) {
    process.stderr.write(
      "`t3 app` only controls a desktop app on the same machine. It cannot run over SSH.\n",
    );
    return 1;
  }
  if (NodeOS.platform() !== "linux") {
    process.stderr.write(`\`t3 app\` is not supported on ${NodeOS.platform()}.\n`);
    return 1;
  }
  const explicitBaseDir = valueAfter(args, "--base-dir");
  const configuredHome = process.env.T3CODE_HOME;
  const baseDir = NodePath.resolve(
    expandHomePath(
      explicitBaseDir ??
        (configuredHome === undefined || configuredHome.length === 0
          ? defaultT3Home()
          : configuredHome),
    ),
  );
  const positional = positionalArgs(args);
  const workspaceRoot = NodePath.resolve(expandHomePath(positional[0] ?? process.cwd()));
  const request = {
    version: 1 as const,
    requestId: NodeCrypto.randomUUID(),
    type: "open-workspace" as const,
    workspaceRoot,
    platform: "linux" as const,
  };
  const primary = appControlAddress(baseDir, "userdata");
  const allowDevFallback =
    explicitBaseDir === undefined && (configuredHome === undefined || configuredHome.length === 0);
  const fallback = allowDevFallback ? appControlAddress(baseDir, "dev") : null;
  let response: Record<string, unknown>;
  try {
    try {
      response = await sendAppActivation(primary, request);
    } catch (error) {
      if (fallback === null) throw error;
      response = await sendAppActivation(fallback, request);
    }
  } catch {
    process.stderr.write(
      "Could not reach the T3 Code desktop app. Start or update the desktop app on this machine, then run `t3 app` again. A running T3 Code server is not enough.\n",
    );
    return 1;
  }
  if (response.ok !== true) {
    const code = typeof response.code === "string" ? response.code : "request-failed";
    process.stderr.write(`T3 Code could not open ${workspaceRoot} (${code}).\n`);
    return 1;
  }
  process.stdout.write(`Opened ${workspaceRoot} in T3 Code.\n`);
  return 0;
};

const nativeCliVersion = "0.1.13 (scriptc native)";

const nativeHelpTopics: ReadonlySet<string> = new Set([
  "serve",
  "start",
  "pair",
  "session-issue",
  "app",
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
  if (topic === "app") {
    return `t3 app - Open a project in the running T3 Code desktop app.

Usage: t3 app [path] [--base-dir <dir>]

The path defaults to the current directory.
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
  app              Open a project in the running desktop app
  session-issue    Issue a session token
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
  const compact = /^(\d+)\s*(s|sec|seconds?|m|min|minutes?|h|hours?|d|days?|w|weeks?)$/i.exec(
    value.trim(),
  );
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
        process.stderr.write(
          `Invalid TTL: ${ttlValue}. Use for example 5m, 1h, 30d, or 15 minutes.\n`,
        );
        return 1;
      }
      expiresAt = Date.now() + seconds * 1000;
    }
    const scopes =
      scopesValue !== undefined
        ? scopesValue
            .split(",")
            .map((scope) => scope.trim())
            .filter((scope) => scope.length > 0)
        : AUTH_STANDARD_CLIENT_SCOPES;
    const credential = createPairingLink(baseDir, {
      ...(label === undefined ? {} : { label }),
      scopes,
      ...(expiresAt === undefined ? {} : { ttlMs: expiresAt - Date.now() }),
    });
    const pairUrl =
      baseUrl !== undefined && baseUrl.length > 0
        ? `${baseUrl.replace(/\/$/, "")}/pair#token=${credential.credential}`
        : undefined;
    const expires = credential.expiresAt;
    if (json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            id: credential.id,
            credential: credential.credential,
            ...(credential.label === undefined ? {} : { label: credential.label }),
            scopes,
            expiresAt: iso(expires),
            ...(pairUrl === undefined ? {} : { pairUrl }),
          },
          null,
          2,
        )}\n`,
      );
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
      process.stdout.write(
        `${JSON.stringify(
          credentials.map((row) => ({
            id: row.id,
            ...(row.label === undefined ? {} : { label: row.label }),
            scopes: row.scopes,
            createdAt: iso(row.createdAt),
            expiresAt: iso(row.expiresAt),
          })),
          null,
          2,
        )}\n`,
      );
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
        process.stderr.write(
          `Invalid TTL: ${ttlValue}. Use for example 5m, 1h, 30d, or 15 minutes.\n`,
        );
        return 1;
      }
      expiresAt = Date.now() + seconds * 1000;
    }
    const scopes =
      scopesValue !== undefined
        ? scopesValue
            .split(",")
            .map((scope) => scope.trim())
            .filter((scope) => scope.length > 0)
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
      process.stdout.write(
        `${JSON.stringify(
          {
            sessionId,
            token: session.token,
            method: "bearer-access-token",
            scopes: sessionScopes,
            subject: sessionSubject,
            client: { ...(label === undefined ? {} : { label }), deviceType: "bot" },
            expiresAt: iso(expires),
          },
          null,
          2,
        )}\n`,
      );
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
      process.stdout.write(
        `${JSON.stringify(
          detailed.map((row) => ({
            sessionId: row.sessionId,
            method: row.method,
            scopes: row.scopes,
            subject: row.subject,
            client: {
              ...(row.label === null ? {} : { label: row.label }),
              deviceType: row.deviceType,
            },
            connected: false,
            issuedAt: iso(row.issuedAt),
            expiresAt: iso(row.expiresAt),
            lastConnectedAt: null,
          })),
          null,
          2,
        )}\n`,
      );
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
      revoked ? `Revoked session ${sessionId}.\n` : `No active session found for ${sessionId}.\n`,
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
  if (args[0] === "app") {
    process.exitCode = await runNativeApp(args.slice(1));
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
