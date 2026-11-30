#!/usr/bin/env node
/** Build the lean scriptc entry and the compatibility-server bundle beside it. */
// @effect-diagnostics nodeBuiltinImport:off -- Host-side scriptc driver.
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

// The lazy compatibility server is the ordinary bundled server. Keeping it beside
// `dist/t3` makes the POC runnable in this checkout; embedding it is a follow-up.
run(vpBin, ["pack"]);

for (const copy of [
  ["playwrightSidecar.ts", "playwright-sidecar.ts", NodePath.join(srcDir, "preview")],
  ["cursorSdkWorker.ts", "cursor-sdk-worker.ts", NodePath.join(srcDir, "provider")],
] as const) {
  NodeFS.copyFileSync(NodePath.join(copy[2], copy[0]), NodePath.join(distDir, copy[1]));
}
for (const name of ["nodeSqliteQueryWorker.cjs", "nodeSqliteCheckpointWorker.cjs"]) {
  NodeFS.copyFileSync(
    NodePath.join(repoRoot, "packages", "shared", "src", name),
    NodePath.join(distDir, name),
  );
}

run(
  "scriptc",
  [
    "build",
    entry,
    `--optimization=${process.env.SCRIPTC_OPTIMIZATION ?? "release"}`,
    "--npm-static",
    "@cutils/sqlite",
    "--ffi",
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
