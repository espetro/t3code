// Injected into the webview at document start (electrobun preload user-script).
// Defines window.desktopBridge — the exact surface the Electron preload
// exposes — by forwarding every call over the electrobun RPC channel to the
// bun process, where rpcDispatcher routes it to the ported service. Methods
// are generated generically so the plumbing is written once; the parity work
// is entirely in the service implementations behind the dispatcher.
//
// Events (main→renderer pushes in Electron) work the other way: the service
// emits over RPC, the preload dispatches to registered listeners. Listeners
// return an unsubscribe function exactly like the Electron bridge.

// The transport is electrobun's own encrypted socket RPC: this file is
// bundled with the Electroview client (scripts/build-preload.mjs) and the
// bundle is injected as a data-URL preload, so it runs after electrobun's
// built-in preload has published the socket port/token/encryption globals
// the client reads.
import { Electroview } from "electrobun/view";
import type { BridgeRPC } from "../shared/bridgeSchema.ts";
import { installWebviewPolyfill } from "./webviewPolyfill.ts";

type EventListener = (payload: never) => void;
const listenersByEvent = new Map<string, Set<EventListener>>();

const dispatchEvent = (event: string, payload: unknown) => {
  const listeners = listenersByEvent.get(event);
  if (listeners === undefined) return;
  for (const listener of listeners) {
    try {
      listener(payload as never);
    } catch (error) {
      console.error("desktopBridge listener error", error);
    }
  }
};

const rpc = Electroview.defineRPC<BridgeRPC>({
  maxRequestTime: 30000,
  handlers: {
    requests: {},
    messages: {
      desktopBridgeEvent: ({ event, payload }: { event: string; payload: unknown }) => {
        dispatchEvent(event, payload);
      },
    },
  },
});

const electrobun = new Electroview({ rpc });
console.log("[t3-bridge] preload alive");

const bridgeRequest = (method: string, params: unknown): Promise<unknown> =>
  electrobun.rpc!.request.desktopBridge({ method, params }) as Promise<unknown>;

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
};

const base64ToBytes = (encoded: string): Uint8Array => {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
};

interface BridgeEventListener {
  (payload: never): void;
}

const subscribe = (event: string, listener: BridgeEventListener) => {
  let listeners = listenersByEvent.get(event);
  if (listeners === undefined) {
    listeners = new Set();
    listenersByEvent.set(event, listeners);
    // lazy-register the event stream with the host on first subscriber
    void bridgeRequest("subscribe", { event });
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
  };
};

// Value semantics mirroring the Electron preload: synchronous constant reads
// are baked at injection time by the host process through the handshakes
// below; everything else is a forwarded request.
const clientPlatform = navigator.userAgent.includes("Mac")
  ? "darwin"
  : navigator.userAgent.includes("Windows")
    ? "win32"
    : "linux";

const syncDefaults = {
  isCustomFrontend: false,
  getPrimaryPasteEnabled: true,
  getLocalEnvironmentEnabled: true,
  getWindowZoomFactor: 1,
};

const invokeMethods = [
  "restoreBundledFrontend",
  "chooseCustomFrontend",
  "getDatabaseMigrationProgress",
  "restartAudioService",
  "setNotificationBadge",
  "revealWindow",
  "allowThreadPopout",
  "revealThreadPopout",
  "getLocalEnvironmentBearerToken",
  "setLocalEnvironmentEnabled",
  "getHostEnvironmentId",
  "getClientSettings",
  "setClientSettings",
  "requestSnapShotPermissions",
  "getSnapShotState",
  "setupSnapShot",
  "previewSnapShotConfig",
  "applySnapShotConfig",
  "checkSnapShotShortcut",
  "setSnapShotShortcutSuppressed",
  "listPendingSnapShots",
  "readSnapShot",
  "setSnapShotAnimationDestination",
  "dismissSnapShotAnimation",
  "acknowledgeSnapShot",
  "getConnectionCatalog",
  "setConnectionCatalog",
  "discoverSshHosts",
  "resolveSshHost",
  "ensureSshEnvironment",
  "releaseSshTunnelClaim",
  "disconnectSshEnvironment",
  "fetchSshEnvironmentDescriptor",
  "bootstrapSshBearerSession",
  "fetchSshSessionState",
  "resolveSshPasswordPrompt",
  "getServerExposureState",
  "setServerExposureMode",
  "setTailscaleServeEnabled",
  "getAdvertisedEndpoints",
  "getWslState",
  "setWslBackendEnabled",
  "setWslDistro",
  "setWslOnly",
  "pickFolder",
  "toLocalBackendPath",
  "pickProjectFavicon",
  "pickThemeFiles",
  "setTheme",
  "showContextMenu",
  "receiveProviderAuthCallback",
  "cancelProviderAuthCallback",
  "startFileDrag",
  "openExternal",
  "checkSystemPermission",
  "openSystemSettings",
  "probeRemoteEditors",
  "pasteAsText",
  "getUpdateState",
  "setUpdateChannel",
  "checkForUpdate",
  "downloadUpdate",
  "installUpdate",
] as const;

const eventSubscriptions: Record<string, string> = {
  onNotificationBadgeClear: "notification-badge-clear",
  onTrackpadScrollBegin: "trackpad-scroll-begin",
  onTrackpadScrollEnd: "trackpad-scroll-end",
  onSshPasswordPrompt: "ssh-password-prompt",
  onSshPasswordPromptSettled: "ssh-password-prompt-settled",
  onMenuAction: "menu-action",
  onSnapShotEvent: "snap-shot-event",
  onQuitShortcut: "quit-shortcut",
  onWindowFullscreenStateChange: "window-fullscreen-state",
  onUpdateState: "update-state",
};

let windowFullscreenState = false;
subscribe("window-fullscreen-state", ((payload: unknown) => {
  windowFullscreenState = payload === true;
}) as BridgeEventListener);

const bridge: Record<string, unknown> = {
  connectConfig: null,
  getClientPlatform: () => clientPlatform,
  getWindowFullscreenState: () => windowFullscreenState,
  getAppBranding: () => null,
  getRelayTelemetryEnabled: () => null,
  getSystemLocale: () => navigator.language ?? null,
  getPreferredSystemLanguages: () => navigator.languages ?? [],
  getLocalEnvironmentBootstraps: () => [],
  getPathForFile: (file: File) => (file as File & { path?: string }).path ?? "",
  ...Object.fromEntries(
    Object.entries(syncDefaults).map(([name, value]) => [name, () => value]),
  ),
  ...Object.fromEntries(
    invokeMethods.map((name) => [
      name,
      (...args: unknown[]) =>
        bridgeRequest(name, args.length === 1 ? args[0] : args),
    ]),
  ),
  ...Object.fromEntries(
    Object.entries(eventSubscriptions).map(([name, event]) => [
      name,
      (listener: BridgeEventListener) => subscribe(event, listener),
    ]),
  ),
  // Binary payloads need an explicit codec: electrobun RPC is JSON, where a
  // Uint8Array would otherwise cross as an object of numeric keys.
  readMedia: async (url: string) => {
    const result = (await bridgeRequest("readMedia", url)) as
      | { status: number; mimeType: string; data: string }
      | null;
    if (result === null) return null;
    return { ...result, data: base64ToBytes(result.data) };
  },
  writeClipboardPng: (png: Uint8Array) =>
    bridgeRequest("writeClipboardPng", bytesToBase64(new Uint8Array(png))),
  cliCommand: {
    getState: () => bridgeRequest("cliCommand.getState", undefined),
    install: () => bridgeRequest("cliCommand.install", undefined),
    uninstall: () => bridgeRequest("cliCommand.uninstall", undefined),
    addToPath: () => bridgeRequest("cliCommand.addToPath", undefined),
  },
  webLinks: {
    setReady: (ready: boolean) => bridgeRequest("webLinks.setReady", ready),
    onOpen: (listener: BridgeEventListener) => subscribe("web-link-open", listener),
  },
  appActivation: {
    setReady: (ready: boolean) => bridgeRequest("appActivation.setReady", ready),
    complete: (response: unknown) => bridgeRequest("appActivation.complete", response),
    onRequest: (listener: BridgeEventListener) => subscribe("app-activation-request", listener),
  },
  appleSpeech: {
    supportedLocales: () => bridgeRequest("appleSpeech.supportedLocales", undefined),
    prepare: (locale: string) => bridgeRequest("appleSpeech.prepare", locale),
    transcribe: (input: unknown) => bridgeRequest("appleSpeech.transcribe", input),
  },
  preview: new Proxy(
    {
      // listener registrations are subscriptions, not requests — the shell
      // pushes these over the event channel.
      // the contract listener takes (tabId, state) as two arguments; the
      // wire payload carries both in one object and is spread here.
      onStateChange: (listener: (tabId: string, state: unknown) => void) =>
        subscribe("preview-state-change", ((payload: { tabId: string; state: unknown }) =>
          listener(payload.tabId, payload.state)) as unknown as BridgeEventListener),
      onPointerEvent: (listener: BridgeEventListener) =>
        subscribe("preview-pointer-event", listener),
      onOpenLink: (listener: BridgeEventListener) =>
        subscribe("preview-open-link", listener),
      onFindResult: (listener: BridgeEventListener) =>
        subscribe("preview-find-result", listener),
      onTunnelAccessRequest: (listener: BridgeEventListener) =>
        subscribe("preview-tunnel-access-request", listener),
      onPortForwards: (listener: BridgeEventListener) =>
        subscribe("preview-port-forwards", listener),
      pictureInPicture: {
        close: (tabId: string) => bridgeRequest("preview.pictureInPicture.close", tabId),
      },
      recording: {
        onInput: (listener: BridgeEventListener) =>
          subscribe("preview-recording-input", listener),
        startScreencast: (tabId: string) => bridgeRequest("preview.recording.startScreencast", tabId),
        stopScreencast: (tabId: string) => bridgeRequest("preview.recording.stopScreencast", tabId),
        save: (...args: unknown[]) => bridgeRequest("preview.recording.save", args),
      },
      annotationVoice: {
        onEvent: (listener: BridgeEventListener) =>
          subscribe("preview-annotation-voice", listener),
        update: (state: unknown) => bridgeRequest("preview.annotationVoice.update", state),
      },
    },
    {
      get:
        (target, method) =>
        (target as Record<string | symbol, unknown>)[method] ??
        ((...args: unknown[]) =>
          bridgeRequest(`preview.${String(method)}`, args.length === 1 ? args[0] : args)),
    },
  ),
};

(window as unknown as { desktopBridge: unknown }).desktopBridge = bridge;

installWebviewPolyfill(bridgeRequest);
