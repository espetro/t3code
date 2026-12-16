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

interface ContextMenuItemInput {
  id: string;
  label: string;
  detail?: string;
  destructive?: boolean;
  disabled?: boolean;
  header?: boolean;
  icon?: string;
  iconImage?: string;
  separatorBefore?: boolean;
  checked?: boolean;
  children?: readonly ContextMenuItemInput[];
}

// Electrobun has no linux native-menu API. Reimplement the context menu in the
// trusted first-party page instead: fixed-position DOM, keyboard dismissal,
// outside-click cancellation, and recursive submenu items. The shell boundary
// disappears for this method, but the user-facing contract is the same.
const showDomContextMenu = (
  items: readonly ContextMenuItemInput[],
  position?: { x: number; y: number },
): Promise<string | null> =>
  new Promise((resolve) => {
    if (!Array.isArray(items) || items.length === 0) {
      resolve(null);
      return;
    }
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const root = document.createElement("div");
    root.setAttribute("data-t3-context-menu", "");
    root.style.cssText =
      "position:fixed;z-index:2147483647;min-width:220px;max-width:360px;padding:4px;" +
      "border:1px solid rgba(128,128,128,.45);border-radius:8px;background:Canvas;" +
      "color:CanvasText;box-shadow:0 12px 32px rgba(0,0,0,.28);font:13px system-ui;user-select:none";
    const x = Math.max(4, Math.min(position?.x ?? 0, window.innerWidth - 240));
    const y = Math.max(4, Math.min(position?.y ?? 0, window.innerHeight - 120));
    root.style.left = `${x}px`;
    root.style.top = `${y}px`;

    const itemButton = (item: ContextMenuItemInput, depth: number) => {
      if (item.separatorBefore) {
        const separator = document.createElement("div");
        separator.style.cssText = "height:1px;margin:4px 6px;background:rgba(128,128,128,.35)";
        root.appendChild(separator);
      }
      const row = document.createElement("button");
      row.type = "button";
      row.disabled = item.disabled === true || item.header === true;
      row.style.cssText =
        `display:flex;align-items:center;gap:8px;width:100%;box-sizing:border-box;border:0;border-radius:5px;` +
        `padding:6px 8px 6px ${8 + depth * 16}px;background:transparent;color:inherit;text-align:left;font:inherit;` +
        (row.disabled ? "opacity:.48" : "cursor:default") +
        (item.destructive === true ? ";color:#d43d3d" : "");
      if (item.checked === true) {
        const check = document.createElement("span");
        check.textContent = "✓";
        check.style.width = "14px";
        row.appendChild(check);
      } else if (item.iconImage !== undefined) {
        const icon = document.createElement("img");
        icon.src = item.iconImage;
        icon.style.cssText = "width:14px;height:14px;object-fit:contain";
        row.appendChild(icon);
      } else {
        const spacer = document.createElement("span");
        spacer.style.width = "14px";
        row.appendChild(spacer);
      }
      const label = document.createElement("span");
      label.textContent = item.label;
      label.style.cssText = "flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap";
      row.appendChild(label);
      if (item.detail !== undefined) {
        const detail = document.createElement("span");
        detail.textContent = item.detail;
        detail.style.cssText = "opacity:.55;font-size:11px;margin-left:16px";
        row.appendChild(detail);
      }
      if (item.children !== undefined && item.children.length > 0) {
        const arrow = document.createElement("span");
        arrow.textContent = "›";
        row.appendChild(arrow);
      }
      row.addEventListener("mouseenter", () => {
        if (!row.disabled) row.style.background = "color-mix(in srgb, Highlight 18%, transparent)";
      });
      row.addEventListener("mouseleave", () => {
        row.style.background = "transparent";
      });
      row.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (row.disabled) return;
        if (item.children === undefined || item.children.length === 0) finish(item.id);
      });
      root.appendChild(row);
      for (const child of item.children ?? []) itemButton(child, depth + 1);
    };
    for (const item of items) itemButton(item, 0);

    const onPointerDown = (event: PointerEvent) => {
      if (!root.contains(event.target as Node)) finish(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") finish(null);
    };
    const cleanup = () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      root.remove();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.documentElement.appendChild(root);
  });

const bridge: Record<string, unknown> = {
  connectConfig: null,
  getClientPlatform: () => clientPlatform,
  getWindowFullscreenState: () => windowFullscreenState,
  getAppBranding: () => null,
  getRelayTelemetryEnabled: () => null,
  getSystemLocale: () => navigator.language ?? null,
  getPreferredSystemLanguages: () => navigator.languages ?? [],
  getLocalEnvironmentBootstraps: () =>
    ((globalThis as { __T3_LOCAL_ENVIRONMENT_BOOTSTRAPS__?: unknown[] })
      .__T3_LOCAL_ENVIRONMENT_BOOTSTRAPS__ ?? []) as never,
  getPathForFile: (file: File) => (file as File & { path?: string }).path ?? "",
  ...Object.fromEntries(Object.entries(syncDefaults).map(([name, value]) => [name, () => value])),
  ...Object.fromEntries(
    invokeMethods.map((name) => [
      name,
      (...args: unknown[]) => bridgeRequest(name, args.length === 1 ? args[0] : args),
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
    const result = (await bridgeRequest("readMedia", url)) as {
      status: number;
      mimeType: string;
      data: string;
    } | null;
    if (result === null) return null;
    return { ...result, data: base64ToBytes(result.data) };
  },
  writeClipboardPng: (png: Uint8Array) =>
    bridgeRequest("writeClipboardPng", bytesToBase64(new Uint8Array(png))),
  showContextMenu: (itemsOrArgs: unknown, position?: { x: number; y: number }) => {
    const args =
      Array.isArray(itemsOrArgs) && itemsOrArgs.length > 0 && Array.isArray(itemsOrArgs[0])
        ? itemsOrArgs
        : [itemsOrArgs, position];
    return showDomContextMenu(
      (args[0] ?? []) as readonly ContextMenuItemInput[],
      args[1] as { x: number; y: number } | undefined,
    );
  },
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
      onOpenLink: (listener: BridgeEventListener) => subscribe("preview-open-link", listener),
      onFindResult: (listener: BridgeEventListener) => subscribe("preview-find-result", listener),
      readArtifact: async (artifactId: string, maxBytes: number) => {
        const encoded = (await bridgeRequest("preview.readArtifact", [
          artifactId,
          maxBytes,
        ])) as string;
        return base64ToBytes(encoded);
      },
      onTunnelAccessRequest: (listener: BridgeEventListener) =>
        subscribe("preview-tunnel-access-request", listener),
      onPortForwards: (listener: BridgeEventListener) =>
        subscribe("preview-port-forwards", listener),
      pictureInPicture: {
        close: (tabId: string) => bridgeRequest("preview.pictureInPicture.close", tabId),
      },
      recording: {
        onInput: (listener: BridgeEventListener) => subscribe("preview-recording-input", listener),
        startScreencast: (tabId: string) =>
          bridgeRequest("preview.recording.startScreencast", tabId),
        stopScreencast: (tabId: string) => bridgeRequest("preview.recording.stopScreencast", tabId),
        save: (tabId: string, mimeType: string, data: Uint8Array) =>
          bridgeRequest("preview.recording.save", [
            tabId,
            mimeType,
            bytesToBase64(new Uint8Array(data)),
          ]),
      },
      annotationVoice: {
        onEvent: (listener: BridgeEventListener) => subscribe("preview-annotation-voice", listener),
        update: (state: unknown) => bridgeRequest("preview.annotationVoice.update", state),
      },
    },
    {
      get: (target, method) =>
        (target as Record<string | symbol, unknown>)[method] ??
        ((...args: unknown[]) =>
          bridgeRequest(`preview.${String(method)}`, args.length === 1 ? args[0] : args)),
    },
  ),
};

(window as unknown as { desktopBridge: unknown }).desktopBridge = bridge;

installWebviewPolyfill(bridgeRequest, subscribe);
