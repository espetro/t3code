// Compiles the pure relay modules to wasm32-wasi reactors with scriptc.
// Output lands beside the host loader; the wasm artifact is gitignored and
// rebuilt in CI/deploy because the scriptc toolchain is a build-time dependency.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const relayDir = NodePath.resolve(NodeURL.fileURLToPath(new URL("..", import.meta.url)));
const outDir = NodePath.join(relayDir, "src", "wasm");

const profile = {
  profile_format: 2,
  name: "payloads",
  entry: NodePath.join(outDir, "payloadsWasmEntry.ts"),
  emission: "llvm",
  optimization: "release",
  abi: {
    prefix: "payloads_",
    init_symbol: "payloads_init",
    sink_register_symbol: "payloads_sink",
    result_reset_symbol: "payloads_reset",
  },
  exports: [
    {
      export: "truncateText",
      symbol: "payloads_truncate",
      params: ["string", "u32"],
      returns: "string",
    },
    {
      export: "sanitizeApnsPayloadJson",
      symbol: "payloads_sanitize_apns",
      params: ["string"],
      returns: "string",
    },
  ],
};

const profilePath = NodePath.join(outDir, "payloads.profile.json");
NodeFS.writeFileSync(profilePath, JSON.stringify(profile, null, 2));

const result = NodeChildProcess.spawnSync(
  "scriptc",
  ["build", "--lib", "--profile", profilePath, "-o", NodePath.join(outDir, "payloads.wasm")],
  {
    stdio: "inherit",
    env: { ...process.env, SCRIPTC_TARGET: "wasm32-wasi" },
  },
);
if (result.status !== 0) {
  throw new Error(`scriptc build failed with status ${result.status}`);
}
