// Native replacements for @effect/platform-node services. The platform-node
// package is islanded under scriptc (star re-exports, stream internals), so
// the vendored implementations beside this module provide the same service
// tags backed by node builtins that scriptc compiles natively.
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as NodeFileSystem from "./NodeFileSystem.ts";
import * as NodePath from "./NodePath.ts";
import * as NodeStdio from "./NodeStdio.ts";
import * as NodeTerminal from "./NodeTerminal.ts";
import * as NodeChildProcessSpawner from "./NodeChildProcessSpawner.ts";
export { runMain } from "./NodeRuntime.ts";

export const layerNativeServices = Layer.provideMerge(
  NodeChildProcessSpawner.layer,
  Layer.mergeAll(
    NodeFileSystem.layer,
    NodePath.layer,
    NodeStdio.layer,
    NodeTerminal.layer,
  ),
);

export const layerNativeCrypto = SecureRandom.layerWebCrypto;
