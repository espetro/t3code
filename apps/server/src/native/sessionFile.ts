import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";

export type NativeSession = {
  readonly token: string;
};

const sessionPath = (baseDir: string) => NodePath.join(baseDir, "userdata", "native-sessions.json");

const readSessions = (baseDir: string): Array<NativeSession> => {
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(sessionPath(baseDir), "utf8"));
    if (!Array.isArray(parsed)) return [];
    const sessions: Array<NativeSession> = [];
    for (const row of parsed) {
      if (typeof row !== "object" || row === null) continue;
      const token = Reflect.get(row, "token");
      if (typeof token === "string") sessions.push({ token });
    }
    return sessions;
  } catch {
    return [];
  }
};

export const issueNativeSession = (baseDir: string): string => {
  NodeFS.mkdirSync(NodePath.join(baseDir, "userdata"), { recursive: true });
  // The lazy fallback server accepts one reusable development credential. Keep the
  // first native session stable so tokens issued by separate CLI invocations match it.
  const existing = readSessions(baseDir)[0];
  if (existing !== undefined) return existing.token;
  const token = NodeCrypto.randomBytes(24).toString("base64url");
  NodeFS.writeFileSync(sessionPath(baseDir), `${JSON.stringify([{ token }])}\n`);
  return token;
};

export const hasNativeSession = (baseDir: string, token: string): boolean =>
  readSessions(baseDir).some((row) => row.token === token);

export const sqlitePath = (baseDir: string) => NodePath.join(baseDir, "userdata", "statev2.sqlite");
