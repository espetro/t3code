import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUrl from "node:url";

import type { ElectrobunConfig } from "electrobun";

const root = NodePath.dirname(NodeUrl.fileURLToPath(import.meta.url));
const copy: Record<string, string> = {
  "../server/dist/t3-island": "bin/t3-island",
  "../server/dist/island-deps": "bin/island-deps",
  "../server/dist/t3-island.libnode": "bin/t3-island.libnode",
  "../server/dist/acp-mcp-call-worker-native": "bin/acp-mcp-call-worker-native",
  "../server/dist/claude-history-worker-native": "bin/claude-history-worker-native",
  "../server/dist/document-text-worker-native": "bin/document-text-worker-native",
  "../server/dist/managed-chatgpt-token-worker-native": "bin/managed-chatgpt-token-worker-native",
  "../server/dist/peer-name-lookup-worker-native": "bin/peer-name-lookup-worker-native",
  "../server/dist/process-launcher-worker-native": "bin/process-launcher-worker-native",
  "../server/dist/remove-worktree-contents-worker-native":
    "bin/remove-worktree-contents-worker-native",
  "dist-preload/bridge.js": "bin/bridge-preload.js",
};
if (NodeFS.existsSync(NodePath.join(root, "../server/dist/ptylib-sidecar"))) {
  copy["../server/dist/ptylib-sidecar"] = "bin/ptylib-sidecar";
}

export default {
  app: {
    name: "T3 Code",
    identifier: "ai.t3code.app",
    version: "0.1.16",
  },
  release: {
    // GitHub's latest/download alias is a stable channel-bucket URL that always
    // redirects to the newest published release assets.
    baseUrl: "https://github.com/espetro/t3code/releases/latest/download",
  },
  build: {
    mainProcess: "bun",
    bun: {
      entrypoint: "src/bun/index.ts",
    },
    copy,
    mac: { bundleCEF: false },
    linux: { bundleCEF: false },
    win: { bundleCEF: false },
  },
} satisfies ElectrobunConfig;
