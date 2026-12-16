// Bundles the preload bridge into a single self-contained JS file. The
// electrobun preload window-option takes inline JavaScript (passed as a
// data: URL), so everything — including the Electroview client — must be in
// one artifact. `electrobun/view` resolves against the hutch devkit, which
// is the real electrobun package source.
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import * as url from "node:url";

const root = path.resolve(url.fileURLToPath(new URL("..", import.meta.url)));
const devkit = path.join(root, ".hutch", "devkit");
const out = path.join(root, "dist-preload", "bridge.js");

const bun =
  process.env.T3_BUN_BIN ?? path.join(root, "build", "dev-linux-x64", "T3Code-dev", "bin", "bun");

// The npm `electrobun` package is a CLI bootstrap whose `./*` export shadows
// the real SDK entrypoints, and bun's `--alias` does not rewrite subpath
// specifiers — so the devkit (which IS the electrobun package source) has to
// sit at node_modules/electrobun for the duration of the bundle. Swapped
// back in the finally even when the build fails.
import * as fs from "node:fs";
const nmElectrobun = path.join(root, "node_modules", "electrobun");
const swapBackup = `${nmElectrobun}.preload-backup`;
fs.rmSync(swapBackup, { recursive: true, force: true });
fs.renameSync(nmElectrobun, swapBackup);
fs.symlinkSync(devkit, nmElectrobun);
const restore = () => {
  fs.rmSync(nmElectrobun, { recursive: true, force: true });
  fs.renameSync(swapBackup, nmElectrobun);
};

let result;
try {
  result = spawnSync(
    bun,
    [
      "build",
      path.join(root, "src", "preload", "bridge.ts"),
      "--target=browser",
      "--format=iife",
      `--alias=electrobun=${devkit}`,
      "--outfile",
      out,
    ],
    { stdio: "inherit" },
  );
} finally {
  restore();
}
if (result.status !== 0) process.exit(result.status ?? 1);
console.log(`preload bundle written: ${out}`);
