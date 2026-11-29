// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Native session persistence binds node:fs directly.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";

export interface NativeSession {
  readonly token: string;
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
      sessions.push({
        token,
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
