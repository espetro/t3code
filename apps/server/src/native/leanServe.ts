// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- Native host binds node:http directly.
/// <reference path="./sqliteShims.d.ts" />
import { Database } from "@cutils/sqlite/elf";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { ensureFallback, fallbackActive, proxyHttp, proxyWebSocketUpgrade } from "./fallback.ts";
import { SCHEMA_SNAPSHOT_SQL } from "./schemaSnapshot.ts";
import { hasNativeSession, issueNativeSession } from "./sessionFile.ts";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const SUBSCRIBE_THREAD = "orchestration.subscribeThread";
const DISPATCH_COMMAND = "orchestration.dispatchCommand";

interface NativeRuntimeOptions {
  readonly baseDir: string;
  readonly publicPort: number;
  readonly projectPath?: string;
  readonly desktopBootstrapSecret?: string;
  readonly desktopBootstrapToken?: string;
  readonly desktopReadinessSecret?: string;
}

interface Subscription {
  readonly socket: NodeNet.Socket;
  readonly requestId: unknown;
  readonly threadId: string;
  afterSequence: number;
}

interface EventRow {
  readonly sequence: number;
  readonly event_id: string;
  readonly stream_id: string;
  readonly event_type: string;
  readonly occurred_at: string;
  readonly payload_json: string;
}

interface WrittenEvent {
  readonly sequence: number;
  readonly streamVersion: number;
  readonly event: {
    readonly id: string;
    readonly type: string;
    readonly occurredAt: string;
    readonly payload: unknown;
  };
}

const subscriptions: Array<Subscription> = [];
const nativeTickets = new Map<string, number>();
const fallbackTickets = new Set<string>();

const issueNativeTicket = (): string => {
  const ticket = NodeCrypto.randomBytes(24).toString("base64url");
  nativeTickets.set(ticket, Date.now() + 60_000);
  return ticket;
};

const hasNativeTicket = (ticket: string): boolean => {
  const expiresAt = nativeTickets.get(ticket);
  if (expiresAt === undefined) return false;
  if (expiresAt > Date.now()) return true;
  nativeTickets.delete(ticket);
  return false;
};

const DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS = 12 * 60 * 60 * 1000;

const timingSafeStringEqual = (left: string, right: string): boolean => {
  const leftBuffer = Buffer.from(left, "utf8");
  const rightBuffer = Buffer.from(right, "utf8");
  return (
    leftBuffer.length === rightBuffer.length && NodeCrypto.timingSafeEqual(leftBuffer, rightBuffer)
  );
};

const hmacHex = (secret: string, value: string): string =>
  NodeCrypto.createHmac("sha256", secret).update(value).digest("hex");

const hasDesktopBootstrapToken = (options: NativeRuntimeOptions, token: string): boolean => {
  if (token.length === 0) return false;
  if (
    options.desktopBootstrapToken !== undefined &&
    timingSafeStringEqual(options.desktopBootstrapToken, token)
  ) {
    return true;
  }
  if (options.desktopBootstrapSecret === undefined) return false;
  const current = Math.floor(Date.now() / DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS);
  for (const window of [current - 1, current, current + 1]) {
    const expected = hmacHex(
      options.desktopBootstrapSecret,
      `t3-desktop-bootstrap:${String(window)}`,
    );
    if (timingSafeStringEqual(expected, token)) return true;
  }
  return false;
};

const hasNativeAccess = (options: NativeRuntimeOptions, token: string): boolean =>
  hasNativeSession(options.baseDir, token) || hasDesktopBootstrapToken(options, token);

const desktopReadinessProof = (secret: string, challenge: string): string =>
  hmacHex(secret, `t3-desktop-readiness:${challenge}`);

const sqlitePath = (baseDir: string) => NodePath.join(baseDir, "userdata", "statev2.sqlite");

const initializeSchema = (baseDir: string) => {
  const filename = sqlitePath(baseDir);
  NodeFS.mkdirSync(NodePath.dirname(filename), { recursive: true });
  if (NodeFS.existsSync(filename) && NodeFS.statSync(filename).size > 0) return;
  const db = Database.open(filename);
  try {
    const migrated = db
      .prepareRaw(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'",
      )
      .getOrNull([]);
    if (migrated === null) db.exec(SCHEMA_SNAPSHOT_SQL);
  } finally {
    db.close();
  }
};

const queryEvents = (baseDir: string, threadId: string, afterSequence: number) => {
  const db = Database.open(sqlitePath(baseDir));
  try {
    return db
      .prepareRaw(
        `SELECT sequence, event_id, stream_id, event_type, occurred_at, payload_json
         FROM orchestration_events
         WHERE aggregate_kind = 'thread' AND stream_id = ? AND sequence > ?
         ORDER BY sequence`,
      )
      .all([threadId, afterSequence]) as ReadonlyArray<EventRow>;
  } finally {
    db.close();
  }
};

const appendEvents = (
  baseDir: string,
  threadId: string,
  commandId: string,
  events: ReadonlyArray<{ id: string; type: string; occurredAt: string; payload: unknown }>,
) => {
  const db = Database.open(sqlitePath(baseDir));
  try {
    const versionRow = db
      .prepareRaw(
        "SELECT COALESCE(MAX(stream_version), 0) AS version FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ?",
      )
      .getOrNull([threadId]);
    const maxVersion =
      typeof versionRow === "object" && versionRow !== null
        ? Number(Reflect.get(versionRow, "version"))
        : 0;
    const insert = db.prepareRaw(
      `INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, command_id, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (?, 'thread', ?, ?, ?, ?, ?, 'provider', ?, '{}', 2)`,
    );
    const written: Array<WrittenEvent> = [];
    db.exec("BEGIN");
    try {
      for (let index = 0; index < events.length; index++) {
        const event = events[index];
        if (event === undefined) continue;
        const streamVersion = maxVersion + index + 1;
        const result = insert.run([
          event.id,
          threadId,
          streamVersion,
          event.type,
          event.occurredAt,
          commandId,
          JSON.stringify(event.payload),
        ]);
        written.push({ sequence: Number(result.lastInsertRowid), streamVersion, event });
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return written;
  } finally {
    db.close();
  }
};

const bearerToken = (header: string | undefined): string => {
  const match = /^Bearer\s+(\S+)/i.exec(header ?? "");
  return match === null ? "" : String(match[1]);
};

const sendHttp = (
  response: NodeHttp.ServerResponse,
  status: number,
  body: string,
  contentType: string,
) => {
  response.writeHead(status, {
    "content-type": contentType,
    "content-length": String(Buffer.byteLength(body)),
  });
  response.end(body);
};

const sendWsText = (socket: NodeNet.Socket, text: string) => {
  const payload = Buffer.from(text);
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.alloc(2);
    header.writeUInt8(0x81, 0);
    header.writeUInt8(length, 1);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header.writeUInt8(0x81, 0);
    header.writeUInt8(126, 1);
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header.writeUInt8(0x81, 0);
    header.writeUInt8(127, 1);
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(length, 6);
  }
  socket.write(Buffer.concat([header, payload]));
};

const sendRpc = (socket: NodeNet.Socket, message: unknown) => {
  sendWsText(socket, JSON.stringify(message));
};

const sendChunk = (socket: NodeNet.Socket, requestId: unknown, values: ReadonlyArray<unknown>) => {
  sendRpc(socket, { _tag: "Chunk", requestId, values });
};

const sendSuccess = (socket: NodeNet.Socket, requestId: unknown, value: unknown) => {
  sendRpc(socket, {
    _tag: "Exit",
    requestId,
    exit: { _tag: "Success", value },
  });
};

const sendFailure = (socket: NodeNet.Socket, requestId: unknown, message: string) => {
  sendRpc(socket, {
    _tag: "Exit",
    requestId,
    exit: {
      _tag: "Failure",
      cause: [{ _tag: "Fail", error: { message } }],
    },
  });
};

const unmask = (payload: Buffer, mask: Buffer): Buffer => {
  const out = Buffer.alloc(payload.length);
  for (let index = 0; index < payload.length; index++) {
    out.writeUInt8(payload.readUInt8(index) ^ mask.readUInt8(index % 4), index);
  }
  return out;
};

const eventForWire = (row: EventRow) => ({
  kind: "event" as const,
  sequence: row.sequence,
  event: {
    id: row.event_id,
    threadId: row.stream_id,
    type: row.event_type,
    occurredAt: row.occurred_at,
    payload: JSON.parse(row.payload_json) as unknown,
  },
});

const removeSocketSubscriptions = (socket: NodeNet.Socket) => {
  for (let index = subscriptions.length - 1; index >= 0; index--) {
    if (subscriptions[index]?.socket === socket) subscriptions.splice(index, 1);
  }
};

const publishWrittenEvents = (threadId: string, written: ReadonlyArray<WrittenEvent>) => {
  for (const subscription of subscriptions) {
    if (subscription.threadId !== threadId) continue;
    const items = written
      .filter((row) => row.sequence > subscription.afterSequence)
      .map((row) => ({
        kind: "event" as const,
        sequence: row.sequence,
        event: {
          id: row.event.id,
          threadId,
          type: row.event.type,
          occurredAt: row.event.occurredAt,
          payload: row.event.payload,
        },
      }));
    if (items.length === 0) continue;
    const last = written[written.length - 1];
    if (last !== undefined)
      subscription.afterSequence = Math.max(subscription.afterSequence, last.sequence);
    sendChunk(subscription.socket, subscription.requestId, items);
  }
};

const handleSubscribe = (
  socket: NodeNet.Socket,
  baseDir: string,
  requestId: unknown,
  payload: Record<string, unknown>,
) => {
  const threadId = String(payload.threadId ?? "");
  const afterSequence = Number(payload.afterSequence ?? 0);
  try {
    const rows = queryEvents(baseDir, threadId, afterSequence);
    for (let offset = 0; offset < rows.length; offset += 100) {
      sendChunk(socket, requestId, rows.slice(offset, offset + 100).map(eventForWire));
    }
    if (payload.requestCompletionMarker === true) {
      sendChunk(socket, requestId, [{ kind: "synchronized" }]);
    }
    const last = rows[rows.length - 1];
    subscriptions.push({
      socket,
      requestId,
      threadId,
      afterSequence: Math.max(afterSequence, last?.sequence ?? 0),
    });
  } catch (error) {
    sendFailure(socket, requestId, error instanceof Error ? error.message : String(error));
  }
};

const nowIso = () => new Date().toISOString();

const syntheticTurnEvents = (threadId: string, messageId: string) => {
  const now = nowIso();
  const suffix = NodeCrypto.randomBytes(8).toString("hex");
  const runId = `run:native:${suffix}`;
  const itemId = `item:native:${suffix}`;
  const run = {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    providerThreadId: null,
    userMessageId: messageId,
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
  };
  const item = {
    id: itemId,
    type: "assistant_message",
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    title: null,
    status: "completed",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    messageId: `message:native:${suffix}`,
    text: "Native fast path completed the turn.",
    streaming: false,
  };
  return [
    {
      id: `event:native:item:${suffix}`,
      type: "turn-item.updated",
      occurredAt: now,
      payload: item,
    },
    {
      id: `event:native:run:${suffix}`,
      type: "run.updated",
      occurredAt: now,
      payload: run,
    },
  ];
};

const closeForFallback = (
  socket: NodeNet.Socket,
  options: NativeRuntimeOptions,
  ticket: string,
) => {
  fallbackTickets.add(ticket);
  void ensureFallback(options).then(
    () => socket.end(),
    () => socket.destroy(),
  );
};

const handleDispatch = (
  socket: NodeNet.Socket,
  options: NativeRuntimeOptions,
  ticket: string,
  requestId: unknown,
  payload: Record<string, unknown>,
) => {
  if (payload.type !== "message.dispatch") {
    closeForFallback(socket, options, ticket);
    return;
  }
  try {
    const threadId = String(payload.threadId ?? "");
    const commandId = String(
      payload.commandId ?? `command:${NodeCrypto.randomBytes(8).toString("hex")}`,
    );
    const messageId = String(
      payload.messageId ?? `message:${NodeCrypto.randomBytes(8).toString("hex")}`,
    );
    const written = appendEvents(
      options.baseDir,
      threadId,
      commandId,
      syntheticTurnEvents(threadId, messageId),
    );
    publishWrittenEvents(threadId, written);
    sendSuccess(socket, requestId, { sequence: written[written.length - 1]?.sequence ?? 0 });
  } catch (error) {
    sendFailure(socket, requestId, error instanceof Error ? error.message : String(error));
  }
};

const handleRpcMessage = (
  socket: NodeNet.Socket,
  options: NativeRuntimeOptions,
  ticket: string,
  message: unknown,
) => {
  if (typeof message !== "object" || message === null) return;
  const tag = Reflect.get(message, "_tag");
  if (tag === "Ping") {
    sendRpc(socket, { _tag: "Pong" });
    return;
  }
  if (tag !== "Request") return;
  const requestId = Reflect.get(message, "id");
  const method = String(Reflect.get(message, "tag") ?? "");
  const rawPayload = Reflect.get(message, "payload");
  const payload: Record<string, unknown> = {};
  if (typeof rawPayload === "object" && rawPayload !== null && !Array.isArray(rawPayload)) {
    for (const key of Object.keys(rawPayload)) payload[key] = Reflect.get(rawPayload, key);
  }
  if (method === SUBSCRIBE_THREAD) {
    handleSubscribe(socket, options.baseDir, requestId, payload);
    return;
  }
  if (method === DISPATCH_COMMAND) {
    handleDispatch(socket, options, ticket, requestId, payload);
    return;
  }
  closeForFallback(socket, options, ticket);
};

const attachWebSocket = (
  socket: NodeNet.Socket,
  options: NativeRuntimeOptions,
  ticket: string,
  head: Buffer,
) => {
  let buffer = head.length === 0 ? Buffer.alloc(0) : Buffer.from(head);
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const second = buffer.readUInt8(1);
      const masked = (second & 0x80) !== 0;
      let offset = 2;
      let length = second & 0x7f;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskBytes = masked ? 4 : 0;
      if (buffer.length < offset + maskBytes + length) return;
      const opcode = buffer.readUInt8(0) & 0x0f;
      const mask = masked ? buffer.subarray(offset, offset + 4) : Buffer.alloc(4);
      const payload = buffer.subarray(offset + maskBytes, offset + maskBytes + length);
      buffer = buffer.subarray(offset + maskBytes + length);
      if (opcode === 8) {
        removeSocketSubscriptions(socket);
        socket.end();
        return;
      }
      if (opcode === 9) {
        const pong = Buffer.alloc(2 + payload.length);
        pong.writeUInt8(0x8a, 0);
        pong.writeUInt8(payload.length, 1);
        payload.copy(pong, 2);
        socket.write(pong);
        continue;
      }
      if (opcode !== 1) continue;
      const body = masked ? unmask(payload, mask) : payload;
      let decoded: unknown;
      try {
        decoded = JSON.parse(body.toString("utf8"));
      } catch {
        continue;
      }
      const messages = Array.isArray(decoded) ? decoded : [decoded];
      for (const item of messages) handleRpcMessage(socket, options, ticket, item);
    }
  });
  socket.once("close", () => removeSocketSubscriptions(socket));
};

const STATIC_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};

const staticRoots = (): ReadonlyArray<string> =>
  [
    NodePath.join(process.cwd(), "client"),
    NodePath.join(NodePath.dirname(process.execPath), "client"),
  ].filter((root) => NodeFS.existsSync(NodePath.join(root, "index.html")));

const staticFile = (pathname: string): string | undefined => {
  for (const root of staticRoots()) {
    const clean = pathname === "/" ? "/index.html" : pathname;
    const file = NodePath.normalize(NodePath.join(root, clean));
    if (!file.startsWith(NodePath.normalize(root))) continue;
    if (NodeFS.existsSync(file) && NodeFS.statSync(file).isFile()) return file;
    if (NodePath.extname(clean) === "") {
      const index = NodePath.join(root, "index.html");
      if (NodeFS.existsSync(index)) return index;
    }
  }
  return undefined;
};

const serveStatic = (response: NodeHttp.ServerResponse, pathname: string): boolean => {
  const file = staticFile(pathname);
  if (file === undefined) return false;
  const size = NodeFS.statSync(file).size;
  response.writeHead(200, {
    "content-type": STATIC_TYPES[NodePath.extname(file)] ?? "application/octet-stream",
    "content-length": String(size),
  });
  const stream = NodeFS.createReadStream(file);
  stream.on("data", (chunk: Buffer | string) => {
    response.write(chunk);
  });
  stream.once("end", () => response.end());
  stream.once("error", () => response.end());
  return true;
};

const proxyWhenReady = (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  options: NativeRuntimeOptions,
) => {
  void ensureFallback(options).then(
    (fallback) => proxyHttp(request, response, fallback),
    (error) => {
      sendHttp(
        response,
        502,
        error instanceof Error ? error.message : String(error),
        "text/plain; charset=utf-8",
      );
    },
  );
};

export const listenLean = (options: {
  readonly baseDir: string;
  readonly host: string;
  readonly port: number;
  readonly projectPath?: string;
  readonly desktopBootstrapSecret?: string;
  readonly desktopBootstrapToken?: string;
  readonly desktopReadinessSecret?: string;
}) => {
  initializeSchema(options.baseDir);
  const runtimeOptions: NativeRuntimeOptions = {
    baseDir: options.baseDir,
    publicPort: options.port,
    ...(options.projectPath === undefined ? {} : { projectPath: options.projectPath }),
    ...(options.desktopBootstrapSecret === undefined
      ? {}
      : { desktopBootstrapSecret: options.desktopBootstrapSecret }),
    ...(options.desktopBootstrapToken === undefined
      ? {}
      : { desktopBootstrapToken: options.desktopBootstrapToken }),
    ...(options.desktopReadinessSecret === undefined
      ? {}
      : { desktopReadinessSecret: options.desktopReadinessSecret }),
  };
  const server = NodeHttp.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/.well-known/t3/desktop-readiness") {
      const challenge = url.searchParams.get("challenge") ?? "";
      if (
        options.desktopReadinessSecret === undefined ||
        challenge.length === 0 ||
        challenge.length > 128
      ) {
        sendHttp(response, 404, "not found", "text/plain; charset=utf-8");
        return;
      }
      sendHttp(
        response,
        200,
        desktopReadinessProof(options.desktopReadinessSecret, challenge),
        "text/plain; charset=utf-8",
      );
      return;
    }
    if (
      request.method === "GET" &&
      !url.pathname.startsWith("/api/") &&
      !url.pathname.startsWith("/.well-known/") &&
      !url.pathname.startsWith("/oauth/")
    ) {
      if (serveStatic(response, url.pathname)) return;
      if (url.pathname === "/pair") {
        sendHttp(response, 200, "<!doctype html><title>pair</title>", "text/html; charset=utf-8");
        return;
      }
    }
    if (request.method === "POST" && url.pathname === "/api/auth/websocket-ticket") {
      const token = bearerToken(
        typeof request.headers.authorization === "string"
          ? request.headers.authorization
          : undefined,
      );
      if (!hasNativeAccess(runtimeOptions, token)) {
        sendHttp(response, 401, "unauthorized", "text/plain; charset=utf-8");
        return;
      }
      sendHttp(response, 200, JSON.stringify({ ticket: issueNativeTicket() }), "application/json");
      return;
    }
    proxyWhenReady(request, response, runtimeOptions);
  });

  server.on(
    "upgrade",
    (request: NodeHttp.IncomingMessage, socket: NodeNet.Socket, head: Buffer) => {
      const url = new URL(request.url ?? "/ws", "http://127.0.0.1");
      const ticket = url.searchParams.get("wsTicket") ?? "";
      const key = request.headers["sec-websocket-key"];
      const useFallback =
        fallbackTickets.has(ticket) || (fallbackActive() && !hasNativeTicket(ticket));
      if (useFallback) {
        void ensureFallback(runtimeOptions).then(
          (fallback) => proxyWebSocketUpgrade({ request, socket, head, fallback }),
          () => socket.destroy(),
        );
        return;
      }
      if (
        url.pathname !== "/ws" ||
        typeof key !== "string" ||
        key.length === 0 ||
        !hasNativeTicket(ticket)
      ) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const accept = NodeCrypto.createHash("sha1")
        .update(key + WS_GUID)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.setNoDelay(true);
      attachWebSocket(socket, runtimeOptions, ticket, head);
    },
  );
  return server;
};

export const runLeanServe = async (options: {
  readonly baseDir: string;
  readonly host: string;
  readonly port: number;
  readonly projectPath?: string;
  readonly desktopBootstrapSecret?: string;
  readonly desktopBootstrapToken?: string;
  readonly desktopReadinessSecret?: string;
  readonly desktopTelemetryControlFd?: number;
}) => {
  const token = issueNativeSession(options.baseDir);
  const server = listenLean(options);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => resolve());
  });
  if (options.desktopTelemetryControlFd !== undefined) {
    try {
      NodeFS.writeSync(
        options.desktopTelemetryControlFd,
        `${JSON.stringify({ version: 1, type: "serverReady" })}\n`,
      );
    } catch {
      // The desktop readiness HTTP probe remains available if the control channel is gone.
    }
  }
  process.stdout.write(
    `pairingUrl: http://${options.host}:${String(options.port)}/pair#token=${token}\n`,
  );
};
