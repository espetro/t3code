#!/usr/bin/env node
/** Build the lean scriptc entry and the compatibility-server bundle beside it. */
// oxlint-disable effecttsgo/node-builtin-import -- Host-side scriptc driver.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const serverDir = NodePath.resolve(NodeURL.fileURLToPath(new URL("..", import.meta.url)));
const srcDir = NodePath.join(serverDir, "src");
const repoRoot = NodePath.resolve(serverDir, "../..");
const distDir = NodePath.join(serverDir, "dist");
const entry = NodePath.join(srcDir, "binScriptc.ts");
const out = process.env.SCRIPTC_OUT ?? NodePath.join(distDir, "t3");

const run = (command: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) => {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd: serverDir,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${String(result.status)}`);
  }
};

const vpBin = NodeFS.existsSync(NodePath.join(repoRoot, "node_modules", ".bin", "vp"))
  ? NodePath.join(repoRoot, "node_modules", ".bin", "vp")
  : "vp";

// The lazy compatibility server is the ordinary bundled server. Remove only
// top-level pack outputs so the island binary, native workers, libnode packs,
// and lazy dependency payload survive rebuilding this lean entry.
NodeFS.mkdirSync(distDir, { recursive: true });
for (const entry of NodeFS.readdirSync(distDir)) {
  if (entry.endsWith(".mjs") || entry.endsWith(".mjs.map")) {
    NodeFS.rmSync(NodePath.join(distDir, entry), { force: true });
  }
}
run(vpBin, ["pack"], { T3_PACK_CLEAN: "0" });

run(
  "scriptc",
  [
    "build",
    entry,
    `--optimization=${process.env.SCRIPTC_OPTIMIZATION ?? "release"}`,
    "--npm-static",
    "@cutils/sqlite",
    "--ffi",
    process.env.SCRIPTC_FFI_JSON ??
      NodePath.join(serverDir, "node_modules", "@cutils", "sqlite", "ffi.json"),
    ...(process.env.SCRIPTC_LIBNODE_BESIDE === "1" ? ["--libnode=beside"] : []),
    "-o",
    out,
  ],
  {
    SCRIPTC_LIBNODE:
      process.env.SCRIPTC_LIBNODE ??
      NodePath.join(
        NodePath.dirname(process.execPath),
        "..",
        "lib",
        "node_modules",
        "@scriptc",
        "libnode-linux-x64-gnu",
      ),
  },
);

const size = NodeFS.statSync(out).size;
process.stdout.write(`scriptc binary: ${out} (${String(size)} bytes)\n`);
