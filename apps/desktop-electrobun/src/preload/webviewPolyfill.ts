// <webview> element polyfill for the preview panel. Webkit has no webview
// tag, so the shell owns real BrowserViews and this module mirrors them:
// it watches the DOM for <webview> elements, derives the tab id from the
// enclosing [data-preview-viewport] container, reports attach/detach and
// geometry to the shell, and synthesizes the handful of element-level APIs
// and events the webapp consumes (getWebContentsId, dom-ready, focus,
// did-attach). Navigation itself never goes through the element in the
// webapp — it uses desktopBridge.preview.* — so no API surface beyond that
// is emulated.

type BridgeRequest = (method: string, params: unknown) => Promise<unknown>;
type Subscribe = (event: string, listener: (payload: never) => void) => () => void;

interface AttachResult {
  webContentsId: number;
}

const trackedElements = new WeakSet<Element>();
const elementsByTabId = new Map<string, Element>();

const tabIdFor = (el: Element): string | null => {
  const container = el.closest("[data-preview-viewport]");
  return container === null ? null : container.getAttribute("data-preview-viewport");
};

const rectFor = (el: Element) => {
  const rect = el.getBoundingClientRect();
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.max(1, Math.round(rect.width)),
    height: Math.max(1, Math.round(rect.height)),
  };
};

export const installWebviewPolyfill = (bridgeRequest: BridgeRequest, subscribe: Subscribe) => {
  // Unknown elements are inline in WebKit; Chromium's <webview> is a replaced
  // element where width and height apply. Preserve that layout behavior or
  // the shell mirrors a 1×1 view.
  const style = document.createElement("style");
  style.textContent = "webview{display:block;object-fit:contain}";
  document.documentElement.appendChild(style);
  const attach = async (el: Element) => {
    if (trackedElements.has(el)) return;
    const tabId = tabIdFor(el);
    const partition = el.getAttribute("partition");
    // The desktop config resolves asynchronously after the element first
    // renders. Attaching before its partition arrives would pin the guest to
    // the default session forever, losing the environment's cookies/proxying.
    if (tabId === null || partition === null || partition.length === 0) return;
    trackedElements.add(el);
    elementsByTabId.set(tabId, el);
    const url = el.getAttribute("src");
    try {
      const result = (await bridgeRequest("previewAttach", {
        tabId,
        rect: rectFor(el),
        url,
        partition,
      })) as AttachResult;
      const target = el as unknown as Record<string, unknown>;
      target.getWebContentsId = () => result.webContentsId;
      el.dispatchEvent(new Event("did-attach"));
      // dom-ready tracks shell-side load completion approximately: the shell
      // creates the view with the URL already loading, so first paint in the
      // guest typically lands before the host finishes its own attach work.
      // Emitting on the next frame is the closest honest approximation
      // without shell load events wired.
      requestAnimationFrame(() => el.dispatchEvent(new Event("dom-ready")));
      observe(el, tabId);
    } catch (error) {
      trackedElements.delete(el);
      console.error("[t3-bridge] previewAttach failed", error);
    }
  };

  const observe = (el: Element, tabId: string) => {
    let lastRect = rectFor(el);
    const push = () => {
      if (!el.isConnected) {
        elementsByTabId.delete(tabId);
        void bridgeRequest("previewDetach", { tabId });
        observer.disconnect();
        return;
      }
      const rect = rectFor(el);
      if (
        rect.x !== lastRect.x ||
        rect.y !== lastRect.y ||
        rect.width !== lastRect.width ||
        rect.height !== lastRect.height
      ) {
        lastRect = rect;
        void bridgeRequest("previewGeometry", { tabId, rect });
      }
    };
    const observer = new ResizeObserver(push);
    observer.observe(el);
    // scrolling anywhere up the ancestor chain moves the element in window
    // coordinates; capture-phase listening catches every scroller.
    window.addEventListener("scroll", push, true);
    window.addEventListener("resize", push);
    el.addEventListener("pointerdown", () => el.dispatchEvent(new Event("focus")));
    // periodic reconcile covers transforms/animations observers miss
    const interval = setInterval(() => {
      if (!el.isConnected) {
        clearInterval(interval);
        return;
      }
      push();
    }, 500);
  };

  subscribe("preview-guest-pointer-down", ((payload: { tabId?: unknown }) => {
    if (typeof payload?.tabId !== "string") return;
    const el = elementsByTabId.get(payload.tabId);
    if (el === undefined) return;
    const event = new Event("ipc-message");
    Object.defineProperty(event, "channel", { value: "preview:pointer-down" });
    el.dispatchEvent(event);
  }) as (payload: never) => void);

  const scan = () => {
    for (const el of document.querySelectorAll("webview")) {
      void attach(el);
    }
  };

  const mutationObserver = new MutationObserver(scan);
  mutationObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src"],
  });
  scan();
  console.log("[t3-bridge] webview polyfill installed");
};
