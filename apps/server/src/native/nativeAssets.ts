// @effect-diagnostics nodeBuiltinImport:off -- Native attachments bind node builtins directly.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const TOKEN_TTL_MS = 10 * 60 * 1000;

export interface SignedClaims {
  readonly kind: "upload" | "asset";
  readonly attachmentId: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly exp: number;
  readonly path?: string;
}

const signingKeyPath = (baseDir: string) =>
  NodePath.join(baseDir, "userdata", "secrets", "server-signing-key.bin");

const signingKey = (baseDir: string): Buffer => {
  const filename = signingKeyPath(baseDir);
  try {
    const existing = NodeFS.readFileSync(filename);
    if (existing.length === 32) return existing;
  } catch {
    // Create below.
  }
  NodeFS.mkdirSync(NodePath.dirname(filename), { recursive: true });
  const created = NodeCrypto.randomBytes(32);
  try {
    NodeFS.writeFileSync(filename, created, { flag: "wx" });
    return created;
  } catch {
    return NodeFS.readFileSync(filename);
  }
};

const signPayload = (baseDir: string, encoded: string): string =>
  NodeCrypto.createHmac("sha256", signingKey(baseDir)).update(encoded).digest("base64url");

export const attachmentsDir = (baseDir: string): string =>
  NodePath.join(baseDir, "userdata", "attachments");

export const signClaims = (baseDir: string, claims: SignedClaims): string => {
  const encoded = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  return `${encoded}.${signPayload(baseDir, encoded)}`;
};

export const verifyClaims = (baseDir: string, token: string): SignedClaims | undefined => {
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const encoded = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const expected = signPayload(baseDir, encoded);
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !NodeCrypto.timingSafeEqual(left, right)) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const kind = Reflect.get(parsed, "kind");
    const attachmentId = Reflect.get(parsed, "attachmentId");
    const fileName = Reflect.get(parsed, "fileName");
    const mimeType = Reflect.get(parsed, "mimeType");
    const exp = Reflect.get(parsed, "exp");
    if (
      (kind !== "upload" && kind !== "asset") ||
      typeof attachmentId !== "string" ||
      typeof fileName !== "string" ||
      typeof mimeType !== "string" ||
      typeof exp !== "number"
    ) {
      return undefined;
    }
    if (exp <= Date.now()) return undefined;
    const path = Reflect.get(parsed, "path");
    return {
      kind,
      attachmentId,
      fileName,
      mimeType,
      exp,
      ...(typeof path === "string" ? { path } : {}),
    };
  } catch {
    return undefined;
  }
};

export const sandboxResolve = (root: string, relativePath: string): string | undefined => {
  const base = NodePath.resolve(root);
  const resolved = NodePath.isAbsolute(relativePath)
    ? NodePath.resolve(relativePath)
    : NodePath.resolve(base, relativePath);
  if (resolved !== base && !resolved.startsWith(`${base}${NodePath.sep}`)) return undefined;
  return resolved;
};

const safeFileName = (name: string): string =>
  name.replace(/[/\\]/g, "_").replace(/\0/g, "").slice(0, 255) || "attachment";

export const createUploadUrl = (
  baseDir: string,
  input: { readonly name: string; readonly mimeType: string; readonly sizeBytes: number },
): { readonly attachmentId: string; readonly relativeUrl: string; readonly expiresAt: number } | { readonly error: string } => {
  if (input.sizeBytes < 1 || input.sizeBytes > MAX_UPLOAD_BYTES) {
    return { error: "Attachment exceeds the native upload size limit." };
  }
  if (input.mimeType.length === 0 || input.mimeType.length > 100) {
    return { error: "Attachment mime type is invalid." };
  }
  const attachmentId = NodeCrypto.randomUUID();
  const expiresAt = Date.now() + TOKEN_TTL_MS;
  const token = signClaims(baseDir, {
    kind: "upload",
    attachmentId,
    fileName: safeFileName(input.name),
    mimeType: input.mimeType,
    exp: expiresAt,
  });
  return {
    attachmentId,
    relativeUrl: `/api/attachments/upload/${token}`,
    expiresAt,
  };
};

export const deleteAttachment = (baseDir: string, attachmentId: string): void => {
  if (attachmentId.length === 0 || attachmentId.includes("/") || attachmentId.includes("\\")) return;
  const dir = attachmentsDir(baseDir);
  for (const suffix of [".bin", ".json"]) {
    try {
      NodeFS.unlinkSync(NodePath.join(dir, `${attachmentId}${suffix}`));
    } catch {
      // Missing is success: delete is idempotent.
    }
  }
};

export const storeUpload = (
  baseDir: string,
  token: string,
  body: Buffer,
): { readonly attachmentId: string } | { readonly error: string } => {
  const claims = verifyClaims(baseDir, token);
  if (claims === undefined || claims.kind !== "upload") return { error: "invalid_upload_token" };
  if (body.length > MAX_UPLOAD_BYTES) return { error: "too_large" };
  const dir = attachmentsDir(baseDir);
  NodeFS.mkdirSync(dir, { recursive: true });
  const meta = {
    attachmentId: claims.attachmentId,
    fileName: claims.fileName,
    mimeType: claims.mimeType,
    sizeBytes: body.length,
  };
  NodeFS.writeFileSync(NodePath.join(dir, `${claims.attachmentId}.bin`), body);
  NodeFS.writeFileSync(NodePath.join(dir, `${claims.attachmentId}.json`), JSON.stringify(meta));
  return { attachmentId: claims.attachmentId };
};

export const createAssetUrl = (
  baseDir: string,
  resource: Record<string, unknown>,
  workspaceRoot?: string,
):
  | {
      readonly relativeUrl: string;
      readonly expiresAt: number;
      readonly sourcePath?: string;
    }
  | { readonly error: string } => {
  const tag = Reflect.get(resource, "_tag");
  const expiresAt = Date.now() + TOKEN_TTL_MS;
  if (tag === "attachment") {
    const attachmentId = String(Reflect.get(resource, "attachmentId") ?? "");
    const metaPath = NodePath.join(attachmentsDir(baseDir), `${attachmentId}.json`);
    if (!NodeFS.existsSync(metaPath)) return { error: "attachment_not_found" };
    let fileName = String(Reflect.get(resource, "fileName") ?? "attachment");
    let mimeType = String(Reflect.get(resource, "mimeType") ?? "application/octet-stream");
    try {
      const meta = JSON.parse(NodeFS.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
      if (typeof meta.fileName === "string") fileName = meta.fileName;
      if (typeof meta.mimeType === "string") mimeType = meta.mimeType;
    } catch {
      // Keep the request names.
    }
    const token = signClaims(baseDir, {
      kind: "asset",
      attachmentId,
      fileName: safeFileName(fileName),
      mimeType,
      exp: expiresAt,
    });
    return {
      relativeUrl: `/api/assets/${token}/${encodeURIComponent(safeFileName(fileName))}`,
      expiresAt,
    };
  }
  if (tag === "workspace-file" || tag === "media-file" || tag === "draft-workspace-file") {
    const relative = String(Reflect.get(resource, "path") ?? "");
    const cwd =
      typeof Reflect.get(resource, "cwd") === "string"
        ? String(Reflect.get(resource, "cwd"))
        : workspaceRoot;
    if (cwd === undefined) return { error: "workspace_unavailable" };
    const resolved = sandboxResolve(cwd, relative);
    if (resolved === undefined) return { error: "path_escapes_workspace" };
    if (!NodeFS.existsSync(resolved) || !NodeFS.statSync(resolved).isFile()) {
      return { error: "file_not_found" };
    }
    const fileName = NodePath.basename(resolved);
    const token = signClaims(baseDir, {
      kind: "asset",
      attachmentId: `file:${NodeCrypto.createHash("sha256").update(resolved).digest("hex").slice(0, 16)}`,
      fileName,
      mimeType: mimeFromPath(resolved),
      exp: expiresAt,
      path: resolved,
    });
    return {
      relativeUrl: `/api/assets/${token}/${encodeURIComponent(fileName)}`,
      expiresAt,
      sourcePath: resolved,
    };
  }
  if (tag === "project-favicon") {
    const cwd = String(Reflect.get(resource, "cwd") ?? workspaceRoot ?? "");
    if (cwd.length === 0) return { error: "workspace_unavailable" };
    const hinted = Reflect.get(resource, "path");
    const candidates =
      typeof hinted === "string" && hinted.length > 0
        ? [hinted]
        : ["favicon.ico", "favicon.png", "public/favicon.ico", "app/favicon.ico"];
    for (const candidate of candidates) {
      const resolved = sandboxResolve(cwd, candidate);
      if (resolved === undefined || !NodeFS.existsSync(resolved) || !NodeFS.statSync(resolved).isFile()) {
        continue;
      }
      const fileName = NodePath.basename(resolved);
      const token = signClaims(baseDir, {
        kind: "asset",
        attachmentId: `favicon:${NodeCrypto.createHash("sha256").update(resolved).digest("hex").slice(0, 16)}`,
        fileName,
        mimeType: mimeFromPath(resolved),
        exp: expiresAt,
        path: resolved,
      });
      return {
        relativeUrl: `/api/assets/${token}/${encodeURIComponent(fileName)}`,
        expiresAt,
        sourcePath: resolved,
      };
    }
    return { error: "favicon_not_found" };
  }
  if (tag === "tool-output-image") {
    const itemId = String(Reflect.get(resource, "itemId") ?? "");
    const index = Number(Reflect.get(resource, "index") ?? 0);
    const file = NodePath.join(attachmentsDir(baseDir), "tool-output", `${itemId}-${String(index)}.png`);
    if (!NodeFS.existsSync(file)) return { error: "image_not_found" };
    const token = signClaims(baseDir, {
      kind: "asset",
      attachmentId: `${itemId}:${String(index)}`,
      fileName: NodePath.basename(file),
      mimeType: "image/png",
      exp: expiresAt,
      path: file,
    });
    return {
      relativeUrl: `/api/assets/${token}/${encodeURIComponent(NodePath.basename(file))}`,
      expiresAt,
      sourcePath: file,
    };
  }
  return { error: "unsupported_asset" };
};

export const resolveAssetFile = (
  baseDir: string,
  token: string,
): { readonly path: string; readonly mimeType: string; readonly fileName: string } | undefined => {
  const claims = verifyClaims(baseDir, token);
  if (claims === undefined || claims.kind !== "asset") return undefined;
  if (typeof claims.path === "string") {
    if (!NodeFS.existsSync(claims.path) || !NodeFS.statSync(claims.path).isFile()) return undefined;
    return { path: claims.path, mimeType: claims.mimeType, fileName: claims.fileName };
  }
  const path = NodePath.join(attachmentsDir(baseDir), `${claims.attachmentId}.bin`);
  if (!NodeFS.existsSync(path)) return undefined;
  return { path, mimeType: claims.mimeType, fileName: claims.fileName };
};

export const mimeFromPath = (path: string): string => {
  const ext = NodePath.extname(path).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".ico") return "image/x-icon";
  if (ext === ".pdf") return "application/pdf";
  if (ext === ".json") return "application/json";
  if (ext === ".txt" || ext === ".md") return "text/plain; charset=utf-8";
  return "application/octet-stream";
};
