// Build the full server as a scriptc binary running in an embedded Node island.
// The vp-pack bundle is shaped as an npm package and imported dynamically; literal
// requires embed its native externals. The bundle's import.meta.main gate is stripped
// because the island imports it as a library.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const serverDir = NodePath.resolve(NodeURL.fileURLToPath(new URL("..", import.meta.url)));
const repoRoot = NodePath.resolve(serverDir, "../..");
const distDir = NodePath.join(serverDir, "dist");
const stageDir = NodePath.join(serverDir, ".scriptc-island");
const out = process.env.SCRIPTC_OUT ?? NodePath.join(distDir, "t3-island");

const run = (command, args, env = {}) => {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd: serverDir,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status}`);
};

const vpBin = NodeFS.existsSync(NodePath.join(repoRoot, "node_modules", ".bin", "vp"))
  ? NodePath.join(repoRoot, "node_modules", ".bin", "vp")
  : "vp";

// 1. pack the server bundle (inlining undici for the island). vp pack
// rebuilds dist wholesale, so preserve the externally produced native pty
// sidecar across the pack and restore it immediately afterwards.
const sidecarPath = NodePath.join(distDir, "ptylib-sidecar");
const preservedSidecarPath = NodePath.join(serverDir, ".scriptc-island-ptylib-sidecar");
const hasSidecar = NodeFS.existsSync(sidecarPath);
if (hasSidecar) NodeFS.copyFileSync(sidecarPath, preservedSidecarPath);
run(vpBin, ["pack"], { T3_PACK_INLINE_UNDICI: "1" });
if (hasSidecar) {
  NodeFS.copyFileSync(preservedSidecarPath, sidecarPath);
  NodeFS.rmSync(preservedSidecarPath, { force: true });
}

// 2. shape the island package tree
const pkgDir = NodePath.join(stageDir, "node_modules", "t3-server");
NodeFS.rmSync(stageDir, { recursive: true, force: true });
NodeFS.mkdirSync(pkgDir, { recursive: true });
for (const file of NodeFS.readdirSync(distDir)) {
  if (file.endsWith(".mjs"))
    NodeFS.copyFileSync(NodePath.join(distDir, file), NodePath.join(pkgDir, file));
}
NodeFS.writeFileSync(
  NodePath.join(pkgDir, "package.json"),
  JSON.stringify({ name: "t3-server", version: "0.0.0", main: "bin.mjs", type: "module" }),
);

// strip the self-execute gate: the bundle runs the CLI only when it is the
// main module, which inside the island it never is
const binPath = NodePath.join(pkgDir, "bin.mjs");
let bin = NodeFS.readFileSync(binPath, "utf8");
const gate =
  "isEntrypoint({moduleUrl:import.meta.url,entryPath:process.argv[1],runtimeMain:import.meta.main})";
if (!bin.includes(gate))
  throw new Error("bin.mjs entrypoint gate shape changed — update the patch");
bin = bin.replace(gate, "true/*island:always-run*/");
NodeFS.writeFileSync(binPath, bin);

// 3. copy the external packages the bundle loads from disk, resolving them
// through the server's own node_modules (pnpm symlinks)
const EMBED_PACKAGES = [
  "@ff-labs/fff-node",
  "ffi-rs",
  "koffi",
  "@koromix/koffi-linux-x64",
  "node-pty",
];
const serverNodeModules = NodePath.join(serverDir, "node_modules");
// Platform packages are transitive (koffi ships them per-platform); resolve
// through the pnpm store when the hoist does not link them at the top level.
const resolvePackageDir = (name) => {
  const direct = NodePath.join(serverNodeModules, name);
  if (NodeFS.existsSync(direct)) return direct;
  const encoded = name.startsWith("@") ? name.replace("/", "+") : name;
  const store = NodePath.join(repoRoot, "node_modules", ".pnpm");
  const candidates = NodeFS.readdirSync(store)
    .filter((entry) => entry.startsWith(`${encoded}@`))
    .sort();
  for (const candidate of candidates) {
    const resolved = NodePath.join(store, candidate, "node_modules", name);
    if (NodeFS.existsSync(resolved)) return resolved;
  }
  return undefined;
};
// The stage and the entry need the full dependency closure of the embedded
// externals: transitive platform packages (@yuuang/ffi-rs-linux-x64-gnu and
// friends) are what the runtime require chain actually resolves, and only
// literal requires in the entry get embedded into the extraction.
const closureNames = [];
const walkClosure = (name, seen) => {
  if (seen.has(name)) return;
  seen.add(name);
  const src = resolvePackageDir(name);
  if (src === undefined) {
    console.warn(`skip ${name}: not resolvable`);
    return;
  }
  closureNames.push(name);
  let manifest = {};
  try {
    manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(src, "package.json"), "utf8"));
  } catch {
    return;
  }
  // optionalDependencies count: platform packages are installed for the host
  // only, so the closure ships exactly the platforms this binary can use.
  for (const dep of Object.keys({
    ...manifest.dependencies,
    ...manifest.optionalDependencies,
  })) {
    walkClosure(dep, seen);
  }
};
const closureSeen = new Set();
for (const name of EMBED_PACKAGES) walkClosure(name, closureSeen);

for (const name of closureNames) {
  const src = resolvePackageDir(name);
  if (src === undefined) continue;
  const dest = NodePath.join(stageDir, "node_modules", name);
  // never copy a symlink verbatim: writes through it land in the pnpm store
  NodeFS.rmSync(dest, { recursive: true, force: true });
  NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
  NodeFS.cpSync(NodeFS.realpathSync(src), dest, { recursive: true, verbatimSymlinks: false });
}

// This build targets linux-x64. node-pty ships every prebuild plus ~20MB of
// Windows PDB debug symbols; embedding the whole package would carry all of
// them into the linux artifact even though the runtime loader never probes
// those directories.
const nodePtyPrebuilds = NodePath.join(stageDir, "node_modules", "node-pty", "prebuilds");
if (NodeFS.existsSync(nodePtyPrebuilds)) {
  for (const entry of NodeFS.readdirSync(nodePtyPrebuilds)) {
    if (entry !== "linux-x64") {
      NodeFS.rmSync(NodePath.join(nodePtyPrebuilds, entry), { recursive: true, force: true });
    }
  }
}

// 4. the entry: literal requires force closure packages into the island extraction;
// their execution is irrelevant, hence the try/catch. undici and the web client ship
// in island-deps/ beside the binary and are provisioned or served by server code.
// Binary-only packages embed through their package.json subpath instead.
const requireTargetOf = (name) => {
  const src = resolvePackageDir(name);
  if (src === undefined) return name;
  try {
    const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(src, "package.json"), "utf8"));
    const main = typeof manifest.main === "string" ? manifest.main : "index.js";
    if (/\.(node|so|dylib|dll)$/.test(main)) return `${name}/package.json`;
  } catch {
    // fall through to the bare require
  }
  return name;
};
const requires = closureNames
  .map((name) => `require(${JSON.stringify(requireTargetOf(name))});`)
  .join("\n");
NodeFS.writeFileSync(
  NodePath.join(stageDir, "entry.cjs"),
  `${requires}
import("t3-server").catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
`,
);

// ship the web client beside the binary when a dist is available:
// T3CODE_CLIENT_DIST points at a built client directory (the release workflow
// downloads the client-dist artifact); without it the binary still boots and
// serves the API, just not the web UI.
const clientDist = process.env.T3CODE_CLIENT_DIST;
if (
  clientDist !== undefined &&
  clientDist.length > 0 &&
  NodeFS.existsSync(NodePath.join(clientDist, "index.html"))
) {
  const clientOut = NodePath.join(serverDir, "dist", "island-deps", "client");
  NodeFS.rmSync(clientOut, { recursive: true, force: true });
  NodeFS.mkdirSync(clientOut, { recursive: true });
  NodeFS.cpSync(clientDist, clientOut, { recursive: true, verbatimSymlinks: false });
  // sourcemaps are a third of the payload and never served in production
  const stripMaps = (dir) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) stripMaps(full);
      else if (entry.name.endsWith(".map")) NodeFS.rmSync(full, { force: true });
    }
  };
  stripMaps(clientOut);
}

// ship undici beside the binary for the island runtime provisioning fallback
const undiciSrc = resolvePackageDir("undici");
if (undiciSrc !== undefined) {
  const undiciOut = NodePath.join(serverDir, "dist", "island-deps", "undici");
  NodeFS.rmSync(undiciOut, { recursive: true, force: true });
  NodeFS.mkdirSync(NodePath.dirname(undiciOut), { recursive: true });
  NodeFS.cpSync(NodeFS.realpathSync(undiciSrc), undiciOut, {
    recursive: true,
    verbatimSymlinks: false,
  });
}
NodeFS.writeFileSync(
  NodePath.join(stageDir, "tsconfig.json"),
  JSON.stringify({
    compilerOptions: {
      strict: true,
      noImplicitOverride: false,
      target: "es2022",
      module: "commonjs",
      checkJs: true,
      allowJs: true,
    },
    include: ["entry.cjs"],
  }),
);

// 5. compile
const scriptcCli =
  process.env.SCRIPTC_CLI ?? "/home/ubuntu/repos/scriptc-develop/packages/cli/dist/main.js";
run(
  process.execPath,
  [
    scriptcCli,
    "build",
    NodePath.join(stageDir, "entry.cjs"),
    `--optimization=${process.env.SCRIPTC_OPTIMIZATION ?? "dev"}`,
    // Record the pack relative to the executable without selecting the
    // compiler's beside module layout: the modules stay embedded and extract
    // once per content hash instead of hashing on every start.
    `--libnode=${process.env.SCRIPTC_LIBNODE_RECORD ?? `$ORIGIN/${NodePath.basename(out)}.libnode`}`,
    "-o",
    out,
  ],
  {
    SCRIPTC_LIBNODE:
      process.env.SCRIPTC_LIBNODE ??
      `${process.env.HOME}/.nvm/versions/node/v24.22.2/lib/node_modules/@scriptc/libnode-linux-x64-gnu`,
  },
);
const libnodeRecord =
  process.env.SCRIPTC_LIBNODE_RECORD ?? `$ORIGIN/${NodePath.basename(out)}.libnode`;
if (libnodeRecord.startsWith("$ORIGIN/")) {
  const libnodeSource =
    process.env.SCRIPTC_LIBNODE ??
    `${process.env.HOME}/.nvm/versions/node/v24.22.2/lib/node_modules/@scriptc/libnode-linux-x64-gnu`;
  const libnodeOut = `${out}.libnode`;
  NodeFS.rmSync(libnodeOut, { recursive: true, force: true });
  NodeFS.cpSync(libnodeSource, libnodeOut, { recursive: true, verbatimSymlinks: false });
}
console.log(`island binary: ${out} (${(NodeFS.statSync(out).size / 1048576).toFixed(1)}MB)`);

// Claude history already has a process boundary and a JSON argv/stdout wire,
// so it lowers to a sibling native worker without changing the adapter
// contract. The adapter points the worker at the server's libnode pack.
if (process.env.T3_SCRIPT_CLAUDE_WORKER !== "0") {
  const workerStage = NodePath.join(serverDir, ".scriptc-worker-claude");
  const workerOut = NodePath.join(workerStage, "claude-history-worker-native");
  NodeFS.rmSync(workerStage, { recursive: true, force: true });
  run(
    process.execPath,
    [
      NodePath.join(serverDir, "scripts/scriptc-workers/compile-worker.mjs"),
      NodePath.join(serverDir, "src/claude-history-worker.ts"),
      workerStage,
    ],
    {
      SCRIPTC_CLI: scriptcCli,
      SCRIPTC_LIBNODE:
        process.env.SCRIPTC_LIBNODE ??
        `${process.env.HOME}/.nvm/versions/node/v24.22.2/lib/node_modules/@scriptc/libnode-linux-x64-gnu`,
    },
  );
  const packagedWorker = NodePath.join(distDir, "claude-history-worker-native");
  NodeFS.copyFileSync(workerOut, packagedWorker);
  NodeFS.chmodSync(packagedWorker, 0o755);
  console.log(
    `claude history worker: ${packagedWorker} (${(NodeFS.statSync(packagedWorker).size / 1048576).toFixed(1)}MB)`,
  );
}
