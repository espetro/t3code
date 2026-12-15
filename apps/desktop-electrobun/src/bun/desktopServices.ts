// OS-integration bridge services built on electrobun's own host APIs:
// file dialogs and clipboard. Semantics mirror the Electron implementations.

import { Utils, Dock } from "electrobun/main";
import * as fs from "node:fs";
import { registerBridgeMethods } from "./rpcDispatcher.ts";

registerBridgeMethods({
  pickFolder: async (params) => {
    const options = (params ?? {}) as { initialPath?: string | null };
    const paths = await Utils.openFileDialog({
      startingFolder: options.initialPath ?? "~/",
      canChooseFiles: false,
      canChooseDirectory: true,
      allowsMultipleSelection: false,
    });
    return paths[0] ?? null;
  },
  pickProjectFavicon: async (params) => {
    const paths = await Utils.openFileDialog({
      startingFolder: typeof params === "string" ? params : "~/",
      allowedFileTypes: "png,ico,icns,svg,webp",
      canChooseFiles: true,
      canChooseDirectory: false,
      allowsMultipleSelection: false,
    });
    return paths[0] ?? null;
  },
  pickThemeFiles: async () => {
    const paths = await Utils.openFileDialog({
      allowedFileTypes: "css,t3theme,json",
      canChooseFiles: true,
      canChooseDirectory: false,
      allowsMultipleSelection: true,
    });
    if (paths.length === 0) return null;
    // the contract wants contents, not paths: the renderer never touches the
    // filesystem directly
    return paths.map((filePath) => {
      const text = fs.readFileSync(filePath, "utf8");
      return {
        name: filePath.split("/").pop() ?? filePath,
        size: Buffer.byteLength(text),
        text,
      };
    });
  },
});

// Batch: badge, media-read, zoom. Badge maps to the dock where the platform
// has one (macOS) and is an honest no-op elsewhere — linux launcher badges
// are desktop-environment-specific and electrobun exposes no API for them.

registerBridgeMethods({
  setNotificationBadge: (params) => {
    const badge = params as { count?: number } | null;
    if (process.platform === "darwin") {
      const count = badge?.count ?? 0;
      Dock.setBadge(count > 0 ? String(count) : "");
    }
  },
  // readMedia proxies media bytes through the shell because the webview's
  // own fetch is constrained by the page origin; the shell has no such
  // boundary. Mirrors the Electron implementation's shape exactly.
  readMedia: async (params) => {
    if (typeof params !== "string" || params.length === 0) return null;
    try {
      const response = await fetch(params);
      const data = new Uint8Array(await response.arrayBuffer());
      return {
        status: response.status,
        mimeType: response.headers.get("content-type") ?? "application/octet-stream",
        data: Buffer.from(data).toString("base64"),
      };
    } catch {
      return null;
    }
  },
  writeClipboardPng: (params) => {
    if (typeof params !== "string" || params.length === 0) {
      throw new Error("writeClipboardPng expects base64 PNG data");
    }
    Utils.clipboardWriteImage(new Uint8Array(Buffer.from(params, "base64")));
  },
});
