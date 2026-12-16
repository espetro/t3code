// Preview tabs: the heaviest part of the desktopBridge parity surface.
// In Electron these methods operate on <webview> WebContents the renderer
// creates. Webkit has no <webview> element, so ownership inverts here: the
// preload polyfill reports element attach/geometry, and this service creates
// and positions real electrobun BrowserViews overlapping the host webview.
//
// Lifecycle: previewAttach (from the polyfill) creates the view lazily;
// createTab/registerWebview are bookkeeping no-ops because view identity is
// shell-owned rather than renderer-owned. Everything keyed by tabId.

import { BrowserView } from "electrobun/main";
// hutch's bundler rewrites the electrobun/main specifier in a way that
// breaks multi-segment exports subpaths, so the ffi surface (resizeWebview,
// navigation history, visibility) comes in through a relative deep import.
// It only needs to resolve at bundle time — the packaged runtime is one
// inlined file — and .hutch/devkit is always present when building.
import { ffi, Screen, Session } from "../../.hutch/devkit/api/sdks/main/proc/native.ts";
import { Utils } from "electrobun/main";
import { deflateSync } from "node:zlib";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mainWindowFrame } from "./windowServices.ts";
import { registerBridgeMethods, emitBridgeEvent } from "./rpcDispatcher.ts";

interface PreviewTab {
  view: BrowserView;
  webContentsId: number;
  url: string;
  title: string;
  loading: boolean;
  loadFailure: { code: number; description: string; url: string } | null;
  zoomFactor: number;
  shown: boolean;
  rect: { x: number; y: number; width: number; height: number };
  audioMuted: boolean;
  partition: string | null;
  findQuery: string | null;
  findActive: number;
  findForward: boolean;
}

const tabs = new Map<string, PreviewTab>();
const knownPreviewPartitions = new Set<string>();
let nextWebContentsId = 1000;
let hostWindowId: number | null = null;
let hostWebviewId: number | null = null;

export const previewTabCount = () => tabs.size;

export const setPreviewHost = (windowId: number, webviewId: number) => {
  hostWindowId = windowId;
  hostWebviewId = webviewId;
};

const artifactDirectory = path.join(
  process.env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local", "state"),
  "t3code-desktop",
  "preview-artifacts",
);

const crcTable = new Uint32Array(256).map((_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
const crc32 = (bytes: Uint8Array) => {
  let value = 0xffffffff;
  for (const byte of bytes) value = crcTable[(value ^ byte) & 0xff]! ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
};
const pngChunk = (type: string, data: Uint8Array) => {
  const typeBytes = new TextEncoder().encode(type);
  const out = new Uint8Array(12 + data.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.byteLength);
  out.set(typeBytes, 4);
  out.set(data, 8);
  const crcInput = new Uint8Array(4 + data.byteLength);
  crcInput.set(typeBytes, 0);
  crcInput.set(data, 4);
  view.setUint32(8 + data.byteLength, crc32(crcInput));
  return out;
};
const encodePng = (rgba: Uint8Array, width: number, height: number) => {
  const stride = width * 4;
  const scanlines = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    scanlines[y * (stride + 1)] = 0;
    scanlines.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const header = new Uint8Array(13);
  const headerView = new DataView(header.buffer);
  headerView.setUint32(0, width);
  headerView.setUint32(4, height);
  header[8] = 8;
  header[9] = 6;
  const chunks = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(scanlines, { level: 6 })),
    pngChunk("IEND", new Uint8Array()),
  ];
  const size = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

const isArtifactPath = (value: string) => {
  const relative = path.relative(path.resolve(artifactDirectory), path.resolve(value));
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
};

const artifactPathForId = (artifactId: string) => {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,180}$/.test(artifactId)) return null;
  for (const extension of [".png", ".webm", ".mp4"]) {
    const candidate = path.join(artifactDirectory, `${artifactId}${extension}`);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
};

const encodeScopeForDigest = (scope: string) =>
  scope
    .replace(/\\/g, "\\\\")
    .replace(
      /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g,
      (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );

const previewPartition = (environmentId: unknown, profileId: unknown) => {
  if (typeof environmentId !== "string") throw new Error("preview environment id must be a string");
  const profile = typeof profileId === "string" && profileId.length > 0 ? profileId : undefined;
  const defaultProfile = profile === undefined || profile === "default";
  const scope = defaultProfile ? environmentId : JSON.stringify([environmentId, profile]);
  const persistent = defaultProfile || profile !== "incognito";
  const digest = createHash("sha256")
    .update(encodeScopeForDigest(scope), "utf8")
    .digest("hex")
    .slice(0, 20);
  return `${persistent ? "persist:t3code-preview-" : "t3code-preview-ephemeral-"}${defaultProfile ? "" : "profile-"}${digest}`;
};

const previewCallArgs = (params: unknown): unknown[] => (Array.isArray(params) ? params : [params]);
const optionalProfile = (value: unknown) =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const requireTab = (tabId: unknown): PreviewTab => {
  const tab = tabs.get(typeof tabId === "string" ? tabId : "");
  if (tab === undefined) throw new Error(`preview tab not found: ${String(tabId)}`);
  return tab;
};

// electrobun webview frames are in window coordinates; the preload polyfill
// reports element rects in the host page's CSS pixels. At scale factor 1
// these coincide — the scaling question is parked until a HiDPI harness.
const applyRect = (tab: PreviewTab) => {
  ffi.request.resizeWebview({
    id: tab.view.id,
    frame: tab.rect,
  });
};

const applyVisibility = (tab: PreviewTab) => {
  ffi.request.webviewSetHidden({ id: tab.view.id, hidden: !tab.shown });
};

// Sandboxed guests cannot use electrobun RPC, but their event-only bridge still
// reaches the shell. This preload reports trusted input the native overlay
// otherwise hides from the host page; it deliberately exposes no privileged API.
const previewGuestPreload = `
window.addEventListener("pointerdown", function(event) {
  if (!event.isTrusted) return;
  window.__electrobunSendToHost?.({
    type: "t3-preview-pointer-down",
    x: event.clientX,
    y: event.clientY,
    button: event.button,
  });
}, true);
(function reportTitle() {
  var title = document.title || "";
  var url = location.href;
  if (title !== reportTitle.title || url !== reportTitle.url) {
    reportTitle.title = title;
    reportTitle.url = url;
    window.__electrobunSendToHost?.({ type: "t3-preview-title", title: title, url: url });
  }
  setTimeout(reportTitle, 500);
})();
`;

const createView = (
  tabId: string,
  rect: PreviewTab["rect"],
  url: string | null,
  partition: string | null,
): PreviewTab => {
  if (hostWindowId === null) throw new Error("preview host window not registered");
  const view = new BrowserView({
    url: url ?? "about:blank",
    frame: { ...rect },
    windowId: hostWindowId,
    hostWebviewId,
    autoResize: false,
    sandbox: true,
    partition,
    preload: previewGuestPreload,
  } as ConstructorParameters<typeof BrowserView>[0]);
  const tab: PreviewTab = {
    view,
    webContentsId: nextWebContentsId++,
    url: url ?? "about:blank",
    title: url ?? "",
    loading: url !== null && url !== "about:blank",
    loadFailure: null,
    zoomFactor: 1,
    shown: true,
    rect: { ...rect },
    audioMuted: false,
    partition,
    findQuery: null,
    findActive: 0,
    findForward: true,
  };
  if (
    (partition !== null && partition.startsWith("persist:t3code-preview-")) ||
    (partition !== null && partition.startsWith("t3code-preview-ephemeral-"))
  ) {
    knownPreviewPartitions.add(partition);
  }
  tabs.set(tabId, tab);
  wireTabEvents(tabId, tab);
  return tab;
};

// Internal shell methods driven by the preload <webview> polyfill. They sit
// behind the same dispatcher but are not part of the upstream parity surface.
registerBridgeMethods({
  previewAttach: (params) => {
    const { tabId, rect, url, partition } = params as {
      tabId: string;
      rect: PreviewTab["rect"];
      url: string | null;
      partition?: string | null;
    };
    const existing = tabs.get(tabId);
    if (existing !== undefined && existing.partition === (partition ?? null)) {
      existing.rect = { ...rect };
      applyRect(existing);
      return { webContentsId: existing.webContentsId };
    }
    if (existing !== undefined) {
      existing.view.remove();
      tabs.delete(tabId);
    }
    console.error(`[shell] previewAttach ${tabId}`);
    const tab = createView(tabId, rect, url, partition ?? null);
    applyRect(tab);
    return { webContentsId: tab.webContentsId };
  },
  previewDetach: (params) => {
    const { tabId } = params as { tabId: string };
    const tab = tabs.get(tabId);
    if (tab === undefined) return null;
    tab.view.remove();
    tabs.delete(tabId);
    return null;
  },
  previewGeometry: (params) => {
    const { tabId, rect } = params as { tabId: string; rect: PreviewTab["rect"] };
    const tab = tabs.get(tabId);
    if (tab === undefined) return null;
    tab.rect = { ...rect };
    applyRect(tab);
    return null;
  },
});

registerBridgeMethods({
  "preview.createTab": () => null,
  "preview.registerWebview": () => null,
  "preview.setForwardedShortcuts": () => null,
  "preview.closeTab": (params) => {
    const tab = tabs.get(String(params));
    if (tab !== undefined) {
      tab.view.remove();
      tabs.delete(String(params));
    }
    return null;
  },
  "preview.navigate": (params) => {
    const [tabId, url] = params as [string, string];
    const tab = requireTab(tabId);
    tab.url = url;
    tab.title = url;
    tab.loading = true;
    tab.loadFailure = null;
    tab.view.loadURL(url);
    publishState(String((params as [string, string])[0]), tab);
    return null;
  },
  "preview.goBack": (params) => {
    const tab = requireTab(params);
    ffi.request.webviewGoBack({ id: tab.view.id });
    return null;
  },
  "preview.goForward": (params) => {
    const tab = requireTab(params);
    ffi.request.webviewGoForward({ id: tab.view.id });
    return null;
  },
  "preview.refresh": (params) => {
    const tab = requireTab(params);
    ffi.request.webviewReload({ id: tab.view.id });
    return null;
  },
  "preview.hardReload": (params) => {
    // webkitgtk has no ignore-cache reload through this ffi surface; a plain
    // reload is the honest approximation.
    const tab = requireTab(params);
    ffi.request.webviewReload({ id: tab.view.id });
    return null;
  },
  "preview.stopLoading": (params) => {
    const tab = requireTab(params);
    tab.view.executeJavascript("window.stop()");
    return null;
  },
  "preview.setZoomFactor": (params) => {
    const [tabId, zoomFactor] = params as [string, number];
    const tab = requireTab(tabId);
    tab.zoomFactor = zoomFactor;
    tab.view.setPageZoom(zoomFactor);
    return null;
  },
  "preview.zoomIn": (params) => {
    const tab = requireTab(params);
    tab.zoomFactor = Math.min(tab.zoomFactor + 0.1, 3);
    tab.view.setPageZoom(tab.zoomFactor);
    return null;
  },
  "preview.zoomOut": (params) => {
    const tab = requireTab(params);
    tab.zoomFactor = Math.max(tab.zoomFactor - 0.1, 0.3);
    tab.view.setPageZoom(tab.zoomFactor);
    return null;
  },
  "preview.resetZoom": (params) => {
    const tab = requireTab(params);
    tab.zoomFactor = 1;
    tab.view.setPageZoom(1);
    return null;
  },
  "preview.findInPage": (params) => {
    const [tabId, text, options] = params as [
      string,
      string,
      { forward?: boolean; newSession?: boolean } | undefined,
    ];
    const tab = requireTab(tabId);
    const forward = options?.forward ?? true;
    if (options?.newSession === true || tab.findQuery !== text) tab.findActive = 0;
    tab.findQuery = text;
    tab.findForward = forward;
    tab.view.findInPage(text, { forward });
    if (text.length > 0) {
      // WebKitGTK performs the native search but electrobun does not surface
      // its match-count signal. Count visible text-node occurrences in the
      // guest and keep ordinal state shell-side; this is an approximation,
      // but it preserves the find bar's count and step semantics.
      const query = JSON.stringify(text);
      tab.view.executeJavascript(`(() => {
        const query = ${query}.toLowerCase();
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let matches = 0;
        let node = walker.nextNode();
        while (node !== null) {
          const text = String(node.nodeValue || "").toLowerCase();
          let index = 0;
          while (query.length > 0) {
            const found = text.indexOf(query, index);
            if (found === -1) break;
            matches += 1;
            index = found + query.length;
          }
          node = walker.nextNode();
        }
        window.__electrobunSendToHost?.({ type: "t3-preview-find-count", query: ${query}, matches });
      })()`);
    }
    return null;
  },
  "preview.stopFindInPage": (params) => {
    const tab = requireTab(params);
    tab.findQuery = null;
    tab.findActive = 0;
    tab.view.stopFindInPage();
    return null;
  },
  "preview.openDevTools": (params) => {
    const tab = requireTab(params);
    tab.view.openDevTools();
    return null;
  },
  "preview.setShown": (params) => {
    const [tabId, shown] = params as [string, boolean];
    const tab = requireTab(tabId);
    tab.shown = shown;
    applyVisibility(tab);
    return null;
  },
  "preview.setCaptureDrawn": () => null,
  "preview.setAudioMuted": (params) => {
    const [tabId, muted] = params as [string, boolean];
    const tab = requireTab(tabId);
    tab.audioMuted = muted;
    tab.view.executeJavascript(
      "document.querySelectorAll('video,audio').forEach(function(m){m.muted=" +
        String(muted) +
        "})",
    );
    return null;
  },
  "preview.setColorScheme": () => null,
  "preview.setAnnotationTheme": () => null,
  "preview.setAnnotationSendEnabled": () => null,
  "preview.getPreviewConfig": (params) => {
    const args = previewCallArgs(params);
    const partition = previewPartition(args[0], optionalProfile(args[1]));
    knownPreviewPartitions.add(partition);
    Session.fromPartition(partition);
    return {
      partition,
      webPreferences: "contextIsolation=true,sandbox=true,nodeIntegration=false",
      preloadUrl: null,
    };
  },
  "preview.clearCookies": (params) => {
    const args = previewCallArgs(params);
    const partitions =
      args.length < 2 || args[1] === undefined || args[1] === null
        ? [...knownPreviewPartitions]
        : [previewPartition(args[0], optionalProfile(args[1]))];
    for (const partition of partitions) {
      Session.fromPartition(partition).clearStorageData([
        "cookies",
        "localStorage",
        "sessionStorage",
        "indexedDB",
        "webSQL",
        "cache",
      ]);
    }
    return null;
  },
  "preview.clearCache": (params) => {
    const args = previewCallArgs(params);
    const partitions =
      args.length < 2 || args[1] === undefined || args[1] === null
        ? [...knownPreviewPartitions]
        : [previewPartition(args[0], optionalProfile(args[1]))];
    for (const partition of partitions) {
      Session.fromPartition(partition).clearStorageData(["cache"]);
    }
    return null;
  },
  "preview.captureScreenshot": (params) => {
    const tab = requireTab(params);
    if (!tab.shown) {
      return { _tag: "PreviewCaptureFailure", reason: "capture-unavailable", stage: "screenshot" };
    }
    const frame = mainWindowFrame();
    if (frame === null) {
      return { _tag: "PreviewCaptureFailure", reason: "renderer-unavailable", stage: "screenshot" };
    }
    const width = Math.max(1, Math.round(tab.rect.width));
    const height = Math.max(1, Math.round(tab.rect.height));
    const pixels = Screen.captureRegion({
      x: Math.round(frame.x + tab.rect.x),
      y: Math.round(frame.y + tab.rect.y),
      width,
      height,
    });
    if (pixels === null) {
      return {
        _tag: "PreviewCaptureFailure",
        reason: "capture-unavailable",
        stage: "capture-page",
      };
    }
    const data = encodePng(pixels, width, height);
    const createdAt = new Date().toISOString();
    const id = `browser-screenshot-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
    fs.mkdirSync(artifactDirectory, { recursive: true });
    const artifactPath = path.join(artifactDirectory, `${id}.png`);
    fs.writeFileSync(artifactPath, data);
    return {
      id,
      tabId: String(params),
      path: artifactPath,
      mimeType: "image/png",
      sizeBytes: data.byteLength,
      createdAt,
    };
  },
  "preview.revealArtifact": (params) => {
    if (typeof params !== "string" || !isArtifactPath(params)) {
      throw new Error("revealArtifact expects an artifact path written by this app");
    }
    Utils.showItemInFolder(params);
    return null;
  },
  "preview.copyArtifactToClipboard": (params) => {
    if (typeof params !== "string" || !isArtifactPath(params)) {
      throw new Error("copyArtifactToClipboard expects an artifact path written by this app");
    }
    Utils.clipboardWriteImage(new Uint8Array(fs.readFileSync(params)));
    return null;
  },
  "preview.recording.save": (params) => {
    const [tabId, mimeType, encoded] = params as [string, string, string];
    if (typeof encoded !== "string" || encoded.length === 0) {
      throw new Error("recording.save expects base64 media data");
    }
    const data = Buffer.from(encoded, "base64");
    const extension = mimeType.includes("mp4") ? ".mp4" : ".webm";
    const id = `browser-recording-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
    fs.mkdirSync(artifactDirectory, { recursive: true });
    const artifactPath = path.join(artifactDirectory, `${id}${extension}`);
    fs.writeFileSync(artifactPath, data);
    return {
      id,
      tabId,
      path: artifactPath,
      mimeType,
      sizeBytes: data.byteLength,
      createdAt: new Date().toISOString(),
    };
  },
  "preview.readArtifact": (params) => {
    const [artifactId, maxBytes] = params as [string, number];
    const artifactPath = artifactPathForId(artifactId);
    if (artifactPath === null) throw new Error("Artifact not found");
    const size = fs.statSync(artifactPath).size;
    if (size > maxBytes) throw new Error("Artifact exceeds the requested size limit");
    return Buffer.from(fs.readFileSync(artifactPath)).toString("base64");
  },
  // The bundled first-party environment is literally this process's loopback.
  // Remote forwarding depends on the preview tunnel plane, which electrobun
  // cannot implement yet (no session proxy/webRequest API), so unsupported
  // environments keep Electron's explicit failure vocabulary instead of a
  // generic not-ported rejection.
  "preview.sharesLoopback": (params) => {
    if (params === "primary") return true;
    throw new Error("LoopbackTunnelUnavailableError: preview tunnels are not available");
  },
  "preview.listPortForwards": () => [],
  "preview.forwardPort": (params) => {
    const args = previewCallArgs(params);
    if (args[0] === "primary") {
      throw new Error(
        "LoopbackTunnelSameMachineError: this environment shares this machine's loopback",
      );
    }
    throw new Error("LoopbackTunnelUnavailableError: preview tunnels are not available");
  },
  "preview.stopPortForward": () => null,
});

// Navigation events from child webviews flow through electrobun's event
// emitter keyed by webview id; republished as contract-shaped
// DesktopPreviewTabState bridge events so the preview chrome (URL bar,
// loading spinner, back/forward enablement) stays in sync. Title and favicon
// events don't exist in electrobun's webview event set, so the guest preload
// polls document.title and reports changes over the event-only host channel.
import electrobunEventEmitter from "../../.hutch/devkit/api/sdks/main/events/eventEmitter.ts";

const publishState = (tabId: string, tab: PreviewTab) => {
  let canGoBack = false;
  let canGoForward = false;
  try {
    canGoBack = ffi.request.webviewCanGoBack({ id: tab.view.id }) as boolean;
    canGoForward = ffi.request.webviewCanGoForward({ id: tab.view.id }) as boolean;
  } catch {
    // view already gone — the close path publishes final state separately
  }
  const navStatus =
    tab.loadFailure !== null
      ? {
          kind: "LoadFailed",
          url: tab.loadFailure.url,
          title: tab.title,
          code: tab.loadFailure.code,
          description: tab.loadFailure.description,
        }
      : tab.loading
        ? { kind: "Loading", url: tab.url, title: tab.title }
        : { kind: "Success", url: tab.url, title: tab.title };
  emitBridgeEvent("preview-state-change", {
    tabId,
    state: {
      tabId,
      webContentsId: tab.webContentsId,
      navStatus,
      canGoBack,
      canGoForward,
      zoomFactor: tab.zoomFactor,
      pictureInPicture: false,
      colorScheme: "system",
      audioMuted: tab.audioMuted,
      audible: false,
      controller: "none",
      capturing: false,
      viewerSize: null,
      updatedAt: new Date().toISOString(),
    },
  });
};

const wireTabEvents = (tabId: string, tab: PreviewTab) => {
  const id = tab.view.id;
  const onNavigate = (event: { data?: { detail?: unknown } }) => {
    const detail = event.data?.detail;
    if (typeof detail === "string" && detail.length > 0) {
      tab.url = detail;
      tab.title = detail;
    }
    tab.loading = false;
    tab.loadFailure = null;
    publishState(tabId, tab);
  };
  electrobunEventEmitter.on(`did-navigate-${id}`, onNavigate);
  electrobunEventEmitter.on(`did-navigate-in-page-${id}`, onNavigate);
  electrobunEventEmitter.on(`will-navigate-${id}`, (event: { data?: { detail?: unknown } }) => {
    const detail = event.data?.detail;
    if (typeof detail === "string" && detail.length > 0) {
      tab.url = detail;
    }
    tab.loading = true;
    tab.loadFailure = null;
    publishState(tabId, tab);
  });
  electrobunEventEmitter.on(`load-failed-${id}`, (event: { data?: { detail?: unknown } }) => {
    const detail = event.data?.detail;
    const url = typeof detail === "string" && detail.length > 0 ? detail : tab.url;
    tab.loading = false;
    // webkit's native wrapper receives the GError but currently forwards only
    // the URI; keep the contract shape without inventing a platform code.
    tab.loadFailure = { code: 0, description: "The page failed to load.", url };
    publishState(tabId, tab);
  });
  electrobunEventEmitter.on(`new-window-open-${id}`, (event: { data?: { detail?: unknown } }) => {
    const detail = event.data?.detail;
    const link =
      typeof detail === "object" && detail !== null
        ? (detail as { url?: unknown; isCmdClick?: unknown })
        : null;
    if (typeof link?.url !== "string" || link.url.length === 0) return;
    emitBridgeEvent("preview-open-link", {
      tabId,
      url: link.url,
      background: link.isCmdClick === true,
    });
  });
  electrobunEventEmitter.on(`host-message-${id}`, (event: { data?: { detail?: unknown } }) => {
    const detail = event.data?.detail;
    const message =
      typeof detail === "object" && detail !== null
        ? (detail as {
            type?: unknown;
            title?: unknown;
            query?: unknown;
            matches?: unknown;
            x?: unknown;
            y?: unknown;
            button?: unknown;
          })
        : null;
    if (message?.type === "t3-preview-title") {
      const title = typeof message.title === "string" ? message.title : "";
      if (title.length > 0 && tab.title !== title) {
        tab.title = title;
        publishState(tabId, tab);
      }
      return;
    }
    if (message?.type === "t3-preview-find-count") {
      if (message.query !== tab.findQuery) return;
      const matches =
        typeof message.matches === "number" && Number.isFinite(message.matches)
          ? Math.max(0, Math.floor(message.matches))
          : 0;
      if (matches === 0) {
        tab.findActive = 0;
      } else if (tab.findActive === 0) {
        tab.findActive = 1;
      } else if (tab.findForward) {
        tab.findActive = (tab.findActive % matches) + 1;
      } else {
        tab.findActive = ((tab.findActive - 2 + matches) % matches) + 1;
      }
      emitBridgeEvent("preview-find-result", {
        tabId,
        activeMatchOrdinal: tab.findActive,
        matches,
      });
      return;
    }
    if (message?.type !== "t3-preview-pointer-down") return;
    emitBridgeEvent("preview-guest-pointer-down", {
      tabId,
      x: typeof message.x === "number" ? message.x : 0,
      y: typeof message.y === "number" ? message.y : 0,
      button: typeof message.button === "number" ? message.button : 0,
    });
  });
};
