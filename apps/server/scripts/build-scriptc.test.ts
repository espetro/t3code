// @effect-diagnostics nodeBuiltinImport:off -- Reads build inputs as files.
import * as NodeFS from "node:fs";

import { expect, it } from "vite-plus/test";

const read = (path: string) => NodeFS.readFileSync(new URL(path, import.meta.url), "utf8");

it("builds the lean native entry beside the compatibility-server bundle", () => {
  const script = read("./build-scriptc.ts");
  expect(script).toContain('run(vpBin, ["pack"])');
  expect(script).toContain('"build"');
  expect(script).toContain("binScriptc.ts");
  expect(script).toContain('--optimization=${process.env.SCRIPTC_OPTIMIZATION ?? "release"}');
  expect(script).toContain("--npm-static");
  expect(script).toContain("@cutils/sqlite");
  expect(script).toContain("--ffi");
  expect(script).toContain("--libnode=beside");
  expect(script).toContain("SCRIPTC_LIBNODE");
});

it("copies Node sidecar workers next to the native binary", () => {
  const script = read("./build-scriptc.ts");
  expect(script).toContain("playwright-sidecar.ts");
  expect(script).toContain("cursor-sdk-worker.ts");
  expect(script).toContain("nodeSqliteQueryWorker.cjs");
  expect(script).toContain("nodeSqliteCheckpointWorker.cjs");
  expect(NodeFS.existsSync(new URL("../src/preview/playwrightSidecar.ts", import.meta.url))).toBe(
    true,
  );
  expect(NodeFS.existsSync(new URL("../src/provider/cursorSdkWorker.ts", import.meta.url))).toBe(
    true,
  );
});

it("keeps the native entry graph small and lazy", () => {
  const entry = read("../src/binScriptc.ts");
  expect(entry).toContain("./native/leanServe.ts");
  expect(entry).toContain("resolveNativeServeBind");
  expect(entry).not.toContain("./cli/server.ts");
  expect(entry).not.toContain("@t3tools/contracts");
  expect(entry).not.toContain("@t3tools/shared");
  expect(entry).toContain('".t3"');

  const leanServe = read("../src/native/leanServe.ts");
  expect(leanServe).toContain("./fallback.ts");
  expect(leanServe).toContain("@cutils/sqlite/elf");
  expect(leanServe).toContain("./sqliteShims.d.ts");
  expect(leanServe).not.toContain("@t3tools/contracts");
});
it("accepts desktop bootstrap launches without delegating to Node", () => {
  const entry = read("../src/binScriptc.ts");
  expect(entry).toContain("--bootstrap-fd");
  expect(entry).toContain("desktopBootstrapSecret");
  expect(entry).toContain("desktopTelemetryControlFd");

  const leanServe = read("../src/native/leanServe.ts");
  expect(leanServe).toContain("/.well-known/t3/desktop-readiness");
  expect(leanServe).toContain("t3-desktop-bootstrap:");
  expect(leanServe).toContain("serverReady");

  const binScriptc = read("../src/binScriptc.ts");
  expect(binScriptc).toContain("runNativePair");
  expect(binScriptc).toContain("runNativeDoctor");
  expect(binScriptc).toContain("runNativeThread");
  expect(binScriptc).toContain("renderTerminalQrCode");
  expect(binScriptc).toContain("server-runtime.json");

  const fallback = read("../src/native/fallback.ts");
  expect(fallback).toContain("desktopBootstrapToken");
});

it("serves native browser bootstrap auth and trusts fallback only behind the front door", () => {
  const leanServe = read("../src/native/leanServe.ts");
  expect(leanServe).toContain("/.well-known/t3/environment");
  expect(leanServe).toContain("/api/auth/session");
  expect(leanServe).toContain("/api/auth/browser-session");
  expect(leanServe).toContain("/oauth/token");
  expect(leanServe).toContain("nativeSessionCookieName");
  expect(leanServe).toContain("browser-session-cookie");
  expect(leanServe).toContain("/api/auth/websocket-ticket/rpc");
  expect(leanServe).toContain("/api/auth/websocket-ticket/media");
  expect(leanServe).toContain("nativeAuthorized");
  expect(leanServe).toContain("allowFallbackHttp");
  expect(leanServe).toContain("allowFallbackWebSocket");
  expect(leanServe).toContain("hasNodeOrchestrationProjection");
  expect(leanServe).toContain("/api/orchestration/shell");
  expect(leanServe).toContain("!hasShellState(runtimeOptions.baseDir)");
  expect(leanServe).toContain("liveForeignServerPid");
  expect(leanServe).toContain("emptyShellSnapshot");
  expect(leanServe).toContain("hasShellState");
  expect(leanServe).toContain("subscribeServerConfig");
  expect(leanServe).toContain("closeForFallback");
  expect(leanServe).toContain("server.getConfig");
  expect(leanServe).toContain("server.getSettings");
  expect(leanServe).toContain("server.probe");
  expect(leanServe).toContain("subscribeServerLifecycle");
  expect(leanServe).toContain("subscribeDeviceState");
  expect(leanServe).toContain("subscribeProjectClones");
  expect(leanServe).toContain("subscribeAuthAccess");
  expect(leanServe).toContain("projects.ensureScratch");
  expect(leanServe).toContain("projects.readFile");
  expect(leanServe).toContain("subscribeTerminalMetadata");
  expect(leanServe).toContain("subscribeVcsStatus");
  expect(leanServe).toContain("native-shell.json");
  expect(leanServe).toContain("server-runtime.json");
  expect(leanServe).toContain("agentSessions.scan");
  expect(leanServe).toContain("server.getProviderRuntimeModeLimits");
  expect(leanServe).toContain("orchestration.launchThread");
  expect(leanServe).toContain("orchestration.getThreadProjection");
  expect(leanServe).toContain("orchestration.searchThread");
  expect(leanServe).toContain("orchestration.getThreadFamily");
  expect(leanServe).toContain("orchestration.forceStopThread");
  expect(leanServe).toContain("orchestration.getWorkflowScript");
  expect(leanServe).toContain("spawnCodexTurn");
  expect(leanServe).toContain("thread.fork");
  expect(leanServe).toContain("attachments.delete");
  expect(leanServe).toContain("orchestration.getTurnDiff");
  expect(leanServe).toContain("orchestration.getOlderSettledThreads");
  expect(leanServe).toContain("assets.createUrl");
  expect(leanServe).toContain("attachments.createUploadUrl");
  expect(leanServe).toContain("/api/auth/connect-devices/approve");
  expect(leanServe).toContain("server.updateSettings");
  expect(leanServe).toContain("readVcsSnapshot");
  expect(leanServe).toContain("orchestration.getArchivedShellSnapshot");
  expect(leanServe).toContain("subscribeDiscoveredLocalServers");
  expect(leanServe).toContain("scheduledTasks.subscribe");
  expect(leanServe).toContain("nativeThreadProjection");
  expect(leanServe).toContain("message.dispatch");
  expect(leanServe).toContain("thread.visit");
  expect(leanServe).toContain("thread.settle");
  expect(leanServe).toContain("thread.archive");
  expect(leanServe).toContain("devReplay");
  expect(leanServe).toContain("/api/observability/v1/traces");
  expect(leanServe).toContain("/api/diagnostics/runtime");
  expect(leanServe).toContain("/api/orchestration/threads/");

  const defaultConfig = read("../src/native/defaultServerConfig.ts");
  expect(defaultConfig).toContain("DEFAULT_SERVER_CONFIG_JSON");
  expect(defaultConfig).toContain("__T3_HOME__");
  expect(defaultConfig).toContain("__T3_BASE__");
  expect(defaultConfig).not.toContain("/home/ubuntu");
  expect(defaultConfig).not.toContain("devin-box");

  const authStore = read("../src/native/authStore.ts");
  expect(authStore).toContain("expiresAt");
  expect(authStore).toContain("issueAuthSession");
  expect(authStore).toContain("verifyAuthSessionToken");

  const fallback = read("../src/native/fallback.ts");
  expect(fallback).toContain("copyProxyHeaders");
  expect(fallback).toContain("x-t3-orchestration-protocol");
  expect(fallback).toContain("stopFallback");
  expect(fallback).toContain("/api/orchestration/shell");
  expect(fallback).toContain("resolveFallbackInvocation");
  expect(fallback).not.toContain('OTEL_SDK_DISABLED: "true"');
});

it("packages native runtime flavors explicitly", () => {
  const script = read("./package-scriptc.ts");
  expect(script).toContain("t3-native");
  expect(script).toContain("standalone");
  expect(script).toContain("system-node");
  expect(script).toContain("T3_NATIVE_FALLBACK_NODE");
  expect(script).toContain("tar.zst");
  expect(script).toContain("zstdArchiveBytes");
  expect(script).toContain("T3_PACKAGE_ZSTD");
  expect(script).toContain('process.env.T3_PACKAGE_NODE_RUNTIME === "1"');
  expect(script).toContain("includeFallbackBundle");
  expect(script).toContain('if (includeFallbackBundle || includeNodeRuntime) required.push("bin.mjs")');
  expect(script).toContain("$HOME/.t3");
  expect(script).not.toContain("$HOME/.t3-native");
});

it("ships a macOS installer that uses the official ~/.t3 home", () => {
  const installer = read("./install-macos-native.sh");
  expect(installer).toContain("Darwin");
  expect(installer).toContain("arm64");
  expect(installer).toContain("@scriptc/libnode-darwin-arm64");
  expect(installer).toContain("same home as official t3");
  expect(installer).not.toContain("~/.t3-native by default");
});
