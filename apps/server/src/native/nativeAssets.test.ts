// @effect-diagnostics nodeBuiltinImport:off -- Attachment tests write temp files.
import * as NodeFS from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import {
  createAssetUrl,
  createUploadUrl,
  deleteAttachment,
  resolveAssetFile,
  sandboxResolve,
  storeUpload,
} from "./nativeAssets.ts";

const tmpRoot = (): string =>
  NodeFS.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "t3-native-assets-"));

it("rejects workspace paths that escape the sandbox", () => {
  const root = tmpRoot();
  expect(sandboxResolve(root, "../outside")).toBeUndefined();
  expect(sandboxResolve(root, "ok.txt")?.startsWith(root)).toBe(true);
  NodeFS.rmSync(root, { recursive: true, force: true });
});

it("stores an upload behind a signed URL and serves it back", () => {
  const baseDir = tmpRoot();
  const minted = createUploadUrl(baseDir, {
    name: "note.txt",
    mimeType: "text/plain",
    sizeBytes: 5,
  });
  if ("error" in minted) throw new Error(minted.error);
  const token = minted.relativeUrl.slice("/api/attachments/upload/".length);
  const stored = storeUpload(baseDir, token, Buffer.from("hello"));
  if ("error" in stored) throw new Error(stored.error);
  expect(stored.attachmentId).toBe(minted.attachmentId);
  const url = createAssetUrl(baseDir, {
    _tag: "attachment",
    attachmentId: stored.attachmentId,
    fileName: "note.txt",
    mimeType: "text/plain",
  });
  if ("error" in url) throw new Error(url.error);
  const assetToken = url.relativeUrl.split("/")[3] ?? "";
  const resolved = resolveAssetFile(baseDir, decodeURIComponent(assetToken));
  expect(resolved?.mimeType).toBe("text/plain");
  expect(NodeFS.readFileSync(resolved?.path ?? "", "utf8")).toBe("hello");
  deleteAttachment(baseDir, stored.attachmentId);
  expect(
    NodeFS.existsSync(NodePath.join(baseDir, "userdata", "attachments", `${stored.attachmentId}.bin`)),
  ).toBe(false);
  NodeFS.rmSync(baseDir, { recursive: true, force: true });
});

it("signs workspace files only inside the project root", () => {
  const baseDir = tmpRoot();
  const workspace = NodePath.join(baseDir, "project");
  NodeFS.mkdirSync(workspace, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(workspace, "ok.txt"), "in");
  const ok = createAssetUrl(baseDir, { _tag: "workspace-file", path: "ok.txt" }, workspace);
  if ("error" in ok) throw new Error(ok.error);
  expect(ok.sourcePath).toBe(NodePath.join(workspace, "ok.txt"));
  const escaped = createAssetUrl(
    baseDir,
    { _tag: "workspace-file", path: "../secret" },
    workspace,
  );
  expect("error" in escaped).toBe(true);
  NodeFS.rmSync(baseDir, { recursive: true, force: true });
});
