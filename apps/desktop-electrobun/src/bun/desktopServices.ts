// OS-integration bridge services built on electrobun's own host APIs:
// file dialogs and clipboard. Semantics mirror the Electron implementations.

import { Utils } from "electrobun/main";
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
