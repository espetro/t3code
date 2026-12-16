// First service batch for the bridge: the OS-level methods whose Electron
// implementations are thin shell calls with no window state behind them.
// These are the honest ports — same semantics as the Electron versions,
// different host API.

import { spawn } from "node:child_process";
import { registerBridgeMethods } from "./rpcDispatcher.ts";

export const openExternal = (url: string) =>
  new Promise<void>((resolve, reject) => {
    // xdg-open is the linux equivalent of Electron shell.openExternal; on
    // other platforms the port picks the host opener the same way.
    const opener =
      process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
    const child = spawn(opener, [url], {
      stdio: "ignore",
      detached: true,
      shell: process.platform === "win32",
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${opener} exited with code ${code}`));
    });
    child.unref();
  });

registerBridgeMethods({
  openExternal: async (params) => {
    if (typeof params !== "string" || params.length === 0) {
      throw new Error("openExternal expects a url string");
    }
    // the contract result is boolean — the Electron version reports whether
    // the shell accepted the open
    try {
      await openExternal(params);
      return true;
    } catch {
      return false;
    }
  },
  // electrobun windows have no native chrome to re-theme — the web content
  // owns dark/light through CSS — so the port is accept-and-persist; the
  // shell-side visual outcome is identical either way.
  setTheme: () => {},
});
