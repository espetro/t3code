// @effect-diagnostics nodeBuiltinImport:off -- Workflow script tests write temp files.
import * as NodeFS from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { readNativeWorkflowScript } from "./nativeWorkflowScript.ts";

it("reads a .js file only inside the workflow root", () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "t3-native-wf-"));
  const root = NodePath.join(home, ".claude", "projects");
  NodeFS.mkdirSync(root, { recursive: true });
  const script = NodePath.join(root, "job.js");
  NodeFS.writeFileSync(script, "export const x = 1;\n");
  const ok = readNativeWorkflowScript({ scriptPath: script, home });
  expect("error" in ok).toBe(false);
  if ("error" in ok) throw new Error(ok.error);
  expect(ok.contents).toContain("export const x");
  expect(ok.truncated).toBe(false);
  const outside = NodePath.join(home, "escape.js");
  NodeFS.writeFileSync(outside, "nope");
  expect(readNativeWorkflowScript({ scriptPath: outside, home })).toMatchObject({
    error: "outside-root",
  });
  expect(readNativeWorkflowScript({ scriptPath: "relative.js", home })).toMatchObject({
    error: "invalid-path",
  });
  NodeFS.rmSync(home, { recursive: true, force: true });
});
