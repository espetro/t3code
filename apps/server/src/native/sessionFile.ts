// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Native session persistence binds node:fs directly.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";

export interface NativeSession {
  readonly token: string;
  readonly sessionId?: string;
  readonly method?: string;
  readonly scopes?: ReadonlyArray<string>;
  readonly subject?: string;
  readonly label?: string;
  readonly issuedAt?: number;
  readonly expiresAt?: number;
}

const sessionPath = (baseDir: string) => NodePath.join(baseDir, "userdata", "native-sessions.json");

const readSessions = (baseDir: string): Array<NativeSession> => {
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(sessionPath(baseDir), "utf8"));
    if (!Array.isArray(parsed)) return [];
    const sessions: Array<NativeSession> = [];
    for (const row of parsed) {
      if (typeof row !== "object" || row === null) continue;
      const token = Reflect.get(row, "token");
      if (typeof token !== "string") continue;
      const expiresAt = Reflect.get(row, "expiresAt");
      const sessionId = Reflect.get(row, "sessionId");
      const method = Reflect.get(row, "method");
      const scopes = Reflect.get(row, "scopes");
      const subject = Reflect.get(row, "subject");
      const label = Reflect.get(row, "label");
      const issuedAt = Reflect.get(row, "issuedAt");
      sessions.push({
        token,
        ...(typeof sessionId === "string" ? { sessionId } : {}),
        ...(typeof method === "string" ? { method } : {}),
        ...(Array.isArray(scopes) ? { scopes: scopes.filter((x): x is string => typeof x === "string") } : {}),
        ...(typeof subject === "string" ? { subject } : {}),
        ...(typeof label === "string" ? { label } : {}),
        ...(typeof issuedAt === "number" ? { issuedAt } : {}),
        ...(typeof expiresAt === "number" ? { expiresAt } : {}),
      });
    }
    return sessions;
  } catch {
    return [];
  }
};

const writeSessions = (baseDir: string, sessions: ReadonlyArray<NativeSession>) => {
  NodeFS.mkdirSync(NodePath.dirname(sessionPath(baseDir)), { recursive: true });
  NodeFS.writeFileSync(sessionPath(baseDir), `${JSON.stringify(sessions)}\n`);
};

const activeSessions = (baseDir: string): Array<NativeSession> => {
  const now = Date.now();
  return readSessions(baseDir).filter(
    (session) => session.expiresAt === undefined || session.expiresAt > now,
  );
};

export const issueNativeSession = (baseDir: string): string => {
  NodeFS.mkdirSync(NodePath.join(baseDir, "userdata"), { recursive: true });
  // The lazy fallback server accepts one reusable development credential. Keep the
  // first native session stable so tokens issued by separate CLI invocations match it.
  const existing = readSessions(baseDir)[0];
  if (existing !== undefined) return existing.token;
  const token = NodeCrypto.randomBytes(24).toString("base64url");
  writeSessions(baseDir, [{ token }]);
  return token;
};

export const issueNativeAccessToken = (
  baseDir: string,
  expiresInSeconds = 3600,
): { readonly token: string; readonly expiresIn: number } => {
  issueNativeSession(baseDir);
  const now = Date.now();
  const sessions = activeSessions(baseDir);
  const token = NodeCrypto.randomBytes(32).toString("base64url");
  sessions.push({ token, expiresAt: now + expiresInSeconds * 1000 });
  writeSessions(baseDir, sessions);
  return { token, expiresIn: expiresInSeconds };
};

export const findNativeSession = (baseDir: string, token: string): NativeSession | undefined =>
  activeSessions(baseDir).find((row) => row.token === token);

export const hasNativeSession = (baseDir: string, token: string): boolean =>
  findNativeSession(baseDir, token) !== undefined;

export const sqlitePath = (baseDir: string) => NodePath.join(baseDir, "userdata", "statev2.sqlite");

export interface NativeSessionDetails {
  readonly label?: string;
  readonly subject?: string;
  readonly scopes?: ReadonlyArray<string>;
  readonly expiresAt?: number;
}

export const listNativeSessions = (baseDir: string): Array<NativeSession> => activeSessions(baseDir);

export const issueNativeDetailedSession = (
  baseDir: string,
  details: NativeSessionDetails,
): NativeSession => {
  issueNativeSession(baseDir);
  const sessions = activeSessions(baseDir);
  const token = NodeCrypto.randomBytes(32).toString("base64url");
  const session: NativeSession = {
    token,
    sessionId: `native-${NodeCrypto.randomBytes(8).toString("hex")}`,
    method: "bearer-access-token",
    scopes: details.scopes ?? ["read", "write"],
    subject: details.subject ?? "native-cli",
    ...(details.label === undefined ? {} : { label: details.label }),
    issuedAt: Date.now(),
    ...(details.expiresAt === undefined ? {} : { expiresAt: details.expiresAt }),
  };
  sessions.push(session);
  writeSessions(baseDir, sessions);
  return session;
};

export const revokeNativeSession = (baseDir: string, sessionId: string): boolean => {
  const sessions = readSessions(baseDir);
  const remaining = sessions.filter((row) => row.sessionId !== sessionId);
  if (remaining.length === sessions.length) return false;
  writeSessions(baseDir, remaining);
  return true;
};
