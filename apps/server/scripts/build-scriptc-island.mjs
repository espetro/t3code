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

// 1. pack the server bundle (inlining undici for the island)
run(vpBin, ["pack"], { T3_PACK_INLINE_UNDICI: "1" });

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
const EMBED_PACKAGES = ["@ff-labs/fff-node", "ffi-rs", "koffi", "@koromix/koffi-linux-x64"];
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
const requires = closureNames.map((name) => `require(${JSON.stringify(requireTargetOf(name))});`).join("\n");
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
function provisionUndici() {
  var shipped = path.join(path.dirname(process.execPath), "island-deps", "undici");
  try {
    if (!fs.statSync(shipped).isDirectory()) return;
  } catch (e) {
    return;
  }
  var cacheRoot = path.join(os.homedir(), ".cache", "scriptc", "node-islands");
  var hashes;
  try {
    hashes = fs.readdirSync(cacheRoot);
  } catch (e) {
    return;
  }
  for (var h = 0; h < hashes.length; h++) {
    var nm = path.join(cacheRoot, hashes[h], "node_modules");
    var dest = path.join(nm, "undici");
    try {
      if (fs.statSync(path.join(nm, "t3-server")).isDirectory() && !fs.existsSync(dest)) {
        fs.cpSync(shipped, dest, { recursive: true });
      }
    } catch (e) {}
  }
}
provisionUndici();
import("t3-server").catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
`,
);

// ship undici beside the binary for the entry provisioning step (see above)
const undiciSrc = resolvePackageDir("undici");
if (undiciSrc !== undefined) {
  const undiciOut = NodePath.join(serverDir, "dist", "island-deps", "undici");
  NodeFS.rmSync(undiciOut, { recursive: true, force: true });
  NodeFS.mkdirSync(NodePath.dirname(undiciOut), { recursive: true });
  NodeFS.cpSync(NodeFS.realpathSync(undiciSrc), undiciOut, { recursive: true, verbatimSymlinks: false });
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
    "-o",
    out,
  ],
  {
    SCRIPTC_LIBNODE:
      process.env.SCRIPTC_LIBNODE ??
      `${process.env.HOME}/.nvm/versions/node/v24.22.2/lib/node_modules/@scriptc/libnode-linux-x64-gnu`,
  },
);
console.log(`island binary: ${out} (${(NodeFS.statSync(out).size / 1048576).toFixed(1)}MB)`);
