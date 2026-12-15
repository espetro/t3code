// Main-window bridge services. Electrobun exposes ordinary window operations
// directly; fullscreen state has no native event on linux, so the shell polls
// it and publishes changes in the shape the Electron bridge emits.
import { Utils, type BrowserWindow } from "electrobun/main";
import { emitBridgeEvent, registerBridgeMethods } from "./rpcDispatcher.ts";

let mainWindow: BrowserWindow | null = null;
let fullscreen = false;

export const revealMainWindow = () => {
  if (mainWindow === null) return;
  mainWindow.show();
  mainWindow.activate();
};



export const mainWindowFrame = () => mainWindow?.getFrame() ?? null;

export const navigateMainWindow = (url: string) => {
  if (mainWindow === null) return;
  mainWindow.webview.loadURL(url);
  revealMainWindow();
};

export const setMainWindow = (window: BrowserWindow) => {
  mainWindow = window;
  fullscreen = window.isFullScreen();
  setInterval(() => {
    if (mainWindow === null) return;
    const next = mainWindow.isFullScreen();
    if (next !== fullscreen) {
      fullscreen = next;
      emitBridgeEvent("window-fullscreen-state", next);
    }
  }, 1000).unref();
};

registerBridgeMethods({
  revealWindow: () => {
    revealMainWindow();
  },
  pasteAsText: (params) => {
    // Thread pop-outs are not implemented yet; pasting into the main window
    // covers the ordinary composer flow. WebKit cannot synthesize a trusted
    // paste, so insert clipboard text into the focused editable directly.
    if (params !== undefined) throw new Error("thread pop-out paste is not implemented");
    if (mainWindow === null) return;
    const text = Utils.clipboardReadText();
    if (text === null || text.length === 0) return;
    const encoded = JSON.stringify(text);
    mainWindow.webview.executeJavascript(`(() => {
      const text = ${encoded};
      const active = document.activeElement;
      if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
        const start = active.selectionStart ?? active.value.length;
        const end = active.selectionEnd ?? start;
        active.value = active.value.slice(0, start) + text + active.value.slice(end);
        active.selectionStart = active.selectionEnd = start + text.length;
        active.dispatchEvent(new Event("input", { bubbles: true }));
        return;
      }
      if (active instanceof HTMLElement && active.isContentEditable) {
        document.execCommand("insertText", false, text);
      }
    })()`);
  },
});
