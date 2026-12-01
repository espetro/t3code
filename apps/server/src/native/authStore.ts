// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Native auth store binds node builtins directly.
// Sqlite-backed auth control plane compatible with the real server's schema
// and token formats: sessions are HMAC-SHA256 signed claims over the
// server-signing-key secret, rows live in the auth_sessions and
// auth_pairing_links tables the compatibility server reads, so credentials
// issued natively verify there and vice versa.
import { Database, type BindValue } from "@cutils/sqlite/elf";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { SCHEMA_SNAPSHOT_SQL } from "./schemaSnapshot.ts";

const sqlitePath = (baseDir: string) => NodePath.join(baseDir, "userdata", "statev2.sqlite");

interface NativeDb {
  readonly run: (sql: string, params: ReadonlyArray<BindValue>) => void;
  readonly all: (sql: string, params: ReadonlyArray<BindValue>) => Array<Record<string, unknown>>;
  readonly getOrNull: (sql: string, params: ReadonlyArray<BindValue>) => Record<string, unknown> | null;
  readonly exec: (sql: string) => void;
  readonly close: () => void;
}

// The @cutils/sqlite FFI bindings only exist inside scriptc-compiled
// binaries; under Node (development, vitest) the same queries run on
// node:sqlite instead. Both are wrapped behind the same minimal interface.
const openDb = (filename: string): NativeDb => {
  let elf: ReturnType<typeof Database.open> | undefined;
  try {
    elf = Database.open(filename);
  } catch (error) {
    if (!(error instanceof ReferenceError)) throw error;
  }
  if (elf !== undefined) {
    const db = elf;
    return {
      run: (sql, params) => {
        db.prepareRaw(sql).run(params as BindValue[]);
      },
      all: (sql, params) => db.prepareRaw(sql).all(params as BindValue[]) as Array<Record<string, unknown>>,
      getOrNull: (sql, params) =>
        db.prepareRaw(sql).getOrNull(params as BindValue[]) as Record<string, unknown> | null,
      exec: (sql) => {
        db.exec(sql);
      },
      close: () => {
        db.close();
      },
    };
  }
  const node = new NodeSqlite.DatabaseSync(filename);
  return {
    run: (sql, params) => {
      node.prepare(sql).run(...(params as unknown as Array<never>));
    },
    all: (sql, params) =>
      node.prepare(sql).all(...(params as unknown as Array<never>)) as Array<Record<string, unknown>>,
    getOrNull: (sql, params) => {
      const row = node.prepare(sql).get(...(params as unknown as Array<never>));
      return row === undefined ? null : (row as Record<string, unknown>);
    },
    exec: (sql) => {
      node.exec(sql);
    },
    close: () => {
      node.close();
    },
  };
}

export const ensureAuthSchema = (baseDir: string) => {
  const filename = sqlitePath(baseDir);
  NodeFS.mkdirSync(NodePath.dirname(filename), { recursive: true });
  if (NodeFS.existsSync(filename) && NodeFS.statSync(filename).size > 0) return;
  const db = openDb(filename);
  try {
    const migrated = db.getOrNull(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'",
      [],
    );
    if (migrated === null) db.exec(SCHEMA_SNAPSHOT_SQL);
  } finally {
    db.close();
  }
};

const iso = (ms: number): string => new Date(ms).toISOString();

const b64urlEncode = (input: string | Uint8Array): string => {
  if (typeof input === "string") return Buffer.from(input).toString("base64url");
  return Buffer.from(input).toString("base64url");
};

const signingKeyPath = (baseDir: string) =>
  NodePath.join(baseDir, "userdata", "secrets", "server-signing-key.bin");

const signingKey = (baseDir: string): Uint8Array => {
  const filename = signingKeyPath(baseDir);
  try {
    const existing = NodeFS.readFileSync(filename);
    if (existing.length === 32) return new Uint8Array(existing);
  } catch {
    // Created below.
  }
  NodeFS.mkdirSync(NodePath.dirname(filename), { recursive: true, mode: 0o700 });
  const bytes = NodeCrypto.randomBytes(32);
  NodeFS.writeFileSync(filename, bytes, { mode: 0o600 });
  return new Uint8Array(bytes);
};

const signPayload = (key: Uint8Array, payload: string): string => {
  const mac = NodeCrypto.createHmac("sha256", Buffer.from(key));
  mac.update(payload, "utf8");
  return mac.digest("base64url");
};

const timingSafeEqualString = (a: string, b: string): boolean => {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && NodeCrypto.timingSafeEqual(left, right);
};

const uuidV4 = (): string => {
  const bytes = NodeCrypto.randomBytes(16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

export const AUTH_STANDARD_CLIENT_SCOPES: ReadonlyArray<string> = [
  "orchestration:read",
  "orchestration:operate",
  "settings:write",
  "providers:manage",
  "environment:maintain",
  "preview:operate",
  "diagnostics:read",
  "terminal:read",
];

export interface NativeAuthSession {
  readonly sessionId: string;
  readonly token: string;
  readonly subject: string;
  readonly scopes: ReadonlyArray<string>;
  readonly method: string;
  readonly expiresAt: number;
}

export interface NativeAuthSessionInput {
  readonly subject?: string;
  readonly method?: string;
  readonly scopes?: ReadonlyArray<string>;
  readonly label?: string;
  readonly deviceType?: string;
  readonly ttlMs?: number;
}

const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const issueAuthSession = (
  baseDir: string,
  input: NativeAuthSessionInput = {},
): NativeAuthSession => {
  ensureAuthSchema(baseDir);
  const sessionId = uuidV4();
  const now = Date.now();
  const ttl = input.ttlMs ?? DEFAULT_SESSION_TTL_MS;
  const subject = input.subject ?? "browser";
  const method = input.method ?? "bearer-access-token";
  const scopes = input.scopes ?? AUTH_STANDARD_CLIENT_SCOPES;
  // Claims encode in the schema's exact field order so the compatibility
  // server verifies these signatures byte-identically.
  const claims = JSON.stringify({
    v: 1,
    kind: "session",
    sid: sessionId,
    sub: subject,
    scopes,
    method,
    iat: now,
    exp: now + ttl,
  });
  const encodedPayload = b64urlEncode(claims);
  const token = `${encodedPayload}.${signPayload(signingKey(baseDir), encodedPayload)}`;
  ensureAuthSchema(baseDir);
  const db = openDb(sqlitePath(baseDir));
  try {
    db.run(
      `INSERT INTO auth_sessions (
        session_id, subject, scopes, method,
        client_label, client_ip_address, client_user_agent, client_device_type,
        client_os, client_browser, issued_at, expires_at, revoked_at, proof_key_thumbprint
      ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL, ?, ?, NULL, NULL)`,
      [
      sessionId,
      subject,
      JSON.stringify(scopes),
      method,
      input.label ?? null,
      input.deviceType ?? "unknown",
      iso(now),
      iso(now + ttl),
    ]);
  } finally {
    db.close();
  }
  return { sessionId, token, subject, scopes, method, expiresAt: now + ttl };
};

export interface VerifiedAuthSession {
  readonly sessionId: string;
  readonly subject: string;
  readonly scopes: ReadonlyArray<string>;
  readonly method: string;
  readonly expiresAt: number;
}

export const verifyAuthSessionToken = (
  baseDir: string,
  token: string,
): VerifiedAuthSession | undefined => {
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const encodedPayload = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  let key: Uint8Array;
  try {
    key = signingKey(baseDir);
  } catch {
    return undefined;
  }
  if (!timingSafeEqualString(signPayload(key, encodedPayload), signature)) return undefined;
  let claims: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    claims = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (claims["kind"] !== "session" || claims["v"] !== 1) return undefined;
  const sid = claims["sid"];
  const exp = claims["exp"];
  const scopesClaim = claims["scopes"];
  if (typeof sid !== "string" || typeof exp !== "number" || !Array.isArray(scopesClaim)) {
    return undefined;
  }
  const now = Date.now();
  if (exp <= now) return undefined;
  if (!NodeFS.existsSync(sqlitePath(baseDir))) return undefined;
  ensureAuthSchema(baseDir);
  const db = openDb(sqlitePath(baseDir));
  try {
    const row = db.getOrNull(
      "SELECT subject, scopes, method, expires_at, revoked_at FROM auth_sessions WHERE session_id = ?",
      [sid],
    );
    if (typeof row !== "object" || row === null) return undefined;
    if (Reflect.get(row, "revoked_at") !== null) return undefined;
    const expiresAt = Date.parse(String(Reflect.get(row, "expires_at")));
    if (!Number.isFinite(expiresAt) || expiresAt <= now) return undefined;
    const scopesJson = Reflect.get(row, "scopes");
    let scopes: ReadonlyArray<string> = [];
    try {
      const parsedScopes: unknown = JSON.parse(String(scopesJson));
      if (Array.isArray(parsedScopes)) {
        scopes = parsedScopes.filter((x): x is string => typeof x === "string");
      }
    } catch {
      return undefined;
    }
    return {
      sessionId: sid,
      subject: String(Reflect.get(row, "subject")),
      scopes,
      method: String(Reflect.get(row, "method")),
      expiresAt,
    };
  } finally {
    db.close();
  }
};

export interface AuthSessionRow {
  readonly sessionId: string;
  readonly subject: string;
  readonly scopes: ReadonlyArray<string>;
  readonly method: string;
  readonly label: string | null;
  readonly deviceType: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export const listAuthSessions = (baseDir: string): Array<AuthSessionRow> => {
  ensureAuthSchema(baseDir);
  const now = iso(Date.now());
  ensureAuthSchema(baseDir);
  const db = openDb(sqlitePath(baseDir));
  try {
    const rows = db.all(
      `SELECT session_id, subject, scopes, method, client_label, client_device_type, issued_at, expires_at
         FROM auth_sessions WHERE revoked_at IS NULL AND expires_at > ? ORDER BY issued_at`,
      [now],
    );
    const sessions: Array<AuthSessionRow> = [];
    for (const row of rows) {
      if (typeof row !== "object" || row === null) continue;
      let scopes: ReadonlyArray<string> = [];
      try {
        const parsed: unknown = JSON.parse(String(Reflect.get(row, "scopes")));
        if (Array.isArray(parsed)) scopes = parsed.filter((x): x is string => typeof x === "string");
      } catch {
        continue;
      }
      const label = Reflect.get(row, "client_label");
      sessions.push({
        sessionId: String(Reflect.get(row, "session_id")),
        subject: String(Reflect.get(row, "subject")),
        scopes,
        method: String(Reflect.get(row, "method")),
        label: typeof label === "string" ? label : null,
        deviceType: String(Reflect.get(row, "client_device_type") ?? "unknown"),
        issuedAt: Date.parse(String(Reflect.get(row, "issued_at"))),
        expiresAt: Date.parse(String(Reflect.get(row, "expires_at"))),
      });
    }
    return sessions;
  } finally {
    db.close();
  }
};

export const revokeAuthSession = (baseDir: string, sessionId: string): boolean => {
  ensureAuthSchema(baseDir);
  ensureAuthSchema(baseDir);
  const db = openDb(sqlitePath(baseDir));
  try {
    db.run(
      "UPDATE auth_sessions SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL",
      [iso(Date.now()), sessionId],
    );
    const row = db.getOrNull("SELECT revoked_at FROM auth_sessions WHERE session_id = ?", [sessionId]);
    return typeof row === "object" && row !== null && Reflect.get(row, "revoked_at") !== null;
  } finally {
    db.close();
  }
};

export interface NativePairingLink {
  readonly id: string;
  readonly credential: string;
  readonly scopes: ReadonlyArray<string>;
  readonly subject: string;
  readonly label: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export const createPairingLink = (
  baseDir: string,
  input: {
    readonly scopes?: ReadonlyArray<string>;
    readonly subject?: string;
    readonly label?: string;
    readonly ttlMs?: number;
  } = {},
): NativePairingLink => {
  ensureAuthSchema(baseDir);
  const id = uuidV4();
  const credential = NodeCrypto.randomBytes(24).toString("base64url");
  const now = Date.now();
  const ttl = input.ttlMs ?? 5 * 60 * 1000;
  const scopes = input.scopes ?? AUTH_STANDARD_CLIENT_SCOPES;
  const subject = input.subject ?? "one-time-token";
  ensureAuthSchema(baseDir);
  const db = openDb(sqlitePath(baseDir));
  try {
    db.run(
      `INSERT INTO auth_pairing_links (
        id, credential, method, scopes, subject, label, created_at, expires_at, consumed_at, revoked_at
      ) VALUES (?, ?, 'one-time-token', ?, ?, ?, ?, ?, NULL, NULL)`,
      [id, credential, JSON.stringify(scopes), subject, input.label ?? null, iso(now), iso(now + ttl)],
    );
  } finally {
    db.close();
  }
  return {
    id,
    credential,
    scopes,
    subject,
    label: input.label ?? null,
    createdAt: now,
    expiresAt: now + ttl,
  };
};

export interface ConsumedPairingGrant {
  readonly id: string;
  readonly subject: string;
  readonly scopes: ReadonlyArray<string>;
  readonly label: string | null;
}

/** Atomically consume a one-time pairing credential. */
export const consumePairingLink = (
  baseDir: string,
  credential: string,
): ConsumedPairingGrant | undefined => {
  if (!NodeFS.existsSync(sqlitePath(baseDir))) return undefined;
  ensureAuthSchema(baseDir);
  const db = openDb(sqlitePath(baseDir));
  try {
    const row = db.getOrNull(
      `SELECT id, subject, scopes, label, expires_at FROM auth_pairing_links
         WHERE credential = ? AND consumed_at IS NULL AND revoked_at IS NULL`,
      [credential],
    );
    if (typeof row !== "object" || row === null) return undefined;
    const expiresAt = Date.parse(String(Reflect.get(row, "expires_at")));
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return undefined;
    const id = String(Reflect.get(row, "id"));
    db.run(
      "UPDATE auth_pairing_links SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL",
      [iso(Date.now()), id],
    );
    let scopes: ReadonlyArray<string> = [];
    try {
      const parsed: unknown = JSON.parse(String(Reflect.get(row, "scopes")));
      if (Array.isArray(parsed)) scopes = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      return undefined;
    }
    const label = Reflect.get(row, "label");
    return {
      id,
      subject: String(Reflect.get(row, "subject")),
      scopes,
      label: typeof label === "string" ? label : null,
    };
  } finally {
    db.close();
  }
};

export const listPairingLinks = (baseDir: string): Array<NativePairingLink> => {
  ensureAuthSchema(baseDir);
  const now = iso(Date.now());
  ensureAuthSchema(baseDir);
  const db = openDb(sqlitePath(baseDir));
  try {
    const rows = db.all(
      `SELECT id, credential, scopes, subject, label, created_at, expires_at FROM auth_pairing_links
         WHERE consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?
         AND subject != 'administrative-bootstrap'
         ORDER BY created_at`,
      [now],
    );
    const links: Array<NativePairingLink> = [];
    for (const row of rows) {
      if (typeof row !== "object" || row === null) continue;
      let scopes: ReadonlyArray<string> = [];
      try {
        const parsed: unknown = JSON.parse(String(Reflect.get(row, "scopes")));
        if (Array.isArray(parsed)) scopes = parsed.filter((x): x is string => typeof x === "string");
      } catch {
        continue;
      }
      const label = Reflect.get(row, "label");
      links.push({
        id: String(Reflect.get(row, "id")),
        credential: String(Reflect.get(row, "credential")),
        scopes,
        subject: String(Reflect.get(row, "subject")),
        label: typeof label === "string" ? label : null,
        createdAt: Date.parse(String(Reflect.get(row, "created_at"))),
        expiresAt: Date.parse(String(Reflect.get(row, "expires_at"))),
      });
    }
    return links;
  } finally {
    db.close();
  }
};

export const revokePairingLink = (baseDir: string, id: string): boolean => {
  ensureAuthSchema(baseDir);
  ensureAuthSchema(baseDir);
  const db = openDb(sqlitePath(baseDir));
  try {
    db.run(
      "UPDATE auth_pairing_links SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
      [iso(Date.now()), id],
    );
    const row = db.getOrNull("SELECT revoked_at FROM auth_pairing_links WHERE id = ?", [id]);
    return typeof row === "object" && row !== null && Reflect.get(row, "revoked_at") !== null;
  } finally {
    db.close();
  }
};

export interface NativeConnectDevice {
  readonly proofKeyThumbprint: string;
  readonly verificationCode: string;
  readonly client: Record<string, unknown> | null;
  readonly approvedAt: string;
}

const verificationCodeFromThumbprint = (thumbprint: string): string =>
  thumbprint.replace(/[^a-zA-Z0-9]/g, "").slice(0, 6).toUpperCase().padEnd(6, "0");

export const requestConnectDevice = (
  baseDir: string,
  pairingLinkId: string,
  proofKeyThumbprint: string,
  client: Record<string, unknown> | null = null,
): boolean => {
  ensureAuthSchema(baseDir);
  const db = openDb(sqlitePath(baseDir));
  try {
    db.run(
      `UPDATE auth_pairing_links
         SET proof_key_thumbprint = ?, requires_connect_approval = 1, requested_client_json = ?
       WHERE id = ? AND consumed_at IS NULL AND revoked_at IS NULL`,
      [proofKeyThumbprint, client === null ? null : JSON.stringify(client), pairingLinkId],
    );
    const row = db.getOrNull(
      "SELECT proof_key_thumbprint FROM auth_pairing_links WHERE id = ?",
      [pairingLinkId],
    );
    return (
      typeof row === "object" &&
      row !== null &&
      Reflect.get(row, "proof_key_thumbprint") === proofKeyThumbprint
    );
  } finally {
    db.close();
  }
};

export const approveConnectDevice = (baseDir: string, pairingLinkId: string): boolean => {
  ensureAuthSchema(baseDir);
  const db = openDb(sqlitePath(baseDir));
  try {
    const row = db.getOrNull(
      `SELECT proof_key_thumbprint, requested_client_json
         FROM auth_pairing_links
        WHERE id = ? AND revoked_at IS NULL AND requires_connect_approval = 1`,
      [pairingLinkId],
    );
    if (typeof row !== "object" || row === null) return false;
    const thumbprint = Reflect.get(row, "proof_key_thumbprint");
    if (typeof thumbprint !== "string" || thumbprint.length === 0) return false;
    const clientJson = Reflect.get(row, "requested_client_json");
    const approvedAt = iso(Date.now());
    db.run(
      `INSERT INTO auth_connect_devices (proof_key_thumbprint, client_json, approved_at)
       VALUES (?, ?, ?)
       ON CONFLICT(proof_key_thumbprint) DO UPDATE SET
         client_json = COALESCE(excluded.client_json, auth_connect_devices.client_json),
         approved_at = excluded.approved_at`,
      [thumbprint, typeof clientJson === "string" ? clientJson : null, approvedAt],
    );
    db.run(
      "UPDATE auth_pairing_links SET requires_connect_approval = 0 WHERE id = ?",
      [pairingLinkId],
    );
    return true;
  } finally {
    db.close();
  }
};

export const revokeConnectDevice = (baseDir: string, proofKeyThumbprint: string): boolean => {
  ensureAuthSchema(baseDir);
  const db = openDb(sqlitePath(baseDir));
  try {
    const before = db.getOrNull(
      "SELECT proof_key_thumbprint FROM auth_connect_devices WHERE proof_key_thumbprint = ?",
      [proofKeyThumbprint],
    );
    db.run("DELETE FROM auth_connect_devices WHERE proof_key_thumbprint = ?", [proofKeyThumbprint]);
    return typeof before === "object" && before !== null;
  } finally {
    db.close();
  }
};

export const listConnectDevices = (baseDir: string): Array<NativeConnectDevice> => {
  ensureAuthSchema(baseDir);
  const db = openDb(sqlitePath(baseDir));
  try {
    const rows = db.all(
      "SELECT proof_key_thumbprint, client_json, approved_at FROM auth_connect_devices ORDER BY approved_at",
      [],
    );
    const devices: Array<NativeConnectDevice> = [];
    for (const row of rows) {
      if (typeof row !== "object" || row === null) continue;
      const thumbprint = String(Reflect.get(row, "proof_key_thumbprint") ?? "");
      if (thumbprint.length === 0) continue;
      let client: Record<string, unknown> | null = null;
      const raw = Reflect.get(row, "client_json");
      if (typeof raw === "string" && raw.length > 0) {
        try {
          const parsed: unknown = JSON.parse(raw);
          if (typeof parsed === "object" && parsed !== null) client = parsed as Record<string, unknown>;
        } catch {
          client = null;
        }
      }
      devices.push({
        proofKeyThumbprint: thumbprint,
        verificationCode: verificationCodeFromThumbprint(thumbprint),
        client,
        approvedAt: String(Reflect.get(row, "approved_at") ?? ""),
      });
    }
    return devices;
  } finally {
    db.close();
  }
};
