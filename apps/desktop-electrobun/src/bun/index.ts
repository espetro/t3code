import Electrobun, { BrowserWindow, BrowserView } from "electrobun/main";
import { spawn, type ChildProcess } from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as path from "node:path";
import * as fs from "node:fs";
import { pathToFileURL } from "node:url";
import { dispatchBridgeRequest, registerBridgeEmitter } from "./rpcDispatcher.ts";
import type { BridgeRPC } from "../shared/bridgeSchema.ts";
import "./shellServices.ts";
import "./stateServices.ts";
import "./desktopServices.ts";
import "./updateServices.ts";
import "./providerAuthServices.ts";
import "./cliCommandServices.ts";
import { receiveWebLink } from "./webLinksServices.ts";
import {
  forwardSecondInstanceIfNeeded,
  handleLaunchArguments,
  listenForSecondInstances,
  registerLinuxUrlHandler,
} from "./deepLinkServices.ts";
import { setMainWindow } from "./windowServices.ts";
import { getLocalEnvironmentBootstraps, setLocalEnvironmentServer } from "./localAuthServices.ts";
import { startAppActivationServer } from "./appActivationServices.ts";
import { setPreviewHost, previewTabCount } from "./previewService.ts";
import { setServerExposureRuntimePort } from "./serverExposureServices.ts";

// Electrobun desktop shell for t3code: window + webview + lifecycle over the
// scriptc island server. The server binary ships beside the shell; the shell
// spawns it in desktop-managed mode, waits for the local HTTP port, and points
// the webview at it. This is the vertical slice — the 93-method desktopBridge parity surface
// lands incrementally behind the RPC dispatcher.
// dev builds load the bun process from the source tree while the copied
// binaries land in the bundle resources; packaged builds are the reverse.
// Probe both rather than assume the layout.
// __dirname is baked as the compile-time source path when hutch bundles the
// bun process, so resolution has to anchor on runtime values: the executable
// and the script argument. Probe every base × layout combination rather than
// assume one — dev, stable self-extracted, and packaged layouts all differ.
const anchorDirs = [
  process.argv[1] === undefined ? undefined : path.dirname(process.argv[1]),
  path.dirname(process.execPath),
  __dirname,
].filter((dir): dir is string => typeof dir === "string");
const SERVER_BIN_CANDIDATES = [
  process.env.T3_SERVER_BIN,
  ...anchorDirs.flatMap((dir) => [
    path.join(dir, "t3-island"),
    path.join(dir, "..", "bin", "t3-island"),
    path.join(dir, "..", "..", "bin", "t3-island"),
    path.join(dir, "..", "Resources", "app", "bin", "t3-island"),
  ]),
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
if (pairUrl !== null) setLocalEnvironmentServer(pairUrl);

const bridgeRpc = BrowserView.defineRPC<BridgeRPC>({
  maxRequestTime: 30000,
  handlers: {
    requests: {
      desktopBridge: ({ method, params }) => dispatchBridgeRequest(method, params),
    },
    messages: {},
  },
});

let activeWindow: BrowserWindow | null = null;

registerBridgeEmitter((event, payload) => {
  activeWindow?.webview.rpc?.send.desktopBridgeEvent({ event, payload });
});

// electrobun takes the preload as inline JavaScript; the bundled bridge is
// staged beside the binaries by the build copy step.
const loadPreloadDataUrl = (): string | null => {
  const candidates = [
    ...anchorDirs.flatMap((dir) => [
      path.join(dir, "bridge-preload.js"),
      path.join(dir, "..", "bin", "bridge-preload.js"),
      path.join(dir, "..", "..", "bin", "bridge-preload.js"),
      path.join(dir, "..", "Resources", "app", "bin", "bridge-preload.js"),
    ]),
    path.join(__dirname, "..", "..", "dist-preload", "bridge.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      // the native layer injects this string verbatim as JavaScript source —
      // the data: URL form in electrobun's own tests is never decoded anywhere
      return fs.readFileSync(candidate, "utf8");
    }
  }
  log("preload bundle missing — desktopBridge will be absent in the webview");
  return null;
};

const preloadSource = () => {
  const source = loadPreloadDataUrl();
  if (source === null) return null;
  return `globalThis.__T3_LOCAL_ENVIRONMENT_BOOTSTRAPS__=${JSON.stringify(getLocalEnvironmentBootstraps())};\n${source}`;
};

// runtime verification aid: after the page settles, ask the webview whether
// the injected bridge exists. evaluateJavascriptWithResponse is a built-in
// handler every electrobun view exposes.
const probeBridge = () => {
  setTimeout(() => {
    void (activeWindow?.webview.rpc?.request as Record<string, unknown> | undefined)
      ?.evaluateJavascriptWithResponse;
    const request = activeWindow?.webview.rpc?.request as
      | { evaluateJavascriptWithResponse?: (args: { script: string }) => Promise<unknown> }
      | undefined;
    void request
      ?.evaluateJavascriptWithResponse?.({
        script:
          "return typeof window.desktopBridge + ':' + Object.keys(window.desktopBridge ?? {}).length",
      })
      .then((result) => log(`desktopBridge probe: ${String(result)}`))
      .catch((error: unknown) => log(`desktopBridge probe failed: ${String(error)}`));
  }, 8000);
};

const createWindow = (url: string) => {
  if (windowCreated) return;
  windowCreated = true;
  log(`opening ${url}`);
  activeWindow = new BrowserWindow({
    title: "T3 Code",
    url,
    frame: { width: 1440, height: 900, x: 120, y: 80 },
    preload: preloadSource() ?? undefined,
    rpc: bridgeRpc,
    // sandboxed webviews get no RPC channel at all in electrobun; the
    // localhost server is trusted first-party content, so the bridge window
    // runs unsandboxed — same trust posture as the Electron shell.
    sandbox: false,
  });
  setMainWindow(activeWindow);
  setPreviewHost(activeWindow.id, activeWindow.webview.id);
  probeBridge();
  if (process.env.T3_UPDATE_PROBE === "1") {
    setTimeout(() => {
      const request = activeWindow?.webview.rpc?.request as
        | { evaluateJavascriptWithResponse?: (args: { script: string }) => Promise<unknown> }
        | undefined;
      void request
        ?.evaluateJavascriptWithResponse?.({
          script:
            "return window.desktopBridge.getUpdateState().then(function(s){return 'state:'+s.enabled+':'+s.status+':'+s.currentVersion}).catch(function(e){return 'state-fail:'+String(e)});",
        })
        .then((result) => log(`update state probe: ${String(result)}`))
        .catch((error: unknown) => log(`update state probe failed: ${String(error)}`));
      void request
        ?.evaluateJavascriptWithResponse?.({
          script:
            "return window.desktopBridge.checkForUpdate().then(function(r){return 'check:'+r.checked+':'+r.state.status+':'+String(r.state.availableVersion)+':'+String(r.state.message)}).catch(function(e){return 'check-fail:'+String(e)});",
        })
        .then((result) => log(`update check probe: ${String(result)}`))
        .catch((error: unknown) => log(`update check probe failed: ${String(error)}`));
    }, 11000);
  }
  if (process.env.T3_AUTH_PROBE === "1") {
    setTimeout(() => {
      const request = activeWindow?.webview.rpc?.request as
        | { evaluateJavascriptWithResponse?: (args: { script: string }) => Promise<unknown> }
        | undefined;
      void request
        ?.evaluateJavascriptWithResponse?.({
          script:
            "return window.desktopBridge.getLocalEnvironmentBearerToken().then(function(t){return 'token:'+typeof t+':'+t.length}).catch(function(e){return 'token-fail:'+String(e)});",
        })
        .then((result) => log(`local auth probe: ${String(result)}`))
        .catch((error: unknown) => log(`local auth probe failed: ${String(error)}`));
    }, 10000);
  }
  if (process.env.T3_MEDIA_PROBE === "1") {
    setTimeout(() => {
      const request = activeWindow?.webview.rpc?.request as
        | { evaluateJavascriptWithResponse?: (args: { script: string }) => Promise<unknown> }
        | undefined;
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
      void request
        ?.evaluateJavascriptWithResponse?.({
          script: `return window.desktopBridge.writeClipboardPng(new Uint8Array(atob('${png}').split('').map(function(c){return c.charCodeAt(0)}))).then(function(){return 'write-ok'}).catch(function(e){return 'write-fail:'+String(e)});`,
        })
        .then((result) => log(`clipboard write probe: ${String(result)}`))
        .catch((error: unknown) => log(`clipboard write probe failed: ${String(error)}`));
      void request
        ?.evaluateJavascriptWithResponse?.({
          script:
            "return window.desktopBridge.readMedia(location.origin + '/pair').then(function(r){return 'read:'+r.status+':'+r.data.constructor.name+':'+r.data.length}).catch(function(e){return 'read-fail:'+String(e)});",
        })
        .then((result) => log(`media read probe: ${String(result)}`))
        .catch((error: unknown) => log(`media read probe failed: ${String(error)}`));
    }, 11000);
  }
  if (process.env.T3_PREVIEW_PROBE === "1") {
    // end-to-end preview selftest: inject a <webview> element into the page
    // and confirm the polyfill→shell round trip creates and positions a real
    // child BrowserView without errors.
    setTimeout(() => {
      const request = activeWindow?.webview.rpc?.request as
        | { evaluateJavascriptWithResponse?: (args: { script: string }) => Promise<unknown> }
        | undefined;
      void request
        ?.evaluateJavascriptWithResponse?.({
          script:
            "var c=document.createElement('div');c.setAttribute('data-preview-viewport','selftest-tab');" +
            "c.style.cssText='position:fixed;left:40px;top:40px;width:400px;height:300px';" +
            "var w=document.createElement('webview');w.setAttribute('src',location.origin+'/pair');w.setAttribute('partition','persist:t3code-preview-selftest');" +
            "w.style.cssText='width:100%;height:100%';c.appendChild(w);document.body.appendChild(c);" +
            "return 'injected'",
        })
        .then((result) => log(`preview selftest inject: ${String(result)}`))
        .catch((error: unknown) => log(`preview selftest inject failed: ${String(error)}`));
    }, 12000);
    setTimeout(() => {
      const request = activeWindow?.webview.rpc?.request as
        | { evaluateJavascriptWithResponse?: (args: { script: string }) => Promise<unknown> }
        | undefined;
      void request
        ?.evaluateJavascriptWithResponse?.({
          script:
            "return Promise.all([window.desktopBridge.preview.getPreviewConfig('scope-a'),window.desktopBridge.preview.getPreviewConfig('a::b',undefined,false)]).then(function(cs){return cs.map(function(c){return c.partition+':'+c.preloadUrl}).join(',')}).catch(function(e){return 'config-fail:'+String(e)});",
        })
        .then((result) => log(`preview config probe: ${String(result)}`))
        .catch((error: unknown) => log(`preview config probe failed: ${String(error)}`));
    }, 16500);
    setTimeout(() => {
      log(`preview selftest tab count: ${previewTabCount()}`);
      const request = activeWindow?.webview.rpc?.request as
        | { evaluateJavascriptWithResponse?: (args: { script: string }) => Promise<unknown> }
        | undefined;
      void request
        ?.evaluateJavascriptWithResponse?.({
          script:
            "return window.desktopBridge.preview.captureScreenshot('selftest-tab').then(function(a){if(a._tag)return 'capture:'+a._tag+':'+a.reason;return window.desktopBridge.preview.readArtifact(a.id,10000000).then(function(bytes){return 'capture:'+a.mimeType+':'+a.sizeBytes+':'+bytes.constructor.name+':'+bytes.length})}).catch(function(e){return 'capture-fail:'+String(e)});",
        })
        .then((result) => log(`preview capture probe: ${String(result)}`))
        .catch((error: unknown) => log(`preview capture probe failed: ${String(error)}`));
    }, 17000);
    setTimeout(() => {
      const request = activeWindow?.webview.rpc?.request as
        | { evaluateJavascriptWithResponse?: (args: { script: string }) => Promise<unknown> }
        | undefined;
      void request
        ?.evaluateJavascriptWithResponse?.({
          script:
            "return new Promise(function(resolve){var seen=null;window.desktopBridge.preview.onFindResult(function(e){if(e.tabId==='selftest-tab')seen=e.matches+':'+e.activeMatchOrdinal});window.desktopBridge.preview.findInPage('selftest-tab','pair',{forward:true,newSession:true}).then(function(){setTimeout(function(){resolve('find:'+String(seen))},1200)}).catch(function(e){resolve('find-fail:'+String(e))})})",
        })
        .then((result) => log(`preview find probe: ${String(result)}`))
        .catch((error: unknown) => log(`preview find probe failed: ${String(error)}`));
    }, 18500);
  }
};

const findAvailablePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = NodeNet.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });

const desktopBootstrapToken = NodeCrypto.randomBytes(32).toString("hex");

const waitForHttpServer = async (origin: string) => {
  for (let attempt = 0; attempt < 1200; attempt += 1) {
    try {
      const response = await fetch(`${origin}/pair`);
      if (response.status > 0) return true;
    } catch {
      // The server is still booting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
};

const openDesktopAppWindow = async (origin: string) => {
  if (!(await waitForHttpServer(origin))) {
    log(`server did not become ready at ${origin}`);
    return;
  }
  createWindow(`${origin}/`);
};

const spawnServer = async () => {
  if (!fs.existsSync(SERVER_BIN)) {
    log(`server binary missing at ${SERVER_BIN}`);
    return;
  }
  const desktopMode = process.env.T3_SERVER_ARGS === undefined;
  const args = desktopMode ? ["--bootstrap-fd", "3"] : SERVER_ARGS;
  log(`spawning ${SERVER_BIN} ${args.join(" ")}`);
  const stdio = desktopMode
    ? (["ignore", "pipe", "pipe", "pipe"] as const)
    : (["ignore", "pipe", "pipe"] as const);
  server = spawn(SERVER_BIN, args, {
    env: {
      ...process.env,
      T3_PTY_ADAPTER: process.env.T3_PTY_ADAPTER ?? "sidecar",
      SCRIPTC_NODE_MAX_SEMI_SPACE_SIZE: process.env.SCRIPTC_NODE_MAX_SEMI_SPACE_SIZE ?? "4",
      MALLOC_ARENA_MAX: process.env.MALLOC_ARENA_MAX ?? "2",
    },
    stdio: [...stdio],
  });
  if (desktopMode) {
    const port = await findAvailablePort();
    setServerExposureRuntimePort(port);
    const bootstrap = {
      mode: "desktop",
      noBrowser: true,
      port,
      host: "127.0.0.1",
      desktopBootstrapToken,
      shellEnvironmentPrepared: false,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
      desktopAppUpdate: true,
    };
    const bootstrapPipe = server.stdio[3];
    if (
      bootstrapPipe !== null &&
      typeof bootstrapPipe === "object" &&
      "write" in bootstrapPipe &&
      typeof bootstrapPipe.write === "function"
    ) {
      bootstrapPipe.write(`${JSON.stringify(bootstrap)}\n`);
      bootstrapPipe.end();
      const origin = `http://127.0.0.1:${String(port)}`;
      pairUrl = origin;
      setLocalEnvironmentServer(origin, desktopBootstrapToken);
      void openDesktopAppWindow(origin);
    }
  }
  if (desktopMode) {
    server.stdout?.resume();
  } else {
    let buffer = "";
    server.stdout?.on("data", (chunk) => {
      buffer += String(chunk);
      const match = buffer.match(/https?:\/\/[^\s'"]*\/pair#[^\s'"]+/);
      if (match && pairUrl === null) {
        pairUrl = match[0];
        setLocalEnvironmentServer(pairUrl);
        createWindow(pairUrl);
      }
    });
  }
  server.stderr?.on("data", (chunk) => {
    // the server logs on stderr; mirror for shell diagnostics
    process.stderr.write(chunk);
  });
  server.on("exit", (code) => {
    log(`server exited with code ${code}`);
    server = null;
  });
};

const launchArguments = process.argv.slice(2);
const forwarded = await forwardSecondInstanceIfNeeded(launchArguments);
if (forwarded) {
  process.exit(0);
}
listenForSecondInstances(() => pairUrl ?? undefined);
registerLinuxUrlHandler();
startAppActivationServer();
handleLaunchArguments(launchArguments, pairUrl ?? undefined);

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
