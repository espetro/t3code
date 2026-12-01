// @effect-diagnostics nodeBuiltinImport:off -- Native FTS index binds node builtins and sqlite.
import { Database, type BindValue } from "@cutils/sqlite/elf";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { type NativeSearchHit } from "./nativeSearchScan.ts";

export type { NativeSearchHit } from "./nativeSearchScan.ts";
export { scanNativeMessages } from "./nativeSearchScan.ts";

interface NativeDb {
  readonly run: (sql: string, params: ReadonlyArray<BindValue>) => void;
  readonly all: (sql: string, params: ReadonlyArray<BindValue>) => Array<Record<string, unknown>>;
  readonly exec: (sql: string) => void;
  readonly close: () => void;
}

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
    exec: (sql) => {
      node.exec(sql);
    },
    close: () => {
      node.close();
    },
  };
};

const searchDbPath = (baseDir: string) => NodePath.join(baseDir, "userdata", "native-search.sqlite");

const ensureSchema = (db: NativeDb) => {
  db.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS thread_messages USING fts5(
      threadId UNINDEXED,
      messageId UNINDEXED,
      projectId UNINDEXED,
      source UNINDEXED,
      createdAt UNINDEXED,
      text
    );`,
  );
};

const ftsQuery = (query: string): string => {
  const compact = query.trim().replace(/["']/g, " ").replace(/\s+/g, " ");
  if (compact.length === 0) return "";
  return `"${compact.replace(/"/g, "")}"`;
};

export const indexNativeMessage = (
  baseDir: string,
  input: {
    readonly threadId: string;
    readonly messageId: string;
    readonly projectId: string;
    readonly source: string;
    readonly createdAt: string | null;
    readonly text: string;
  },
) => {
  if (input.text.length === 0) return;
  NodeFS.mkdirSync(NodePath.dirname(searchDbPath(baseDir)), { recursive: true });
  const db = openDb(searchDbPath(baseDir));
  try {
    ensureSchema(db);
    db.run("DELETE FROM thread_messages WHERE messageId = ?", [input.messageId]);
    db.run(
      "INSERT INTO thread_messages (threadId, messageId, projectId, source, createdAt, text) VALUES (?, ?, ?, ?, ?, ?)",
      [
        input.threadId,
        input.messageId,
        input.projectId,
        input.source,
        input.createdAt ?? "",
        input.text,
      ],
    );
  } finally {
    db.close();
  }
};

export const searchNativeMessages = (
  baseDir: string,
  query: string,
  limit: number,
): Array<NativeSearchHit> | undefined => {
  const match = ftsQuery(query);
  if (match.length === 0) return [];
  const filename = searchDbPath(baseDir);
  if (!NodeFS.existsSync(filename)) return undefined;
  const db = openDb(filename);
  try {
    ensureSchema(db);
    const rows = db.all(
      `SELECT threadId, messageId, projectId, source, createdAt, snippet(thread_messages, 5, '', '', '…', 24) AS snippet
       FROM thread_messages
       WHERE thread_messages MATCH ?
       LIMIT ?`,
      [match, limit],
    );
    return rows.map((row) => {
      const messageId = String(Reflect.get(row, "messageId") ?? "");
      const createdAt = String(Reflect.get(row, "createdAt") ?? "");
      return {
        threadId: String(Reflect.get(row, "threadId") ?? ""),
        projectId: String(Reflect.get(row, "projectId") ?? ""),
        source: String(Reflect.get(row, "source") ?? "user"),
        snippet: String(Reflect.get(row, "snippet") ?? "").slice(0, 240),
        messageCreatedAt: createdAt.length === 0 ? null : createdAt,
        hits: 1,
        ...(messageId.length === 0 ? {} : { messageId }),
      };
    });
  } catch {
    return undefined;
  } finally {
    db.close();
  }
};
