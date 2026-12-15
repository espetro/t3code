// Build the full server as a scriptc binary with the entire bundle running in
// an embedded Node island. Contrast with build-scriptc.ts (lean native entry +
// compatibility fallback): here the island IS the full server, in-process,
// and the compile takes seconds because the native closure is just the entry.
//
// Mechanism (probe-verified 2026-12-14, /tmp/island-probe):
// - the vp-pack bundle is shaped as an npm package `t3-server`; the entry
//   imports it dynamically (import() because the bundle is ESM-with-TLA)
// - literal require()s in the entry force the compiler to island-embed the
//   externals the bundle loads through rolldown's computed createRequire —
//   platform packages embed their .node binaries whole
// - the bundle's import.meta.main gate is stripped: imported as a library it
//   would otherwise never run the CLI
// - undici is inlined into the bundle for this build (pure JS; the compiler
//   refuses it as a literal require) via T3_PACK_INLINE_UNDICI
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

// 4. the entry: literal requires embed the externals; the dynamic import runs
// the server. Pure-JS externals never reach the extraction (the compiler only
// embeds .node-bearing packages wholesale), so the entry provisions them into
// the extraction's node_modules itself before the import: the require cache
// resolution of the bundle is physical to the extraction tree. Deps ship in
// island-deps/ next to the binary; the extraction dir is found by scanning the
// island cache for the embedded t3-server package.
// Every closure package gets a literal require: that is what forces the
// compiler to embed it into the island extraction, where the bundle's
// computed requires then resolve it. The require executions themselves are
// irrelevant (binary-only packages throw), hence the try/catch — but the
// entry must typecheck clean: any SC0001 in the entry suppresses the island
// classification and turns the embeds into hard SC1010 refusals.
// Binary-only packages (main IS the .node/.so) refuse as literal requires;
// requiring their package.json subpath still forces whole-package embedding.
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
// undici compiles into the native binary through the compiler's own shim, so
// it never lands in the island extraction — but the bundle's computed require
// resolves physically inside the island. The entry provisions it from the
// directory shipped beside the binary before the import. Target layout is
// <cache>/<hash>/node_modules: extraction is flat, not mirrored.
var path = require("node:path");
var fs = require("node:fs");
var os = require("node:os");
// Provision the pieces that never reach the extraction: undici (compiles
// through the compiler's native shim instead) and the web client (too big to
// embed; the server resolves it at import.meta.dirname/client). Copying is
// once per binary version: the extraction is content-keyed and persists.
function provision() {
  var base = path.join(path.dirname(process.execPath), "island-deps");
  // two extraction roots: the shared cache (absolute-libnode builds) and the
  // beside-the-executable pack (--libnode=beside), whose modules/ dir is the
  // extraction target there.
  // candidate node_modules dirs: cache-root entries are per-hash dirs that
  // each hold a node_modules; the beside pack holds node_modules directly.
  var nmCandidates = [path.join(process.execPath + ".libnode", "modules", "node_modules")];
  var cacheRoot = path.join(os.homedir(), ".cache", "scriptc", "node-islands");
  try {
    var entries = fs.readdirSync(cacheRoot);
    for (var e2 = 0; e2 < entries.length; e2++) {
      nmCandidates.push(path.join(cacheRoot, entries[e2], "node_modules"));
    }
  } catch (e) {}
  var hashes = nmCandidates;
  // no statSync().isDirectory(): it has no scriptc lowering in the native
  // entry — cpSync failure covers the missing-source case already.
  var copyIfMissing = function (src, dest) {
    try {
      if (!fs.existsSync(dest)) {
        fs.cpSync(src, dest, { recursive: true });
      }
    } catch (e) {}
  };
  for (var h = 0; h < hashes.length; h++) {
    var nm = hashes[h];
    if (!fs.existsSync(path.join(nm, "t3-server", "package.json"))) continue;
    copyIfMissing(path.join(base, "undici"), path.join(nm, "undici"));
    copyIfMissing(path.join(base, "client"), path.join(nm, "t3-server", "client"));
  }
}
// the extraction is lazy per module: on a cold cache the t3-server tree only
// appears when the import below triggers it, so provisioning retries while
// the import races ahead. The bundle's own undici use is lazy too (first
// outbound request), which is seconds into boot — the loop wins easily.
var provisionRounds = 0;
var provisionTimer = setInterval(function () {
  provisionRounds++;
  provision();
  if (provisionRounds >= 60) clearInterval(provisionTimer);
}, 150);
provision();
import("t3-server").catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
`,
);

// ship the web client for the provisioning step when a dist is available:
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

// ship undici beside the binary for the entry provisioning step (see above)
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
