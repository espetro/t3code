// OS-integration bridge services built on electrobun's own host APIs:
// file dialogs and clipboard. Semantics mirror the Electron implementations.

import { Utils, Dock, Session } from "electrobun/main";
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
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


// Linux has no macOS privacy-permission surface, WSL path translation, or
// Chromium utility audio service. Answer those probes honestly instead of
// failing loud; editor discovery is a real PATH probe for the remote-capable
// editors the contract knows about.
const REMOTE_EDITOR_COMMANDS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["cursor", ["cursor"]],
  ["vscode", ["code"]],
  ["vscode-insiders", ["code-insiders"]],
  ["vscodium", ["codium"]],
  ["zed", ["zeditor", "zed"]],
  ["idea", ["idea"]],
  ["aqua", ["aqua"]],
  ["clion", ["clion"]],
  ["datagrip", ["datagrip"]],
  ["dataspell", ["dataspell"]],
  ["goland", ["goland"]],
  ["phpstorm", ["phpstorm"]],
  ["pycharm", ["pycharm"]],
  ["rider", ["rider"]],
  ["rubymine", ["rubymine"]],
  ["rustrover", ["rustrover"]],
  ["webstorm", ["webstorm"]],
];

const commandAvailable = (command: string) =>
  spawnSync("which", [command], { stdio: "ignore" }).status === 0;

registerBridgeMethods({
  getDatabaseMigrationProgress: () => null,
  restartAudioService: () => false,
  checkSystemPermission: () => false,
  openSystemSettings: () => false,
  toLocalBackendPath: (params) => {
    const input = params as { backendId?: unknown; path?: unknown };
    return typeof input?.path === "string" && input.path.length > 0 ? input.path : null;
  },
  probeRemoteEditors: () =>
    REMOTE_EDITOR_COMMANDS.flatMap(([id, commands]) =>
      commands.some(commandAvailable) ? [id] : [],
    ),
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
    if (typeof params !== "string" || params.length === 0 || !/^https?:/i.test(params)) return null;
    const maxBytes = 256 * 1024 * 1024;
    try {
      const cookies = Session.defaultSession.cookies.get({ url: params });
      const cookieHeader = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
      const response = await fetch(params, {
        headers: cookieHeader.length > 0 ? { cookie: cookieHeader } : undefined,
      });
      const mimeType = response.headers.get("content-type") ?? "";
      const empty = () => ({ status: response.status, mimeType, data: "" });
      if (!response.ok || !response.body) return empty();
      const declared = Number(response.headers.get("content-length") ?? "");
      if (declared > maxBytes) return { status: 413, mimeType, data: "" };
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { status: 413, mimeType, data: "" };
        }
        chunks.push(value);
      }
      const data = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        data.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return {
        status: response.status,
        mimeType,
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
