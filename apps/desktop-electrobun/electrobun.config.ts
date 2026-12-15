import type { ElectrobunConfig } from "electrobun";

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
    copy: {
      "../server/dist/t3-island": "bin/t3-island",
      "../server/dist/island-deps": "bin/island-deps",
      "../server/dist/t3-island.libnode": "bin/t3-island.libnode",
      "../server/dist/claude-history-worker-native": "bin/claude-history-worker-native",
      "../server/dist/ptylib-sidecar": "bin/ptylib-sidecar",
      "dist-preload/bridge.js": "bin/bridge-preload.js",
    },
    mac: { bundleCEF: false },
    linux: { bundleCEF: false },
    win: { bundleCEF: false },
  },
} satisfies ElectrobunConfig;
