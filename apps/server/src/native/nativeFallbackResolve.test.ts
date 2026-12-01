import * as NodeFS from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import { resolveFallbackInvocation } from "./nativeFallbackResolve.ts";

it("prefers a beside bin.mjs, then the newest installed runtime, over PATH node guesses", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "native-fallback-"));
  const native = NodePath.join(root, "t3-native");
  NodeFS.writeFileSync(native, "");
  expect(
    resolveFallbackInvocation({ execPath: native, baseDir: root, env: { HOME: root } }),
  ).toBeUndefined();

  NodeFS.writeFileSync(NodePath.join(root, "bin.mjs"), "");
  expect(resolveFallbackInvocation({ execPath: native, baseDir: root, env: {} })).toEqual({
    command: "node",
    args: [NodePath.join(root, "bin.mjs")],
  });

  const runtime = NodePath.join(root, "runtime", "versions", "0.1.13");
  NodeFS.mkdirSync(runtime, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(runtime, "t3"), "");
  expect(
    resolveFallbackInvocation({
      execPath: native,
      baseDir: root,
      env: { T3_NATIVE_FALLBACK_BIN: NodePath.join(runtime, "t3") },
    }),
  ).toEqual({ command: NodePath.join(runtime, "t3"), args: [] });
});

it("uses official ~/.t3 runtime when the native home has no fallback bundle", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "native-fallback-"));
  const nativeHome = NodePath.join(root, "native-home");
  const officialHome = NodePath.join(root, "official-home");
  NodeFS.mkdirSync(nativeHome);
  const runtime = NodePath.join(officialHome, "runtime", "versions", "0.1.10");
  NodeFS.mkdirSync(runtime, { recursive: true });
  const official = NodePath.join(runtime, "t3");
  NodeFS.writeFileSync(official, "");
  expect(
    resolveFallbackInvocation({
      execPath: NodePath.join(root, "t3-native"),
      baseDir: nativeHome,
      env: { HOME: root, T3_OFFICIAL_HOME: officialHome },
    }),
  ).toEqual({ command: official, args: [] });
});

it("uses 0.1.10 when that is the installed runtime instead of requiring 0.1.13", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "native-fallback-"));
  const native = NodePath.join(root, "t3-native");
  NodeFS.writeFileSync(native, "");
  const runtime = NodePath.join(root, "runtime", "versions", "0.1.10");
  NodeFS.mkdirSync(runtime, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(runtime, "t3"), "");
  expect(resolveFallbackInvocation({ execPath: native, baseDir: root, env: {} })).toEqual({
    command: NodePath.join(runtime, "t3"),
    args: [],
  });
});
