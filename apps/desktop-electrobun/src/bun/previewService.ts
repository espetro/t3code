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
import { ffi } from "../../.hutch/devkit/api/sdks/main/proc/native.ts";
import { registerBridgeMethods, emitBridgeEvent } from "./rpcDispatcher.ts";

interface PreviewTab {
  view: BrowserView;
  webContentsId: number;
  url: string;
  title: string;
  loading: boolean;
  zoomFactor: number;
  shown: boolean;
  rect: { x: number; y: number; width: number; height: number };
  audioMuted: boolean;
}

const tabs = new Map<string, PreviewTab>();
let nextWebContentsId = 1000;
let hostWindowId: number | null = null;
let hostWebviewId: number | null = null;

export const previewTabCount = () => tabs.size;

export const setPreviewHost = (windowId: number, webviewId: number) => {
  hostWindowId = windowId;
  hostWebviewId = webviewId;
};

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

const createView = (tabId: string, rect: PreviewTab["rect"], url: string | null): PreviewTab => {
  if (hostWindowId === null) throw new Error("preview host window not registered");
  const view = new BrowserView({
    url: url ?? "about:blank",
    frame: { ...rect },
    windowId: hostWindowId,
    hostWebviewId,
    autoResize: false,
    sandbox: false,
  } as ConstructorParameters<typeof BrowserView>[0]);
  const tab: PreviewTab = {
    view,
    webContentsId: nextWebContentsId++,
    url: url ?? "about:blank",
    title: url ?? "",
    loading: url !== null && url !== "about:blank",
    zoomFactor: 1,
    shown: true,
    rect: { ...rect },
    audioMuted: false,
  };
  tabs.set(tabId, tab);
  wireTabEvents(tabId, tab);
  return tab;
};

// Internal shell methods driven by the preload <webview> polyfill. They sit
// behind the same dispatcher but are not part of the upstream parity surface.
registerBridgeMethods({
  previewAttach: (params) => {
    const { tabId, rect, url } = params as {
      tabId: string;
      rect: PreviewTab["rect"];
      url: string | null;
    };
    const existing = tabs.get(tabId);
    if (existing !== undefined) {
      existing.rect = { ...rect };
      applyRect(existing);
      return { webContentsId: existing.webContentsId };
    }
    console.error(`[shell] previewAttach ${tabId}`);
    const tab = createView(tabId, rect, url);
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
    const [tabId, text, options] = params as [string, string, { forward?: boolean } | undefined];
    const tab = requireTab(tabId);
    tab.view.findInPage(text, { forward: options?.forward ?? true });
    return null;
  },
  "preview.stopFindInPage": (params) => {
    const tab = requireTab(params);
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
      "document.querySelectorAll('video,audio').forEach(function(m){m.muted=" + String(muted) + "})",
    );
    return null;
  },
  "preview.setColorScheme": () => null,
  "preview.setAnnotationTheme": () => null,
  "preview.setAnnotationSendEnabled": () => null,
});

// Navigation events from child webviews flow through electrobun's event
// emitter keyed by webview id; republished as contract-shaped
// DesktopPreviewTabState bridge events so the preview chrome (URL bar,
// loading spinner, back/forward enablement) stays in sync. Title and favicon
// events don't exist in electrobun's webview event set — the title falls
// back to the URL, matching what the chrome renders for titleless pages.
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
  const navStatus = tab.loading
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
    publishState(tabId, tab);
  });
};
