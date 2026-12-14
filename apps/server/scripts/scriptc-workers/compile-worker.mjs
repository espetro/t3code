// Compile a t3 server worker entry to a native binary with scriptc.
// Usage: compile-worker.mjs <entry-abs-path> <out-dir> [extra-external...]
// Heavy deps stay external so effect compiles as a typed package and the
// Claude Agent SDK auto-islands. Details: README.md in this directory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";

// esbuild rides in as vite's transitive dependency; reach it through the
// web app's vite since pnpm does not hoist it.
const webRequire = NodeModule.createRequire(new URL("../../../web/package.json", import.meta.url));
const viteRequire = NodeModule.createRequire(webRequire.resolve("vite/package.json"));
const { build } = viteRequire("esbuild");

const [entry, outDir, ...extraExternals] = process.argv.slice(2);
if (!entry || !outDir) {
  console.error("usage: compile-worker.mjs <entry-abs-path> <out-dir> [extra-external...]");
  process.exit(1);
}
const scriptcCli =
  process.env.SCRIPTC_CLI ?? "/home/ubuntu/repos/scriptc/packages/cli/dist/main.js";
const serverRoot = new URL("../../", import.meta.url).pathname;
if (!NodePath.resolve(outDir).startsWith(NodePath.resolve(serverRoot))) {
  console.error(
    "out-dir must be inside apps/server: island resolution walks up from the bundle for real node_modules",
  );
  process.exit(1);
}
NodeFS.mkdirSync(outDir, { recursive: true });

const externals = [
  "@anthropic-ai/claude-agent-sdk",
  "effect",
  "@effect/*",
  "node:*",
  ...extraExternals,
];

await build({
  entryPoints: [entry],
  bundle: true,
  outfile: `${outDir}/bundle.cjs`,
  platform: "node",
  format: "cjs",
  minifyWhitespace: true,
  external: externals,
});

let src = NodeFS.readFileSync(`${outDir}/bundle.cjs`, "utf8");
const patches = [
  // scriptc island module objects answer direct property access but not
  // the descriptor copying esbuild's __toESM interop performs; the island
  // exports are directly usable, so the wrap is identity here.
  [/__toESM=\(mod,isNodeMode,target\)=>\([^)]*\)[^;]*;/, "__toESM=(mod,_nm,_t)=>mod;"],
  // typed-array constructor prototypes are not materialized yet; the
  // byteLength fallback path already handles the descriptor's absence.
  [
    /Object\.getOwnPropertyDescriptor\(Object\.getPrototypeOf\(Uint8Array\.prototype\),\s*"byteLength"\)/g,
    "undefined",
  ],
  // namespace imports of compiled-statically packages must stay direct
  // require() bindings: through the (identity-patched) __toESM wrapper the
  // exports object becomes an opaque call result and every use trips SC1090.
  [
    /__toESM\((require\("(?:effect|@effect\/)[^"]*"\))(,\s*\d+)?\)/g,
    "$1",
  ],
];
for (const [pattern, replacement] of patches) {
  const next = src.replace(pattern, replacement);
  if (next !== src) {
    console.log(`patched: ${pattern.source.slice(0, 48)}`);
    src = next;
  }
}
NodeFS.writeFileSync(`${outDir}/bundle.cjs`, src);

// the flatten step erases the `override` keyword; scriptc adopts
// noImplicitOverride from the project tsconfig, so the bundle gets its own
NodeFS.writeFileSync(
  `${outDir}/tsconfig.json`,
  JSON.stringify({
    compilerOptions: {
      strict: true,
      noImplicitOverride: false,
      target: "es2022",
      module: "commonjs",
      checkJs: true,
      allowJs: true,
    },
    include: ["bundle.cjs"],
  }),
);

const outBin = `${outDir}/worker-native`;
NodeChildProcess.execFileSync(
  process.execPath,
  [scriptcCli, "build", "bundle.cjs", "--optimization=dev", "-o", outBin],
  {
    cwd: outDir,
    stdio: "inherit",
    env: {
      ...process.env,
      SCRIPTC_LIBNODE:
        process.env.SCRIPTC_LIBNODE ??
        `${process.env.HOME}/.nvm/versions/node/v24.22.2/lib/node_modules/@scriptc/libnode-linux-x64-gnu`,
    },
  },
);
console.log(`native: ${outBin} (${(NodeFS.statSync(outBin).size / 1048576).toFixed(0)}MB)`);
