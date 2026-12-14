import Electrobun, { BrowserWindow, BrowserView } from "electrobun/main";
import { spawn, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import * as fs from "node:fs";
import { dispatchBridgeRequest, registerBridgeEmitter } from "./rpcDispatcher.ts";
import "./shellServices.ts";

// Electrobun desktop shell for t3code: window + webview + lifecycle over the
// scriptc island server. The server binary ships beside the shell; the shell
// spawns it, reads the pairing URL off its stdout, and points the webview at
// it. This is the vertical slice — the 93-method desktopBridge parity surface
// lands incrementally behind the RPC dispatcher.
// dev builds load the bun process from the source tree while the copied
// binaries land in the bundle resources; packaged builds are the reverse.
// Probe both rather than assume the layout.
const SERVER_BIN_CANDIDATES = [
  process.env.T3_SERVER_BIN,
  path.join(__dirname, "..", "..", "bin", "t3-island"),
  path.join(__dirname, "..", "bin", "t3-island"),
  path.join(__dirname, "..", "..", "..", "server", "dist", "t3-island"),
].filter((candidate): candidate is string => typeof candidate === "string");
const SERVER_BIN =
  SERVER_BIN_CANDIDATES.find((candidate) => fs.existsSync(candidate)) ?? SERVER_BIN_CANDIDATES[0];
const SERVER_ARGS = process.env.T3_SERVER_ARGS?.split(" ") ?? ["serve"];
const FALLBACK_URL = process.env.T3_PAIR_URL;

const log = (message: string) => console.error(`[shell] ${message}`);

let server: ChildProcess | null = null;
let pairUrl: string | null = FALLBACK_URL ?? null;
let windowCreated = false;

const bridgeRpc = BrowserView.defineRPC({
  maxRequestTime: 30000,
  handlers: {
    requests: {
      desktopBridge: ({ method, params }: { method: string; params: unknown }) =>
        dispatchBridgeRequest(method, params),
    },
  },
});

registerBridgeEmitter((event, payload) => {
  // electrobun push messages reach the view through the rpc instance; the
  // exact send name is fixed when the first service emits in anger.
  void event;
  void payload;
});

const createWindow = (url: string) => {
  if (windowCreated) return;
  windowCreated = true;
  log(`opening ${url}`);
  new BrowserWindow({
    title: "T3 Code",
    url,
    frame: { width: 1440, height: 900, x: 120, y: 80 },
    preload: "views://preload/bridge.js",
    rpc: bridgeRpc,
    // sandboxed webviews get no RPC channel at all in electrobun; the
    // localhost server is trusted first-party content, so the bridge window
    // runs unsandboxed — same trust posture as the Electron shell.
    sandbox: false,
  });
};

const spawnServer = () => {
  if (!fs.existsSync(SERVER_BIN)) {
    log(`server binary missing at ${SERVER_BIN}`);
    return;
  }
  log(`spawning ${SERVER_BIN} ${SERVER_ARGS.join(" ")}`);
  server = spawn(SERVER_BIN, SERVER_ARGS, {
    env: {
      ...process.env,
      T3_PTY_ADAPTER: process.env.T3_PTY_ADAPTER ?? "sidecar",
      // the island binary loads its embedded Node runtime from libnode at
      // runtime; the baked-in default is the compiler host's nvm path, which
      // only exists on the build machine.
      SCRIPTC_LIBNODE:
        process.env.SCRIPTC_LIBNODE ??
        path.join(path.dirname(SERVER_BIN), "island-deps", "libnode"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let buffer = "";
  server.stdout?.on("data", (chunk) => {
    buffer += String(chunk);
    const match = buffer.match(/https?:\/\/[^\s'"]*\/pair#[^\s'"]+/);
    if (match && pairUrl === null) {
      pairUrl = match[0];
      createWindow(pairUrl);
    }
  });
  server.stderr?.on("data", (chunk) => {
    // the server logs on stderr; mirror for shell diagnostics
    process.stderr.write(chunk);
  });
  server.on("exit", (code) => {
    log(`server exited with code ${code}`);
    server = null;
  });
};

if (pairUrl !== null) {
  createWindow(pairUrl);
} else {
  spawnServer();
}

process.on("exit", () => {
  if (server !== null) server.kill();
});
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));

void Electrobun;
