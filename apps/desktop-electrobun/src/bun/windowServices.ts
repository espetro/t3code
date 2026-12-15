// Main-window bridge services. Electrobun exposes ordinary window operations
// directly; fullscreen state has no native event on linux, so the shell polls
// it and publishes changes in the shape the Electron bridge emits.
import type { BrowserWindow } from "electrobun/main";
import { emitBridgeEvent, registerBridgeMethods } from "./rpcDispatcher.ts";

let mainWindow: BrowserWindow | null = null;
let fullscreen = false;

export const revealMainWindow = () => {
  if (mainWindow === null) return;
  mainWindow.show();
  mainWindow.activate();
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
    if (mainWindow === null) return;
    mainWindow.show();
    mainWindow.activate();
  },
});
