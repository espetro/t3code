// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- Native host binds node:http directly.
/// <reference path="./sqliteShims.d.ts" />
import { Database } from "@cutils/sqlite/elf";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOs from "node:os";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { DEFAULT_SERVER_CONFIG_JSON } from "./defaultServerConfig.ts";
import { ensureFallback, fallbackActive, proxyHttp, proxyWebSocketUpgrade } from "./fallback.ts";
import {
  formatPrometheus,
  persistRuntimeStatus,
  setRuntimeListen,
} from "./nativeRuntimeStatus.ts";
import {
  allowFallbackHttp,
  allowFallbackWebSocket,
  hasNodeOrchestrationProjection,
} from "./nativeFrontDoor.ts";
import { SCHEMA_SNAPSHOT_SQL } from "./schemaSnapshot.ts";
import {
  approveConnectDevice,
  consumePairingLink,
  createPairingLink,
  ensureAuthSchema,
  issueAuthSession,
  listConnectDevices,
  listPairingLinks,
  revokeConnectDevice,
  verifyAuthSessionToken,
} from "./authStore.ts";
import {
  createAssetUrl,
  createUploadUrl,
  deleteAttachment,
  mimeFromPath,
  resolveAssetFile,
  storeUpload,
} from "./nativeAssets.ts";
import {
  appendCommandOutput,
  replaceCommandOutput,
  snapshotCommandOutput,
  subscribeCommandOutput,
} from "./nativeCommandOutput.ts";
import { gitDiff, readVcsSnapshot } from "./nativeGit.ts";
import { runNativeAgentTurn } from "./nativeAgent.ts";
import { spawnClaudeTurn } from "./nativeClaudeProvider.ts";
import { spawnCodexTurn } from "./nativeCodexProvider.ts";
import { indexNativeMessage, searchNativeMessages } from "./nativeSearch.ts";
import { scanNativeMessages } from "./nativeSearchScan.ts";
import { nativeFamilyThreads, nativeForkedThread } from "./nativeThreadFamily.ts";
import { readNativeWorkflowScript } from "./nativeWorkflowScript.ts";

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

interface ShellSubscription {
  readonly socket: NodeNet.Socket;
  readonly requestId: unknown;
  afterSequence: number;
}

interface NativeThreadRecord {
  readonly thread: Record<string, unknown>;
  readonly runs: Array<Record<string, unknown>>;
  readonly messages: Array<Record<string, unknown>>;
  readonly turnItems: Array<Record<string, unknown>>;
  readonly runtimeRequests: Array<Record<string, unknown>>;
  readonly checkpoints: Array<Record<string, unknown>>;
  readonly plans: Array<Record<string, unknown>>;
  readonly events: Array<{ readonly sequence: number; readonly event: Record<string, unknown> }>;
}

interface NativeShellState {
  readonly sequence: number;
  readonly projects: Array<Record<string, unknown>>;
  readonly threads: Array<NativeThreadRecord>;
}

const emptyNativeThreadCollections = () => ({
  runtimeRequests: [] as Array<Record<string, unknown>>,
  checkpoints: [] as Array<Record<string, unknown>>,
  plans: [] as Array<Record<string, unknown>>,
});

const hydrateNativeThreadRecord = (record: NativeThreadRecord): NativeThreadRecord => ({
  thread: record.thread,
  runs: record.runs ?? [],
  messages: record.messages ?? [],
  turnItems: record.turnItems ?? [],
  runtimeRequests: record.runtimeRequests ?? [],
  checkpoints: record.checkpoints ?? [],
  plans: record.plans ?? [],
  events: record.events ?? [],
});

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
const shellSubscriptions: Array<ShellSubscription> = [];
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

const envDevAuthToken = (): string | undefined => {
  const value = process.env.T3CODE_DEV_AUTH_TOKEN;
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length >= 32 ? trimmed : undefined;
};

const hasNativeAccess = (options: NativeRuntimeOptions, token: string): boolean => {
  if (verifyAuthSessionToken(options.baseDir, token) !== undefined) return true;
  if (hasDesktopBootstrapToken(options, token)) return true;
  const envToken = envDevAuthToken();
  return envToken !== undefined && timingSafeStringEqual(envToken, token);
};

const desktopReadinessProof = (secret: string, challenge: string): string =>
  hmacHex(secret, `t3-desktop-readiness:${challenge}`);

const NATIVE_AUTH_SCOPES = [
  "orchestration:read",
  "orchestration:operate",
  "settings:write",
  "providers:manage",
  "environment:maintain",
  "preview:operate",
  "diagnostics:read",
  "terminal:read",
  "terminal:operate",
  "source-control:write",
  "filesystem:read",
  "filesystem:write",
  "relay:read",
  "access:read",
  "access:write",
  "relay:write",
  "relay:configure",
] as const;

const environmentIdPath = (baseDir: string) => NodePath.join(baseDir, "userdata", "environment-id");

const nativeEnvironmentId = (baseDir: string): string => {
  NodeFS.mkdirSync(NodePath.dirname(environmentIdPath(baseDir)), { recursive: true });
  try {
    const existing = NodeFS.readFileSync(environmentIdPath(baseDir), "utf8").trim();
    if (existing.length > 0) return existing;
  } catch {
    // Create it below.
  }
  const created = NodeCrypto.randomUUID();
  try {
    NodeFS.writeFileSync(environmentIdPath(baseDir), `${created}\n`, { flag: "wx" });
    return created;
  } catch {
    return NodeFS.readFileSync(environmentIdPath(baseDir), "utf8").trim();
  }
};

const nativeSessionCookieName = (options: NativeRuntimeOptions): string => {
  if (options.desktopBootstrapToken !== undefined)
    return `t3_session_${String(options.publicPort)}`;
  const instanceHash = NodeCrypto.createHash("sha256")
    .update(NodePath.join(options.baseDir, "userdata"))
    .digest("hex")
    .slice(0, 12);
  return `t3_session_${String(options.publicPort)}_${instanceHash}`;
};

const nativeAuthDescriptor = (options: NativeRuntimeOptions) => {
  const desktop = options.desktopBootstrapToken !== undefined;
  return {
    policy: desktop ? "desktop-managed-local" : "loopback-browser",
    bootstrapMethods: desktop ? ["desktop-bootstrap"] : ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-access-token", "dpop-access-token"],
    sessionCookieName: nativeSessionCookieName(options),
    serverUpdateScope: "environment:maintain",
  };
};

const nativeEnvironmentDescriptor = (options: NativeRuntimeOptions) => ({
  environmentId: nativeEnvironmentId(options.baseDir),
  label: NodePath.basename(process.cwd()) || "T3 Code",
  platform: {
    os:
      process.platform === "darwin"
        ? "darwin"
        : process.platform === "linux"
          ? "linux"
          : process.platform === "win32"
            ? "windows"
            : "unknown",
    arch: process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : "other",
  },
  serverVersion: "0.1.13",
  orchestrationProtocolVersion: 2,
  capabilities: {
    repositoryIdentity: true,
    connectionProbe: true,
    attachmentUploads: true,
    accessTokenRenewal: true,
    questionAttachments: true,
    fileAttachments: { maxUploadBytes: 100 * 1024 * 1024 },
    pullRequests: true,
    pullRequestChecks: true,
    issues: true,
    linkedThreadRefreshes: true,
    issueLinkedThreads: true,
    issueTrackerAccounts: true,
    sideChats: true,
    vcsBranchStatus: true,
    inlineMessageContext: true,
    requiredWorktreeBootstrap: true,
    threadSettlement: true,
    threadAutoSettlement: true,
    storageCleanup: true,
    storageCleanupRun: true,
    databaseStorage: true,
    otlpEndpointCheck: true,
    secretSourceCheck: true,
    projectWorktreeCleanup: true,
    settledWorktreeCleanup: true,
    worktreesDirectory: true,
    threadAutoSettlementScope: true,
    threadRestartContinuation: true,
    projectSettingsOverrides: true,
    projectProviderInstanceOverrides: true,
    threadSnooze: true,
    threadForceStop: true,
    environmentThemes: true,
    usageLimitSources: true,
    providerWorkspaceSnapshotsOnDemand: true,
    modelCatalogRefresh: true,
    usagePriceOverrides: true,
    usageModelAliases: true,
    threadPinning: true,
    threadPinReorder: true,
    shellThreadFamilies: true,
    shellOlderSettled: true,
    agentFeedback: true,
  },
});

const cookieToken = (header: string | undefined, name: string): string => {
  if (header === undefined) return "";
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return "";
};

const readRequestBody = (request: NodeHttp.IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.once("error", reject);
  });

const sendAuthInvalid = (response: NodeHttp.ServerResponse) => {
  sendHttp(
    response,
    401,
    JSON.stringify({
      _tag: "EnvironmentAuthInvalidError",
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: `native:${NodeCrypto.randomBytes(8).toString("hex")}`,
    }),
    "application/json",
  );
};

const handleTokenExchange = async (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  options: NativeRuntimeOptions,
): Promise<void> => {
  // DPoP is proof-of-possession cryptography; keep it on the compatibility server
  // until the native implementation validates the proof instead of ignoring it.
  if (typeof request.headers.dpop === "string") {
    sendAuthInvalid(response);
    return;
  }
  const body = await readRequestBody(request);
  const form = new URLSearchParams(body);
  const subjectToken = form.get("subject_token") ?? "";
  if (
    form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:token-exchange" ||
    form.get("requested_token_type") !== "urn:ietf:params:oauth:token-type:access_token" ||
    !hasNativeAccess(options, subjectToken)
  ) {
    sendAuthInvalid(response);
    return;
  }
  const issuedSession = issueAuthSession(options.baseDir, { ttlMs: 3600 * 1000 });
  const issued = { token: issuedSession.token, expiresIn: 3600 };
  const requestedScope = form.get("scope");
  sendHttp(
    response,
    200,
    JSON.stringify({
      access_token: issued.token,
      issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
      token_type: "Bearer",
      expires_in: issued.expiresIn,
      scope:
        requestedScope !== null && requestedScope.trim().length > 0
          ? requestedScope
          : NATIVE_AUTH_SCOPES.join(" "),
    }),
    "application/json",
  );
};

const handleBrowserSession = async (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  options: NativeRuntimeOptions,
): Promise<void> => {
  const body = await readRequestBody(request);
  let credential = "";
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null) {
      const value = Reflect.get(parsed, "credential");
      if (typeof value === "string") credential = value;
    }
  } catch {
    // Invalid JSON is an invalid credential below.
  }
  // A pairing credential is a one-time grant consumed on exchange. A still-valid
  // session token also passes so an already paired client can re-exchange.
  const grant = consumePairingLink(options.baseDir, credential);
  if (grant === undefined && !hasNativeAccess(options, credential)) {
    sendAuthInvalid(response);
    return;
  }
  const issuedSession = issueAuthSession(options.baseDir, {
    method: "browser-session-cookie",
    ...(grant === undefined ? {} : { subject: grant.subject, scopes: grant.scopes }),
    ttlMs: 30 * 24 * 60 * 60 * 1000,
  });
  const issued = { token: issuedSession.token, expiresIn: 30 * 24 * 60 * 60 };
  const expiresAt = new Date(Date.now() + issued.expiresIn * 1000);
  const payload = JSON.stringify({
    authenticated: true,
    scopes: NATIVE_AUTH_SCOPES,
    permissions: NATIVE_AUTH_SCOPES,
    sessionMethod: "browser-session-cookie",
    expiresAt: expiresAt.toISOString(),
  });
  response.writeHead(200, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(payload)),
    "set-cookie": `${nativeSessionCookieName(options)}=${issued.token}; Path=/; HttpOnly; SameSite=Lax; Expires=${expiresAt.toUTCString()}`,
  });
  response.end(payload);
};

const handleAuthSession = (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  options: NativeRuntimeOptions,
) => {
  const authorization =
    typeof request.headers.authorization === "string" ? request.headers.authorization : undefined;
  const bearer = bearerToken(authorization);
  const cookie = cookieToken(
    typeof request.headers.cookie === "string" ? request.headers.cookie : undefined,
    nativeSessionCookieName(options),
  );
  const token = bearer.length > 0 ? bearer : cookie;
  const auth = nativeAuthDescriptor(options);
  if (!hasNativeAccess(options, token)) {
    sendHttp(response, 200, JSON.stringify({ authenticated: false, auth }), "application/json");
    return;
  }
  const stored = verifyAuthSessionToken(options.baseDir, token);
  const sessionMethod = bearer.length > 0 ? "bearer-access-token" : "browser-session-cookie";
  sendHttp(
    response,
    200,
    JSON.stringify({
      authenticated: true,
      auth,
      scopes: NATIVE_AUTH_SCOPES,
      permissions: NATIVE_AUTH_SCOPES,
      sessionMethod,
      sessionId: NodeCrypto.createHash("sha256").update(token).digest("hex"),
      ...(stored?.expiresAt === undefined
        ? {}
        : { expiresAt: new Date(stored.expiresAt).toISOString() }),
    }),
    "application/json",
  );
};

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

const countRows = (baseDir: string, table: string): number => {
  if (!/^[A-Za-z0-9_]+$/.test(table)) return 0;
  try {
    const db = Database.open(sqlitePath(baseDir));
    try {
      const row = db.prepareRaw(`SELECT COUNT(*) AS count FROM ${table}`).getOrNull([]);
      return typeof row === "object" && row !== null ? Number(Reflect.get(row, "count")) : 0;
    } finally {
      db.close();
    }
  } catch {
    return 0;
  }
};

const nativeShellStatePath = (baseDir: string) =>
  NodePath.join(baseDir, "userdata", "native-shell.json");

// Existing Node installs keep their projection rows. Native-shell.json must not
// hide them. Official 0.1.10 stores occupancy in v1 projection_projects plus
// v2 orchestration_v2_projection_threads (v1 projection_threads can be empty).
const shellHistoryCache = new Map<string, boolean>();

const hasShellState = (baseDir: string): boolean => {
  if (shellHistoryCache.get(baseDir) === true) return true;
  const next = hasNodeOrchestrationProjection(
    countRows(baseDir, "projection_projects"),
    countRows(baseDir, "projection_threads") +
      countRows(baseDir, "orchestration_v2_projection_threads"),
  );
  if (next) shellHistoryCache.set(baseDir, true);
  return next;
};

const liveForeignServerPid = (baseDir: string): number | undefined => {
  const filename = NodePath.join(baseDir, "userdata", "server-runtime.json");
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(filename, "utf8"));
    const pid =
      typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "pid") : undefined;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
      return undefined;
    }
    process.kill(pid, 0);
    return pid;
  } catch {
    return undefined;
  }
};

const nativeShellJournalPath = (baseDir: string) =>
  NodePath.join(baseDir, "userdata", "native-shell-journal.jsonl");

const nativeShellStateCache: Record<string, NativeShellState | undefined> = {};
const nativeShellPendingWrites: Record<string, NativeShellState | undefined> = {};
const nativeShellWriteTimers: Record<string, ReturnType<typeof setTimeout> | undefined> = {};
let nativeShellExitHookInstalled = false;

const flushNativeShellState = (baseDir: string) => {
  const pending = nativeShellPendingWrites[baseDir];
  if (pending === undefined) return;
  delete nativeShellPendingWrites[baseDir];
  NodeFS.mkdirSync(NodePath.dirname(nativeShellStatePath(baseDir)), { recursive: true });
  NodeFS.writeFileSync(nativeShellStatePath(baseDir), JSON.stringify(pending));
  // The snapshot now covers every journaled mutation. Both writes are synchronous and
  // back-to-back, so no mutation can interleave and lose its journal entry. The cached
  // descriptor keeps its position across truncation, so it is reopened for the next write.
  try {
    const openFd = nativeShellJournalFds[baseDir];
    if (openFd !== undefined) {
      try {
        NodeFS.closeSync(openFd);
      } catch {
        // Already closed.
      }
      delete nativeShellJournalFds[baseDir];
    }
    NodeFS.writeFileSync(nativeShellJournalPath(baseDir), "");
  } catch {
    // A missing journal directory is recreated by the next journaled mutation.
  }
};

const flushAllNativeShellStates = () => {
  for (const baseDir of Object.keys(nativeShellPendingWrites)) {
    flushNativeShellState(baseDir);
  }
};

const readNativeShellState = (baseDir: string): NativeShellState => {
  const cached = nativeShellStateCache[baseDir];
  if (cached !== undefined) return cached;
  const file = nativeShellStatePath(baseDir);
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(file, "utf8")) as unknown;
    if (typeof parsed === "object" && parsed !== null) {
      const projects = Reflect.get(parsed, "projects");
      const threads = Reflect.get(parsed, "threads");
      const state = {
        sequence: Number(Reflect.get(parsed, "sequence") ?? 0),
        projects: Array.isArray(projects) ? (projects as Array<Record<string, unknown>>) : [],
        threads: Array.isArray(threads)
          ? (threads as Array<NativeThreadRecord>).map(hydrateNativeThreadRecord)
          : [],
      };
      nativeShellStateCache[baseDir] = state;
      replayNativeShellJournal(baseDir, state);
      return state;
    }
  } catch {
    // Missing or malformed state starts empty; the next mutation rewrites it atomically enough
    // for the single-process native host.
  }
  const empty: NativeShellState = { sequence: 0, projects: [], threads: [] };
  nativeShellStateCache[baseDir] = empty;
  replayNativeShellJournal(baseDir, empty);
  return empty;
};

// The journal is the durability frontier: every mutation is appended synchronously before
// the mutation is visible to clients, while the full snapshot write stays debounced. Entries
// are incremental - the batch's events plus a fixed set of mutable thread fields - so the
// write cost stays constant as threads grow. On startup the snapshot loads first and journal
// entries past its sequence re-apply.
const NATIVE_THREAD_PATCH_KEYS: ReadonlyArray<string> = [
  "title",
  "status",
  "activeRunId",
  "latestRunId",
  "latestVisibleMessage",
  "latestUserMessageAt",
  "updatedAt",
  "settledOverride",
  "settledAt",
  "unsettledAt",
  "archivedAt",
  "deletedAt",
  "pinnedAt",
  "pinOrderKey",
  "snoozedUntil",
  "snoozedAt",
  "lastVisitedAt",
];

const nativeThreadPatch = (thread: Record<string, unknown>): Record<string, unknown> => {
  const patch: Record<string, unknown> = {};
  for (const key of NATIVE_THREAD_PATCH_KEYS) {
    if (key in thread) patch[key] = Reflect.get(thread, key);
  }
  return patch;
};

const upsertById = (
  rows: Array<Record<string, unknown>>,
  value: Record<string, unknown>,
) => {
  const id = Reflect.get(value, "id");
  const index = rows.findIndex((row) => Reflect.get(row, "id") === id);
  if (index >= 0) rows[index] = value;
  else rows.push(value);
};

const applyNativeJournalEvent = (
  state: NativeShellState,
  threadId: string,
  sequence: number,
  event: Record<string, unknown>,
) => {
  const type = String(Reflect.get(event, "type") ?? "");
  const payload = Reflect.get(event, "payload");
  if (type === "thread.created" && typeof payload === "object" && payload !== null) {
    if (findNativeThread(state, threadId) === undefined) {
      state.threads.push({
        thread: payload as Record<string, unknown>,
        runs: [],
        messages: [],
        turnItems: [],
        ...emptyNativeThreadCollections(),
        events: [],
      });
    }
  }
  const record = findNativeThread(state, threadId);
  if (record === undefined) return;
  if (typeof payload === "object" && payload !== null) {
    const row = payload as Record<string, unknown>;
    if (type === "message.updated") upsertById(record.messages, row);
    else if (type === "run.created" || type === "run.updated") upsertById(record.runs, row);
    else if (type === "turn-item.updated") upsertById(record.turnItems, row);
    else if (type.startsWith("thread.")) Reflect.set(record, "thread", { ...record.thread, ...row });
  }
  record.events.push({ sequence, event });
};

const replayNativeShellJournal = (baseDir: string, state: NativeShellState) => {
  let lines: ReadonlyArray<string>;
  try {
    lines = NodeFS.readFileSync(nativeShellJournalPath(baseDir), "utf8").split("\n");
  } catch {
    return;
  }
  for (const line of lines) {
    if (line.length === 0) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      // A truncated final line is the expected outcome of a crash mid-append.
      continue;
    }
    if (typeof entry !== "object" || entry === null) continue;
    const sequence = Number(Reflect.get(entry, "sequence") ?? 0);
    if (sequence <= 0) continue;
    const threadId = String(Reflect.get(entry, "threadId") ?? "");
    const rows = Reflect.get(entry, "events");
    if (Array.isArray(rows)) {
      for (const row of rows as Array<Record<string, unknown>>) {
        const event = Reflect.get(row, "event");
        const eventSequence = Number(Reflect.get(row, "sequence") ?? sequence);
        if (typeof event === "object" && event !== null) {
          applyNativeJournalEvent(state, threadId, eventSequence, event as Record<string, unknown>);
        }
      }
    }
    const patch = Reflect.get(entry, "threadPatch");
    if (typeof patch === "object" && patch !== null) {
      const record = findNativeThread(state, threadId);
      if (record !== undefined) {
        for (const key of Object.keys(patch as Record<string, unknown>)) {
          Reflect.set(record.thread, key, Reflect.get(patch, key));
        }
      }
    }
    const project = Reflect.get(entry, "project");
    if (typeof project === "object" && project !== null) {
      const id = Reflect.get(project, "id");
      const index = state.projects.findIndex((candidate) => Reflect.get(candidate, "id") === id);
      if (index >= 0) state.projects[index] = project as Record<string, unknown>;
      else state.projects.push(project as Record<string, unknown>);
    }
    if (sequence > state.sequence) Reflect.set(state, "sequence", sequence);
  }
  // Turns whose completion died with the process can never finish; mark them interrupted so
  // threads do not reload stuck in a running state.
  for (const record of state.threads) {
    if (Reflect.get(record.thread, "activeRunId") === null) continue;
    for (const run of record.runs) {
      if (Reflect.get(run, "status") === "running" || Reflect.get(run, "status") === "queued") {
        Reflect.set(run, "status", "error");
        Reflect.set(run, "completedAt", new Date().toISOString());
      }
    }
    Reflect.set(record.thread, "activeRunId", null);
    if (Reflect.get(record.thread, "status") === "running") {
      Reflect.set(record.thread, "status", "error");
    }
  }
};

const nativeShellJournalFds: Record<string, number | undefined> = {};

const nativeShellJournalWrite = (baseDir: string, line: string) => {
  const path = nativeShellJournalPath(baseDir);
  let fd = nativeShellJournalFds[baseDir];
  if (fd === undefined) {
    fd = NodeFS.openSync(path, "a");
    nativeShellJournalFds[baseDir] = fd;
  }
  try {
    NodeFS.writeSync(fd, line);
  } catch {
    // The journal position may be wrong after a truncation retry; reopen once.
    try {
      NodeFS.closeSync(fd);
    } catch {
      // Already closed.
    }
    delete nativeShellJournalFds[baseDir];
    const reopened = NodeFS.openSync(path, "a");
    nativeShellJournalFds[baseDir] = reopened;
    NodeFS.writeSync(reopened, line);
  }
};

const journalNativeShellMutation = (
  baseDir: string,
  sequence: number,
  mutation: {
    readonly thread?: NativeThreadRecord;
    readonly threadId?: string;
    readonly events?: ReadonlyArray<{ readonly sequence: number; readonly event: Record<string, unknown> }>;
    readonly project?: Record<string, unknown>;
  },
) => {
  try {
    NodeFS.mkdirSync(NodePath.dirname(nativeShellJournalPath(baseDir)), { recursive: true });
    const entry: Record<string, unknown> = { sequence };
    if (mutation.threadId !== undefined) entry.threadId = mutation.threadId;
    if (mutation.events !== undefined) entry.events = mutation.events;
    if (mutation.thread !== undefined) {
      entry.threadId = Reflect.get(mutation.thread.thread, "id");
      entry.threadPatch = nativeThreadPatch(mutation.thread.thread);
    }
    if (mutation.project !== undefined) entry.project = mutation.project;
    nativeShellJournalWrite(baseDir, `${JSON.stringify(entry)}\n`);
  } catch {
    // Journal failure degrades to the debounced snapshot rather than losing the mutation.
  }
};

const nativeProjectionJsonCache: Record<string, string | undefined> = {};

const writeNativeShellState = (
  baseDir: string,
  state: NativeShellState,
  mutation?: {
    readonly thread?: NativeThreadRecord;
    readonly threadId?: string;
    readonly events?: ReadonlyArray<{
      readonly sequence: number;
      readonly event: Record<string, unknown>;
    }>;
    readonly project?: Record<string, unknown>;
  },
) => {
  if (mutation !== undefined && state.sequence > 0) {
    journalNativeShellMutation(baseDir, state.sequence, mutation);
  }
  nativeShellStateCache[baseDir] = state;
  nativeShellPendingWrites[baseDir] = state;
  for (const key of Object.keys(nativeProjectionJsonCache)) {
    delete nativeProjectionJsonCache[key];
  }
  const existing = nativeShellWriteTimers[baseDir];
  if (existing !== undefined) clearTimeout(existing);
  nativeShellWriteTimers[baseDir] = setTimeout(() => {
    delete nativeShellWriteTimers[baseDir];
    flushNativeShellState(baseDir);
  }, 50);
  if (!nativeShellExitHookInstalled) {
    nativeShellExitHookInstalled = true;
    process.once("exit", flushAllNativeShellStates);
    // The exit hook does not run for signal termination in every embedder, so flush
    // explicitly before exiting on the common shutdown signals.
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.once(signal, () => {
        flushAllNativeShellStates();
        process.exit(128 + (signal === "SIGINT" ? 2 : 15));
      });
    }
  }
};

const nativeShellSnapshot = (baseDir: string) => {
  const state = readNativeShellState(baseDir);
  return {
    schemaVersion: 2,
    snapshotSequence: state.sequence,
    threads: state.threads
      .filter(
        (record) =>
          Reflect.get(record.thread, "archivedAt") === null &&
          Reflect.get(record.thread, "deletedAt") === null,
      )
      .map(nativeThreadShell),
    archivedThreads: [],
    projects: state.projects,
    olderSettled: {
      before: new Date().toISOString(),
      asOfSequence: state.sequence,
      counts: [],
    },
    projectIdentities: "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU",
  };
};

const nativeThreadShell = (record: NativeThreadRecord): Record<string, unknown> => {
  const thread = record.thread;
  return {
    ...thread,
    latestRunId: Reflect.get(thread, "latestRunId") ?? null,
    activeRunId: Reflect.get(thread, "activeRunId") ?? null,
    status: Reflect.get(thread, "status") ?? "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: Reflect.get(thread, "latestVisibleMessage") ?? null,
    latestUserMessageAt: Reflect.get(thread, "latestUserMessageAt") ?? null,
    hasActionableProposedPlan: false,
    itemCount: record.turnItems.length,
    visibleItemCount: record.turnItems.length,
  };
};

const nativeThreadProjection = (record: NativeThreadRecord) => ({
  thread: record.thread,
  runs: record.runs,
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: record.runtimeRequests,
  messages: record.messages,
  plans: record.plans,
  turnItems: record.turnItems,
  checkpointScopes: record.checkpoints.map((checkpoint) => ({
    id: Reflect.get(checkpoint, "id"),
    threadId: Reflect.get(record.thread, "id"),
    repositoryPath: Reflect.get(checkpoint, "repositoryPath") ?? null,
  })),
  checkpoints: record.checkpoints,
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: record.turnItems.map((item, index) => ({
    position: index,
    visibility: "local",
    sourceThreadId: Reflect.get(item, "threadId"),
    sourceItemId: Reflect.get(item, "id"),
    item,
  })),
  updatedAt: Reflect.get(record.thread, "updatedAt") ?? new Date().toISOString(),
});

const publishNativeThreadEvents = (
  threadId: string,
  written: ReadonlyArray<{ readonly sequence: number; readonly event: Record<string, unknown> }>,
) => {
  for (const subscription of subscriptions) {
    if (subscription.threadId !== threadId) continue;
    const items = written
      .filter((row) => row.sequence > subscription.afterSequence)
      .map((row) => ({ kind: "event" as const, sequence: row.sequence, event: row.event }));
    if (items.length === 0) continue;
    const last = written[written.length - 1];
    if (last !== undefined)
      subscription.afterSequence = Math.max(subscription.afterSequence, last.sequence);
    sendChunk(subscription.socket, subscription.requestId, items);
  }
};

const publishNativeShellThread = (
  sequence: number,
  record: NativeThreadRecord,
  location: "active" | "archive" = "active",
) => {
  for (const subscription of shellSubscriptions) {
    if (sequence <= subscription.afterSequence) continue;
    subscription.afterSequence = sequence;
    sendChunk(subscription.socket, subscription.requestId, [
      { kind: "thread.updated", sequence, location, thread: nativeThreadShell(record) },
    ]);
  }
};

const findNativeThread = (
  state: NativeShellState,
  threadId: string,
): NativeThreadRecord | undefined =>
  state.threads.find((record) => Reflect.get(record.thread, "id") === threadId);

const appendNativeThreadEvents = (
  baseDir: string,
  state: NativeShellState,
  record: NativeThreadRecord,
  events: ReadonlyArray<{ readonly type: string; readonly payload: unknown }>,
): number => {
  let sequence = state.sequence;
  const written: Array<{ sequence: number; event: Record<string, unknown> }> = [];
  for (const input of events) {
    sequence += 1;
    const event = {
      id: NodeCrypto.randomUUID(),
      threadId: String(Reflect.get(record.thread, "id")),
      type: input.type,
      occurredAt: new Date().toISOString(),
      payload: input.payload,
    };
    record.events.push({ sequence, event });
    written.push({ sequence, event });
  }
  const next: NativeShellState = { ...state, sequence };
  writeNativeShellState(baseDir, next, {
    thread: record,
    threadId: String(Reflect.get(record.thread, "id")),
    events: written,
  });
  try {
    appendEvents(
      baseDir,
      String(Reflect.get(record.thread, "id")),
      String(written[0]?.event.id ?? NodeCrypto.randomUUID()),
      written.map((row) => ({
        id: String(Reflect.get(row.event, "id")),
        type: String(Reflect.get(row.event, "type")),
        occurredAt: String(Reflect.get(row.event, "occurredAt")),
        payload: Reflect.get(row.event, "payload"),
      })),
    );
  } catch {
    // Dual-write is best-effort: native-shell.json remains the live store.
  }
  for (const row of written) {
    if (String(Reflect.get(row.event, "type")) !== "message.updated") continue;
    const payload = Reflect.get(row.event, "payload");
    if (typeof payload !== "object" || payload === null) continue;
    const text = Reflect.get(payload, "text");
    const messageId = Reflect.get(payload, "id");
    if (typeof text !== "string" || typeof messageId !== "string") continue;
    try {
      indexNativeMessage(baseDir, {
        threadId: String(Reflect.get(record.thread, "id") ?? ""),
        messageId,
        projectId: String(Reflect.get(record.thread, "projectId") ?? ""),
        source: Reflect.get(payload, "role") === "assistant" ? "assistant" : "user",
        createdAt: typeof Reflect.get(payload, "createdAt") === "string"
          ? String(Reflect.get(payload, "createdAt"))
          : null,
        text,
      });
    } catch {
      // FTS is best-effort; scanNativeMessages still covers the in-memory store.
    }
  }
  publishNativeThreadEvents(String(Reflect.get(record.thread, "id")), written);
  return sequence;
};

const nativeTurnItemBase = (
  id: string,
  threadId: string,
  runId: string,
  ordinal: number,
  now: string,
) => ({
  id,
  threadId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
});

const ensureNativeScratchProject = (baseDir: string): string => {
  const workspaceRoot = NodePath.join(baseDir, "scratch");
  NodeFS.mkdirSync(workspaceRoot, { recursive: true });
  const state = readNativeShellState(baseDir);
  for (const project of state.projects) {
    if (Reflect.get(project, "workspaceRoot") === workspaceRoot) {
      return String(Reflect.get(project, "id"));
    }
  }
  const now = new Date().toISOString();
  const projectId = NodeCrypto.randomUUID();
  const project = {
    id: projectId,
    title: "No project",
    workspaceRoot,
    repositoryIdentity: null,
    defaultModelSelection: null,
    projectIcon: { kind: "lucide", name: "message-square-dashed", color: "gray" },
    scripts: [],
    createdAt: now,
    updatedAt: now,
  };
  const next: NativeShellState = {
    ...state,
    sequence: state.sequence + 1,
    projects: [...state.projects, project],
  };
  writeNativeShellState(baseDir, next, { project });
  for (const subscription of shellSubscriptions) {
    if (next.sequence <= subscription.afterSequence) continue;
    subscription.afterSequence = next.sequence;
    sendChunk(subscription.socket, subscription.requestId, [
      { kind: "project.updated", sequence: next.sequence, project },
    ]);
  }
  return projectId;
};

const emptyShellSnapshot = () => ({
  schemaVersion: 2,
  snapshotSequence: 0,
  threads: [],
  archivedThreads: [],
  projects: [],
  olderSettled: {
    before: new Date().toISOString(),
    asOfSequence: 0,
    counts: [],
  },
  // SHA-256 of the empty input, base64url encoded: no project identities.
  projectIdentities: "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU",
});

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

const replaceTemplateStrings = (value: unknown, options: NativeRuntimeOptions) => {
  if (typeof value === "string") {
    return value
      .split("__T3_CWD__")
      .join(process.cwd())
      .split("__T3_BASE__")
      .join(options.baseDir)
      .split("__T3_HOME__")
      .join(NodeOs.homedir())
      .split("__T3_HOSTNAME__")
      .join(NodeOs.hostname());
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      value[index] = replaceTemplateStrings(value[index], options);
    }
    return value;
  }
  if (typeof value !== "object" || value === null) return value;
  for (const key of Object.keys(value)) {
    Reflect.set(value, key, replaceTemplateStrings(Reflect.get(value, key), options));
  }
  return value;
};

const replaceCheckedAt = (value: unknown, now: string) => {
  if (Array.isArray(value)) {
    for (const item of value) replaceCheckedAt(item, now);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  for (const key of Object.keys(value)) {
    const child = Reflect.get(value, key);
    if (key === "checkedAt" && typeof child === "string") Reflect.set(value, key, now);
    else replaceCheckedAt(child, now);
  }
};

const binaryOnPath = (name: string): boolean => {
  const pathValue = process.env.PATH ?? "";
  const delimiter = process.platform === "win32" ? ";" : ":";
  const extensions = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const directory of pathValue.split(delimiter)) {
    if (directory.length === 0) continue;
    for (const extension of extensions) {
      if (NodeFS.existsSync(NodePath.join(directory, `${name}${extension}`))) return true;
    }
  }
  return false;
};

const probeBinaryVersion = (name: string): string | undefined => {
  try {
    const result = NodeChildProcess.spawnSync(name, ["--version"], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const line = (typeof result.stdout === "string" ? result.stdout : "").split("\n")[0]?.trim();
    return line !== undefined && line.length > 0 ? line.slice(0, 80) : undefined;
  } catch {
    return undefined;
  }
};

const overlayNativeSettings = (config: Record<string, unknown>, baseDir: string) => {
  const file = NodePath.join(baseDir, "userdata", "settings.json");
  if (!NodeFS.existsSync(file)) return;
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return;
    const current = Reflect.get(config, "settings");
    if (typeof current === "object" && current !== null) {
      Object.assign(current as Record<string, unknown>, parsed as Record<string, unknown>);
    } else {
      Reflect.set(config, "settings", parsed);
    }
  } catch {
    // Leave the generated defaults.
  }
};

const nativeServerConfig = (options: NativeRuntimeOptions): Record<string, unknown> => {
  const now = new Date().toISOString();
  const config = replaceTemplateStrings(JSON.parse(DEFAULT_SERVER_CONFIG_JSON), options) as Record<
    string,
    unknown
  >;
  const environment = Reflect.get(config, "environment");
  if (typeof environment === "object" && environment !== null) {
    Reflect.set(environment, "environmentId", nativeEnvironmentId(options.baseDir));
    Reflect.set(environment, "label", NodeOs.hostname());
  }
  Reflect.set(config, "auth", nativeAuthDescriptor(options));
  Reflect.set(config, "cwd", process.cwd());
  Reflect.set(
    config,
    "keybindingsConfigPath",
    NodePath.join(options.baseDir, "userdata", "keybindings.json"),
  );
  const observability = Reflect.get(config, "observability");
  if (typeof observability === "object" && observability !== null) {
    Reflect.set(
      observability,
      "logsDirectoryPath",
      NodePath.join(options.baseDir, "userdata", "logs"),
    );
  }
  Reflect.set(config, "scratchWorkspaceRoot", NodePath.join(options.baseDir, "scratch"));
  Reflect.set(config, "newProjectsRoot", NodePath.join(options.baseDir, "projects"));
  Reflect.set(config, "serverTime", now);
  const providers = Reflect.get(config, "providers");
  if (
    Array.isArray(providers) &&
    !providers.some((provider) => Reflect.get(provider, "instanceId") === "devReplay")
  ) {
    providers.unshift({
      instanceId: "devReplay",
      driver: "acpRegistry",
      displayName: "Replay (dev)",
      showInteractionModeToggle: false,
      reportsContextWindow: false,
      supportedRuntimeModes: ["full-access"],
      enabled: true,
      installed: true,
      version: "native",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: now,
      models: [
        {
          slug: "replay",
          name: "Replay",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    });
  }
  const aiConfig = nativeAiConfig();
  if (aiConfig !== undefined && Array.isArray(providers)) {
    providers.splice(1, 0, {
      instanceId: "openaiCompatible",
      driver: "openaiCompatible",
      displayName: "OpenAI-compatible",
      showInteractionModeToggle: false,
      reportsContextWindow: false,
      supportedRuntimeModes: ["full-access"],
      enabled: true,
      installed: true,
      version: "native",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: now,
      models: [
        {
          slug: aiConfig.model,
          name: aiConfig.model,
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    });
  }
  if (Array.isArray(providers) && binaryOnPath("codex")) {
    providers.splice(1, 0, {
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      showInteractionModeToggle: false,
      reportsContextWindow: true,
      supportedRuntimeModes: ["full-access"],
      enabled: true,
      installed: true,
      version: probeBinaryVersion("codex") ?? "native",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: now,
      models: [
        { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, isDefault: true, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    });
  }
  if (Array.isArray(providers) && binaryOnPath("claude")) {
    providers.splice(1, 0, {
      instanceId: "claude",
      driver: "claudeAgent",
      displayName: "Claude Code",
      showInteractionModeToggle: false,
      reportsContextWindow: true,
      supportedRuntimeModes: ["full-access", "supervised"],
      enabled: true,
      installed: true,
      version: probeBinaryVersion("claude") ?? "native",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: now,
      models: [
        { slug: "sonnet", name: "Sonnet", isCustom: false, isDefault: true, capabilities: null },
        { slug: "opus", name: "Opus", isCustom: false, isDefault: false, capabilities: null },
        { slug: "haiku", name: "Haiku", isCustom: false, isDefault: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    });
  }
  const settings = Reflect.get(config, "settings");
  if (typeof settings === "object" && settings !== null) {
    const instances = Reflect.get(settings, "providerInstances");
    if (
      typeof instances === "object" &&
      instances !== null &&
      binaryOnPath("claude") &&
      Reflect.get(instances, "claude") === undefined
    ) {
      Reflect.set(instances, "claude", {
        driver: "claudeAgent",
        displayName: "Claude Code",
        enabled: true,
        config: { source: "local" },
      });
    }
    if (
      typeof instances === "object" &&
      instances !== null &&
      Reflect.get(instances, "devReplay") === undefined
    ) {
      Reflect.set(instances, "devReplay", {
        driver: "acpRegistry",
        displayName: "Replay (dev)",
        enabled: true,
        config: { source: "local" },
      });
    }
    if (
      typeof instances === "object" &&
      instances !== null &&
      aiConfig !== undefined &&
      Reflect.get(instances, "openaiCompatible") === undefined
    ) {
      Reflect.set(instances, "openaiCompatible", {
        driver: "openaiCompatible",
        displayName: "OpenAI-compatible",
        enabled: true,
        config: { source: "local" },
      });
    }
  }
  overlayNativeSettings(config, options.baseDir);
  replaceCheckedAt(config, now);
  return config;
};

const nativeDeviceState = () => {
  const androidSdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  const androidAvailable = androidSdk !== undefined && androidSdk.length > 0;
  return {
  supportsHostRetry: true,
  supportsToolUpdate: true,
  supportsToolInspection: true,
  supportsEasHosts: true,
  supportsSimlockHosts: true,
  hostStatus: "disabled",
  hostStatuses: {},
  devices: [],
  sessions: [],
  onboardingCompleted: false,
  agentAccessEnabled: false,
  hubBasePath: "/api/device-hub",
  revision: 0,
  hosts: [
    {
      id: "local",
      label: "This machine",
      platforms: [
        {
          platform: "ios",
          available: process.platform === "darwin",
          reason:
            process.platform === "darwin"
              ? null
              : "iOS Simulators need macOS with Xcode.",
        },
        {
          platform: "android",
          available: androidAvailable,
          reason: androidAvailable
            ? null
            : "Android SDK was not found. Install it with Android Studio or set ANDROID_HOME to your SDK directory.",
        },
      ],
      tools: {
        hub: { requiredVersion: "0.26.1", installedVersions: [], runningVersion: null },
        agent: { requiredVersion: "0.21.41", installedVersions: [], runningVersion: null },
      },
      hubInstalled: false,
      agentDeviceInstalled: false,
      kind: "local",
    },
  ],
  easHosts: [],
  simlockHosts: [],
};
};

const nativeLifecycleEvents = (options: NativeRuntimeOptions): Array<Record<string, unknown>> => {
  const config = nativeServerConfig(options);
  const environment = Reflect.get(config, "environment");
  const projectName = NodePath.basename(process.cwd()) || "T3 Code";
  return [
    {
      version: 1,
      sequence: 1,
      type: "welcome",
      payload: { environment, cwd: process.cwd(), projectName },
    },
    {
      version: 1,
      sequence: 2,
      type: "ready",
      payload: { at: new Date().toISOString(), environment },
    },
  ];
};

const nativeAuthAccessSnapshot = (baseDir: string) => {
  const now = new Date().toISOString();
  return {
    version: 1,
    revision: 1,
    type: "snapshot",
    payload: {
      pairingLinks: listPairingLinks(baseDir).map((link) => ({
        id: link.id,
        subject: link.subject,
        scopes: link.scopes,
        createdAt: new Date(link.createdAt).toISOString(),
        expiresAt: new Date(link.expiresAt).toISOString(),
        ...(link.label === null ? {} : { label: link.label }),
      })),
      clientSessions: [
        {
          sessionId: `native-${NodeCrypto.randomBytes(32).toString("hex")}`,
          subject: "native-browser-session",
          scopes: [
            "orchestration:read",
            "orchestration:operate",
            "terminal:operate",
            "relay:read",
            "access:read",
            "access:write",
            "relay:write",
          ],
          permissions: NATIVE_AUTH_SCOPES,
          method: "browser-session-cookie",
          client: { label: "Browser session", deviceType: "unknown" },
          issuedAt: now,
          expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
          lastConnectedAt: now,
          connected: true,
          current: true,
        },
      ],
      connectDevices: listConnectDevices(baseDir).map((device) => ({
        proofKeyThumbprint: device.proofKeyThumbprint,
        verificationCode: device.verificationCode,
        ...(device.client === null ? {} : { client: device.client }),
        approvedAt: device.approvedAt,
      })),
    },
  };
};

const bearerToken = (header: string | undefined): string => {
  const match = /^Bearer\s+(\S+)/i.exec(header ?? "");
  return match === null ? "" : String(match[1]);
};

const nativeRequestCredential = (
  request: NodeHttp.IncomingMessage,
  options: NativeRuntimeOptions,
): string => {
  const bearer = bearerToken(
    typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
  );
  if (bearer.length > 0) return bearer;
  return cookieToken(
    typeof request.headers.cookie === "string" ? request.headers.cookie : undefined,
    nativeSessionCookieName(options),
  );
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

const wsTextHeader = (length: number): Buffer => {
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
  return header;
};

const socketWritable = (socket: NodeNet.Socket): boolean =>
  !socket.destroyed && socket.writable;

const sendWsText = (socket: NodeNet.Socket, text: string) => {
  if (!socketWritable(socket)) return;
  const payload = Buffer.from(text);
  try {
    socket.write(Buffer.concat([wsTextHeader(payload.length), payload]));
  } catch {
    // Client gone; turn completion must not depend on delivery.
  }
};

const sendWsTextParts = (socket: NodeNet.Socket, parts: ReadonlyArray<string>) => {
  const buffers = parts.map((part) => Buffer.from(part));
  let length = 0;
  for (let index = 0; index < buffers.length; index += 1) {
    length += buffers[index]?.length ?? 0;
  }
  if (!socketWritable(socket)) return;
  try {
    socket.write(wsTextHeader(length));
    for (let index = 0; index < buffers.length; index += 1) {
      const buffer = buffers[index];
      if (buffer !== undefined) socket.write(buffer);
    }
  } catch {
    // Client gone; turn completion must not depend on delivery.
  }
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
  for (let index = shellSubscriptions.length - 1; index >= 0; index--) {
    if (shellSubscriptions[index]?.socket === socket) shellSubscriptions.splice(index, 1);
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
  const state = readNativeShellState(baseDir);
  const record = findNativeThread(state, threadId);
  if (record === undefined) {
    sendFailure(socket, requestId, "Thread not found.");
    return;
  }
  if (payload.afterSequence === undefined || afterSequence < state.sequence) {
    // Snapshot projections are immutable for a given state sequence; every mutation goes
    // through writeNativeShellState, which clears this cache. Serializing once and framing
    // the cached JSON in parts keeps multi-client fanout from re-walking the object graph.
    const cacheKey = `${baseDir}:${threadId}`;
    let projectionJson = nativeProjectionJsonCache[cacheKey];
    if (projectionJson === undefined) {
      projectionJson = JSON.stringify(nativeThreadProjection(record));
      nativeProjectionJsonCache[cacheKey] = projectionJson;
    }
    sendWsTextParts(socket, [
      `{"_tag":"Chunk","requestId":${JSON.stringify(requestId)},"values":[{"kind":"snapshot","snapshotSequence":${String(state.sequence)},"projection":`,
      projectionJson,
      "]}",
    ]);
  } else {
    const rows = record.events.filter((row) => row.sequence > afterSequence);
    for (let offset = 0; offset < rows.length; offset += 100) {
      sendChunk(
        socket,
        requestId,
        rows
          .slice(offset, offset + 100)
          .map((row) => ({ kind: "event", sequence: row.sequence, event: row.event })),
      );
    }
  }
  if (payload.requestCompletionMarker === true) {
    sendChunk(socket, requestId, [{ kind: "synchronized" }]);
  }
  subscriptions.push({ socket, requestId, threadId, afterSequence: state.sequence });
};

const nowIso = () => new Date().toISOString();

interface NativeAiConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly model: string;
}

const nativeAiConfig = (): NativeAiConfig | undefined => {
  const apiKey = process.env.CAUCE_AI_API_KEY ?? process.env.OPENAI_API_KEY ?? "";
  if (apiKey.length === 0) return undefined;
  const baseUrl = (
    process.env.CAUCE_AI_BASE_URL ??
    process.env.OPENAI_BASE_URL ??
    "https://api.openai.com/v1"
  ).replace(/\/+$/, "");
  return {
    apiKey,
    baseUrl,
    model: process.env.CAUCE_AI_MODEL ?? process.env.OPENAI_MODEL ?? "gpt-4o-mini",
  };
};

const fetchNativeAssistantText = async (
  history: ReadonlyArray<{ readonly role: string; readonly content: string }>,
  onPartial?: (text: string) => void,
): Promise<{ readonly text: string; readonly error: boolean }> => {
  const config = nativeAiConfig();
  if (config === undefined) {
    const last = history[history.length - 1];
    return { text: `Replay (dev) received: ${last?.content ?? ""}`, error: false };
  }
  try {
    const response = await fetch(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: config.model,
        stream: true,
        messages: [
          {
            role: "system",
            content:
              "You are a coding agent running inside T3 Code. Answer concisely and directly.",
          },
          ...history.map((message) => ({ role: message.role, content: message.content })),
        ],
      }),
    });
    if (!response.ok) {
      return { text: `Provider error (${String(response.status)}).`, error: true };
    }
    if (response.body === null) {
      return { text: "Provider returned an empty response.", error: true };
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    let text = "";
    let done = false;
    while (!done) {
      const next = await reader.read();
      if (next.done === true) break;
      buffered += decoder.decode(next.value, { stream: true });
      for (;;) {
        const boundary = buffered.indexOf("\n\n");
        if (boundary < 0) break;
        const frame = buffered.slice(0, boundary);
        buffered = buffered.slice(boundary + 2);
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") {
            done = true;
            break;
          }
          let chunk: unknown;
          try {
            chunk = JSON.parse(data);
          } catch {
            continue;
          }
          const choices =
            typeof chunk === "object" && chunk !== null ? Reflect.get(chunk, "choices") : undefined;
          const first = Array.isArray(choices)
            ? (choices[0] as Record<string, unknown> | undefined)
            : undefined;
          const delta = first === undefined ? undefined : Reflect.get(first, "delta");
          const piece =
            typeof delta === "object" && delta !== null ? Reflect.get(delta, "content") : undefined;
          if (typeof piece === "string" && piece.length > 0) {
            text += piece;
            if (onPartial !== undefined) onPartial(text);
          }
        }
      }
    }
    if (text.length > 0) return { text, error: false };
    return { text: "Provider returned an empty response.", error: true };
  } catch (error) {
    return {
      text: `Provider request failed: ${error instanceof Error ? error.message : String(error)}`,
      error: true,
    };
  }
};

// Turns complete asynchronously: the dispatch response carries the user message and the
// running run, and the assistant completion lands as follow-up events. Chaining per thread
// keeps event order correct when a follow-up is dispatched before the prior turn finishes.
const nativeTurnChains: Record<string, Promise<void> | undefined> = {};

// Live provider child processes per thread, so thread.stop kills real work
// instead of only flipping status.
const nativeTurnProcesses: Record<string, { kill: (signal?: string) => void } | undefined> = {};

const completeNativeAssistantTurn = async (
  baseDir: string,
  threadId: string,
  runId: string,
  assistantMessageId: string,
  history: ReadonlyArray<{ readonly role: string; readonly content: string }>,
): Promise<void> => {
  const state = readNativeShellState(baseDir);
  const record = findNativeThread(state, threadId);
  if (record === undefined) return;
  const startNow = nowIso();
  const thread = record.thread;
  const run = record.runs.find((candidate) => Reflect.get(candidate, "id") === runId);
  const assistantMessage: Record<string, unknown> = {
    createdBy: "agent",
    creationSource: "provider",
    id: assistantMessageId,
    threadId,
    runId,
    nodeId: null,
    role: "assistant",
    text: "",
    attachments: [],
    streaming: true,
    createdAt: startNow,
    updatedAt: startNow,
  };
  const assistantItem: Record<string, unknown> = {
    ...nativeTurnItemBase(NodeCrypto.randomUUID(), threadId, runId, record.turnItems.length, startNow),
    type: "assistant_message",
    phase: "final_answer",
    messageId: assistantMessageId,
    text: "",
    streaming: true,
  };
  record.messages.push(assistantMessage);
  record.turnItems.push(assistantItem);
  // Streaming partials publish through the normal event path but throttle to one persisted
  // update per interval, so journal cost stays flat no matter how small the SSE chunks are.
  let lastEmit = 0;
  const emitPartial = (text: string) => {
    const nowMs = Date.now();
    if (nowMs - lastEmit < 250) return;
    lastEmit = nowMs;
    const partialAt = nowIso();
    Reflect.set(assistantMessage, "text", text);
    Reflect.set(assistantMessage, "updatedAt", partialAt);
    Reflect.set(assistantItem, "text", text);
    const partialSequence = appendNativeThreadEvents(baseDir, readNativeShellState(baseDir), record, [
      { type: "message.updated", payload: { ...assistantMessage } },
      { type: "turn-item.updated", payload: { ...assistantItem } },
    ]);
    publishNativeShellThread(partialSequence, record);
  };
  const aiConfig = nativeAiConfig();
  const threadProjectId = String(Reflect.get(thread, "projectId") ?? "");
  const projectRows = (Reflect.get(state, "projects") ?? []) as ReadonlyArray<Record<string, unknown>>;
  const projectRow = projectRows.find((row) => Reflect.get(row, "id") === threadProjectId);
  const workspace =
    projectRow !== undefined && typeof Reflect.get(projectRow, "workspaceRoot") === "string"
      ? String(Reflect.get(projectRow, "workspaceRoot"))
      : NodePath.join(baseDir, "scratch");
  NodeFS.mkdirSync(workspace, { recursive: true });
  const providerInstance = String(Reflect.get(thread, "providerInstanceId") ?? "devReplay");
  const useClaude = providerInstance === "claude" && binaryOnPath("claude");
  const useCodex = providerInstance === "codex" && binaryOnPath("codex");
  const useAgent = !useClaude && !useCodex && aiConfig !== undefined && providerInstance !== "devReplay";
  const claudeModel = (() => {
    const selection = Reflect.get(thread, "modelSelection");
    const model =
      typeof selection === "object" && selection !== null ? Reflect.get(selection, "model") : undefined;
    return typeof model === "string" && model !== "replay" ? model : undefined;
  })();
  const result = useClaude
    ? await (async () => {
        const priorSession = Reflect.get(thread, "activeProviderThreadId");
        const claudeResult = await spawnClaudeTurn({
          cwd: workspace,
          prompt: history[history.length - 1]?.content ?? "",
          ...(claudeModel === undefined ? {} : { model: claudeModel }),
          ...(typeof priorSession === "string" && priorSession.length > 0
            ? { sessionId: priorSession }
            : {}),
          runtimeMode: String(Reflect.get(thread, "runtimeMode") ?? "full-access"),
          onSpawn: (processHandle) => {
            nativeTurnProcesses[threadId] = processHandle;
          },
          onText: emitPartial,
          onToolEvent: (event) => {
            const itemNow = nowIso();
            const item: Record<string, unknown> = {
              ...nativeTurnItemBase(
                NodeCrypto.randomUUID(),
                threadId,
                runId,
                record.turnItems.length,
                itemNow,
              ),
              ...(event.kind === "command"
                ? { type: "command_execution", input: event.detail, title: event.title }
                : event.kind === "file-change"
                  ? { type: "file_change", fileName: event.detail, title: event.title }
                  : { type: "command_execution", input: event.detail, title: event.title }),
            };
            record.turnItems.push(item);
            const toolSequence = appendNativeThreadEvents(
              baseDir,
              readNativeShellState(baseDir),
              record,
              [{ type: "turn-item.updated", payload: { ...item } }],
            );
            publishNativeShellThread(toolSequence, record);
          },
        });
        if (claudeResult.sessionId !== undefined) {
          Reflect.set(thread, "activeProviderThreadId", claudeResult.sessionId);
        }
        return { text: claudeResult.text, error: claudeResult.error };
      })()
    : useCodex
      ? await (async () => {
          const priorSession = Reflect.get(thread, "activeProviderThreadId");
          const codexResult = await spawnCodexTurn({
            cwd: workspace,
            prompt: history[history.length - 1]?.content ?? "",
            ...(claudeModel === undefined ? {} : { model: claudeModel }),
            ...(typeof priorSession === "string" && priorSession.length > 0
              ? { sessionId: priorSession }
              : {}),
            runtimeMode: String(Reflect.get(thread, "runtimeMode") ?? "full-access"),
            onSpawn: (processHandle) => {
              nativeTurnProcesses[threadId] = processHandle;
            },
            onText: emitPartial,
            onToolEvent: (event) => {
              const itemNow = nowIso();
              const item: Record<string, unknown> = {
                ...nativeTurnItemBase(
                  NodeCrypto.randomUUID(),
                  threadId,
                  runId,
                  record.turnItems.length,
                  itemNow,
                ),
                ...(event.kind === "command"
                  ? { type: "command_execution", input: event.detail, title: event.title }
                  : event.kind === "file-change"
                    ? { type: "file_change", fileName: event.detail, title: event.title }
                    : { type: "command_execution", input: event.detail, title: event.title }),
              };
              if (event.kind === "command") {
                replaceCommandOutput(threadId, String(Reflect.get(item, "id") ?? ""), "", true);
              }
              record.turnItems.push(item);
              const toolSequence = appendNativeThreadEvents(
                baseDir,
                readNativeShellState(baseDir),
                record,
                [{ type: "turn-item.updated", payload: { ...item } }],
              );
              publishNativeShellThread(toolSequence, record);
            },
          });
          if (codexResult.sessionId !== undefined) {
            Reflect.set(thread, "activeProviderThreadId", codexResult.sessionId);
          }
          return { text: codexResult.text, error: codexResult.error };
        })()
    : !useAgent
      ? providerInstance === "devReplay"
        ? {
            text: `Replay (dev) received: ${history[history.length - 1]?.content ?? ""}`,
            error: false,
          }
        : await fetchNativeAssistantText(history, emitPartial)
      : await (async () => {
          const toolItems: Array<Record<string, unknown>> = [];
          let lastCommandItemId: string | undefined;
          const agentResult = await runNativeAgentTurn({
            apiKey: aiConfig.apiKey,
            baseUrl: aiConfig.baseUrl,
            model: aiConfig.model,
            workspace,
            history,
            onText: emitPartial,
            onToolEvent: (event) => {
              if (event.kind !== "command" && event.kind !== "file-change") return;
              const itemNow = nowIso();
              const itemId = NodeCrypto.randomUUID();
              const item: Record<string, unknown> = {
                ...nativeTurnItemBase(
                  itemId,
                  threadId,
                  runId,
                  record.turnItems.length + toolItems.length,
                  itemNow,
                ),
                ...(event.kind === "command"
                  ? { type: "command_execution", input: event.detail, title: event.title, output: "" }
                  : { type: "file_change", fileName: event.detail, title: event.title }),
              };
              if (event.kind === "command") {
                lastCommandItemId = itemId;
                replaceCommandOutput(threadId, itemId, "", true);
              }
              toolItems.push(item);
              record.turnItems.push(item);
              const toolSequence = appendNativeThreadEvents(
                baseDir,
                readNativeShellState(baseDir),
                record,
                [{ type: "turn-item.updated", payload: { ...item } }],
              );
              publishNativeShellThread(toolSequence, record);
            },
            onCommandChunk: (chunk) => {
              if (lastCommandItemId === undefined) return;
              appendCommandOutput(threadId, lastCommandItemId, chunk.chunk, !chunk.done);
              const item = record.turnItems.find(
                (candidate) => Reflect.get(candidate, "id") === lastCommandItemId,
              );
              if (item !== undefined && chunk.chunk.length > 0) {
                Reflect.set(item, "output", `${String(Reflect.get(item, "output") ?? "")}${chunk.chunk}`);
              }
            },
          });
          return { text: agentResult.text, error: agentResult.error };
        })();
  const now = nowIso();
  Reflect.set(assistantMessage, "text", result.text);
  Reflect.set(assistantMessage, "streaming", false);
  Reflect.set(assistantMessage, "updatedAt", now);
  Reflect.set(assistantItem, "text", result.text);
  Reflect.set(assistantItem, "streaming", false);
  const completedRun = {
    ...(run ?? {}),
    id: runId,
    threadId,
    status: result.error ? "error" : "completed",
    completedAt: now,
  };
  if (run !== undefined) {
    const index = record.runs.indexOf(run);
    record.runs[index] = completedRun;
  } else {
    record.runs.push(completedRun);
  }
  Reflect.set(thread, "updatedAt", now);
  Reflect.set(thread, "activeRunId", null);
  Reflect.set(thread, "status", result.error ? "error" : "completed");
  Reflect.set(thread, "latestVisibleMessage", {
    id: assistantMessageId,
    role: "assistant",
    text: result.text,
    updatedAt: now,
  });
  const checkpoint = {
    id: `checkpoint:${runId}`,
    threadId,
    runId,
    createdAt: now,
    kind: "turn",
    repositoryPath:
      projectRow !== undefined ? Reflect.get(projectRow, "workspaceRoot") ?? null : null,
  };
  record.checkpoints.push(checkpoint);
  Reflect.set(completedRun, "checkpointId", checkpoint.id);
  const sequence = appendNativeThreadEvents(baseDir, readNativeShellState(baseDir), record, [
    { type: "message.updated", payload: { ...assistantMessage } },
    { type: "turn-item.updated", payload: { ...assistantItem } },
    { type: "run.updated", payload: completedRun },
    { type: "checkpoint.created", payload: checkpoint },
  ]);
  publishNativeShellThread(sequence, record);
};

const queueNativeAssistantTurn = (
  baseDir: string,
  threadId: string,
  runId: string,
  assistantMessageId: string,
  history: ReadonlyArray<{ readonly role: string; readonly content: string }>,
) => {
  const prior = nativeTurnChains[threadId] ?? Promise.resolve();
  nativeTurnChains[threadId] = prior
    .then(() => completeNativeAssistantTurn(baseDir, threadId, runId, assistantMessageId, history))
    .catch(() => undefined)
    .finally(() => {
      nativeTurnProcesses[threadId] = undefined;
    });
};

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
  if (
    payload.type !== "thread.create" &&
    payload.type !== "message.dispatch" &&
    payload.type !== "thread.visit" &&
    payload.type !== "thread.settle" &&
    payload.type !== "thread.unsettle" &&
    payload.type !== "thread.archive" &&
    payload.type !== "thread.unarchive" &&
    payload.type !== "thread.pin" &&
    payload.type !== "thread.unpin" &&
    payload.type !== "thread.snooze" &&
    payload.type !== "thread.unsnooze" &&
    payload.type !== "thread.delete" &&
    payload.type !== "thread.stop" &&
    payload.type !== "thread.model-selection.set" &&
    payload.type !== "checkpoint.rollback" &&
    payload.type !== "thread.fork"
  ) {
    closeForFallback(socket, options, ticket);
    return;
  }
  try {
    const state = readNativeShellState(options.baseDir);
    const now = new Date().toISOString();
    if (payload.type === "thread.visit") {
      const record = findNativeThread(state, String(payload.threadId ?? ""));
      if (record === undefined) {
        sendFailure(socket, requestId, "Thread not found.");
        return;
      }
      if (typeof payload.visitedAt === "string")
        Reflect.set(record.thread, "lastVisitedAt", payload.visitedAt);
      const sequence = appendNativeThreadEvents(options.baseDir, state, record, [
        { type: "thread.visited", payload: record.thread },
      ]);
      publishNativeShellThread(sequence, record);
      sendSuccess(socket, requestId, { sequence });
      return;
    }
    if (
      payload.type === "thread.settle" ||
      payload.type === "thread.unsettle" ||
      payload.type === "thread.archive" ||
      payload.type === "thread.unarchive"
    ) {
      const record = findNativeThread(state, String(payload.threadId ?? ""));
      if (record === undefined) {
        sendFailure(socket, requestId, "Thread not found.");
        return;
      }
      const type = payload.type;
      const location = type === "thread.archive" ? "archive" : "active";
      if (type === "thread.settle") {
        Reflect.set(record.thread, "settledOverride", "settled");
        Reflect.set(record.thread, "settledAt", payload.settledAt ?? now);
      } else if (type === "thread.unsettle") {
        Reflect.set(record.thread, "settledOverride", "active");
        Reflect.set(record.thread, "settledAt", null);
        Reflect.set(record.thread, "unsettledAt", now);
      } else if (type === "thread.archive") {
        Reflect.set(record.thread, "archivedAt", now);
      } else {
        Reflect.set(record.thread, "archivedAt", null);
      }
      Reflect.set(record.thread, "updatedAt", now);
      const eventType =
        type === "thread.settle"
          ? "thread.settled"
          : type === "thread.unsettle"
            ? "thread.unsettled"
            : type === "thread.archive"
              ? "thread.archived"
              : "thread.unarchived";
      const sequence = appendNativeThreadEvents(options.baseDir, state, record, [
        { type: eventType, payload: record.thread },
      ]);
      publishNativeShellThread(sequence, record, location);
      sendSuccess(socket, requestId, { sequence });
      return;
    }
    if (
      payload.type === "thread.pin" ||
      payload.type === "thread.unpin" ||
      payload.type === "thread.snooze" ||
      payload.type === "thread.unsnooze" ||
      payload.type === "thread.delete" ||
      payload.type === "thread.stop"
    ) {
      const record = findNativeThread(state, String(payload.threadId ?? ""));
      if (record === undefined) {
        sendFailure(socket, requestId, "Thread not found.");
        return;
      }
      const type = payload.type;
      let eventType = "";
      if (type === "thread.pin") {
        Reflect.set(record.thread, "pinnedAt", now);
        Reflect.set(
          record.thread,
          "pinOrderKey",
          typeof payload.orderKey === "string" ? payload.orderKey : null,
        );
        eventType = "thread.pinned";
      } else if (type === "thread.unpin") {
        Reflect.set(record.thread, "pinnedAt", null);
        Reflect.set(record.thread, "pinOrderKey", null);
        eventType = "thread.unpinned";
      } else if (type === "thread.snooze") {
        Reflect.set(record.thread, "snoozedUntil", payload.snoozedUntil ?? null);
        Reflect.set(record.thread, "snoozedAt", now);
        eventType = "thread.snoozed";
      } else if (type === "thread.unsnooze") {
        Reflect.set(record.thread, "snoozedUntil", null);
        Reflect.set(record.thread, "snoozedAt", null);
        eventType = "thread.unsnoozed";
      } else if (type === "thread.delete") {
        if (
          payload.onlyIfUnused === true &&
          (record.runs.length > 0 || record.messages.length > 0)
        ) {
          sendSuccess(socket, requestId, { sequence: state.sequence });
          return;
        }
        Reflect.set(record.thread, "deletedAt", now);
        eventType = "thread.deleted";
      } else {
        // Kill the live provider process first: interrupting a turn means the
        // child stops now, not when it feels like it. The turn chain settles the
        // run state when the process exits.
        const liveProcess = nativeTurnProcesses[String(Reflect.get(record.thread, "id") ?? payload.threadId ?? "")];
        if (liveProcess !== undefined) {
          liveProcess.kill("SIGTERM");
          setTimeout(() => {
            try {
              liveProcess.kill("SIGKILL");
            } catch {
              // Already gone.
            }
          }, 3_000);
        }
        Reflect.set(record.thread, "activeRunId", null);
        if (Reflect.get(record.thread, "status") !== "completed") {
          Reflect.set(record.thread, "status", "idle");
        }
      }
      Reflect.set(record.thread, "updatedAt", now);
      const sequence = appendNativeThreadEvents(
        options.baseDir,
        state,
        record,
        eventType.length === 0 ? [] : [{ type: eventType, payload: record.thread }],
      );
      publishNativeShellThread(sequence, record);
      sendSuccess(socket, requestId, { sequence });
      return;
    }
    if (payload.type === "thread.model-selection.set") {
      const record = findNativeThread(state, String(payload.threadId ?? ""));
      if (record === undefined) {
        sendFailure(socket, requestId, "Thread not found.");
        return;
      }
      const modelSelection =
        typeof payload.modelSelection === "object" && payload.modelSelection !== null
          ? payload.modelSelection
          : record.thread.modelSelection;
      Reflect.set(record.thread, "modelSelection", modelSelection);
      if (typeof modelSelection === "object" && modelSelection !== null) {
        Reflect.set(
          record.thread,
          "providerInstanceId",
          Reflect.get(modelSelection, "instanceId") ?? Reflect.get(record.thread, "providerInstanceId"),
        );
      }
      Reflect.set(record.thread, "updatedAt", now);
      const sequence = appendNativeThreadEvents(options.baseDir, state, record, [
        { type: "thread.model-selection.set", payload: record.thread },
      ]);
      publishNativeShellThread(sequence, record);
      sendSuccess(socket, requestId, { sequence });
      return;
    }
    if (payload.type === "checkpoint.rollback") {
      const record = findNativeThread(state, String(payload.threadId ?? ""));
      if (record === undefined) {
        sendFailure(socket, requestId, "Thread not found.");
        return;
      }
      const liveProcess = nativeTurnProcesses[String(Reflect.get(record.thread, "id") ?? "")];
      if (liveProcess !== undefined) liveProcess.kill("SIGTERM");
      const lastRun = record.runs[record.runs.length - 1];
      if (lastRun !== undefined) {
        const runId = Reflect.get(lastRun, "id");
        record.runs.pop();
        for (let index = record.messages.length - 1; index >= 0; index -= 1) {
          if (Reflect.get(record.messages[index] ?? {}, "runId") === runId) {
            record.messages.splice(index, 1);
          }
        }
        for (let index = record.turnItems.length - 1; index >= 0; index -= 1) {
          if (Reflect.get(record.turnItems[index] ?? {}, "runId") === runId) {
            record.turnItems.splice(index, 1);
          }
        }
        for (let index = record.checkpoints.length - 1; index >= 0; index -= 1) {
          if (Reflect.get(record.checkpoints[index] ?? {}, "runId") === runId) {
            record.checkpoints.splice(index, 1);
          }
        }
      }
      Reflect.set(record.thread, "activeRunId", null);
      Reflect.set(record.thread, "status", "idle");
      Reflect.set(record.thread, "updatedAt", now);
      const previous = record.runs[record.runs.length - 1];
      Reflect.set(record.thread, "latestRunId", previous === undefined ? null : Reflect.get(previous, "id"));
      const sequence = appendNativeThreadEvents(options.baseDir, state, record, [
        { type: "checkpoint.rollback", payload: record.thread },
      ]);
      publishNativeShellThread(sequence, record);
      sendSuccess(socket, requestId, { sequence });
      return;
    }
    if (payload.type === "thread.create") {
      const threadId = String(payload.threadId ?? NodeCrypto.randomUUID());
      const projectId = String(payload.projectId ?? "");
      const modelSelection = (
        typeof payload.modelSelection === "object" && payload.modelSelection !== null
          ? payload.modelSelection
          : { instanceId: "devReplay", model: "replay" }
      ) as Record<string, unknown>;
      const title = String(payload.title ?? "New thread");
      const thread: Record<string, unknown> = {
        createdBy: payload.createdBy ?? "user",
        creationSource: payload.creationSource ?? "web",
        id: threadId,
        projectId,
        title,
        providerInstanceId: Reflect.get(modelSelection, "instanceId") ?? "devReplay",
        modelSelection,
        runtimeMode: payload.runtimeMode ?? "full-access",
        interactionMode: payload.interactionMode ?? "default",
        branch: payload.branch ?? null,
        worktreePath: payload.worktreePath ?? null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        latestRunId: null,
        activeRunId: null,
        status: "idle",
        latestVisibleMessage: null,
        latestUserMessageAt: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      };
      const record: NativeThreadRecord = {
        thread,
        runs: [],
        messages: [],
        turnItems: [],
        ...emptyNativeThreadCollections(),
        events: [],
      };
      state.threads.push(record);
      const sequence = appendNativeThreadEvents(options.baseDir, state, record, [
        { type: "thread.created", payload: thread },
      ]);
      publishNativeShellThread(sequence, record);
      sendSuccess(socket, requestId, { sequence });
      return;
    }
    if (payload.type === "thread.fork") {
      const source = findNativeThread(state, String(payload.sourceThreadId ?? ""));
      if (source === undefined) {
        sendFailure(socket, requestId, "Thread not found.");
        return;
      }
      const targetThreadId = String(payload.targetThreadId ?? NodeCrypto.randomUUID());
      const forked = nativeForkedThread({
        source,
        targetThreadId,
        ...(typeof payload.title === "string" ? { title: payload.title } : {}),
        ...(payload.sideChat === true ? { sideChat: true } : {}),
        ...(typeof payload.sourcePoint === "object" && payload.sourcePoint !== null
          ? { sourcePoint: payload.sourcePoint as Record<string, unknown> }
          : {}),
        now,
        createdBy: payload.createdBy,
        creationSource: payload.creationSource,
      });
      const record: NativeThreadRecord = {
        thread: forked.thread,
        runs: forked.runs,
        messages: forked.messages,
        turnItems: forked.turnItems,
        ...emptyNativeThreadCollections(),
        plans: forked.plans,
        events: [],
      };
      state.threads.push(record);
      const sequence = appendNativeThreadEvents(options.baseDir, state, record, [
        { type: "thread.created", payload: record.thread },
      ]);
      publishNativeShellThread(sequence, record);
      sendSuccess(socket, requestId, { sequence });
      return;
    }

    const threadId = String(payload.threadId ?? "");
    const record = findNativeThread(state, threadId);
    if (record === undefined) {
      sendFailure(socket, requestId, "Thread not found.");
      return;
    }
    const thread = record.thread;
    const dispatchMode = payload.dispatchMode;
    const steer =
      payload.deliveryIntent === "steer" ||
      (typeof dispatchMode === "object" &&
        dispatchMode !== null &&
        Reflect.get(dispatchMode, "type") === "steer_active");
    if (steer && nativeTurnProcesses[threadId] !== undefined) {
      nativeTurnProcesses[threadId]?.kill("SIGTERM");
      record.runtimeRequests.push({
        id: NodeCrypto.randomUUID(),
        threadId,
        kind: "steer",
        text: String(payload.text ?? ""),
        createdAt: now,
      });
    }
    const text = String(payload.text ?? "");
    const messageId = String(payload.messageId ?? NodeCrypto.randomUUID());
    const assistantMessageId = NodeCrypto.randomUUID();
    const runId = NodeCrypto.randomUUID();
    const modelSelection = (
      typeof payload.modelSelection === "object" && payload.modelSelection !== null
        ? payload.modelSelection
        : Reflect.get(thread, "modelSelection")
    ) as Record<string, unknown>;
    const providerInstanceId =
      Reflect.get(modelSelection, "instanceId") ??
      Reflect.get(thread, "providerInstanceId") ??
      "devReplay";
    const attachments = Array.isArray(payload.attachments)
      ? (payload.attachments as Array<unknown>)
      : [];
    const userMessage = {
      createdBy: payload.createdBy ?? "user",
      creationSource: payload.creationSource ?? "web",
      id: messageId,
      threadId,
      runId,
      nodeId: null,
      role: "user",
      text,
      attachments,
      streaming: false,
      createdAt: now,
      updatedAt: now,
    };
    const ordinal = record.runs.length + 1;
    const run: Record<string, unknown> = {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: messageId,
      rootNodeId: null,
      activeAttemptId: null,
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    const firstOrdinal = record.turnItems.length;
    const userItem = {
      ...nativeTurnItemBase(NodeCrypto.randomUUID(), threadId, runId, firstOrdinal, now),
      createdBy: payload.createdBy ?? "user",
      creationSource: payload.creationSource ?? "web",
      type: "user_message",
      messageId,
      inputIntent: steer ? "steer" : "turn_start",
      text,
      attachments,
    };
    record.messages.push(userMessage);
    record.runs.push(run);
    record.turnItems.push(userItem);
    Reflect.set(thread, "updatedAt", now);
    Reflect.set(thread, "latestRunId", runId);
    Reflect.set(thread, "activeRunId", runId);
    Reflect.set(thread, "status", "running");
    Reflect.set(thread, "latestVisibleMessage", {
      id: messageId,
      role: "user",
      text,
      updatedAt: now,
    });
    Reflect.set(thread, "latestUserMessageAt", now);
    const titleSeed = payload.titleSeed;
    // Title seeding is first-message only: later messages never rewrite the
    // title the user or the first seed already chose.
    if (typeof titleSeed === "string" && titleSeed.length > 0 && ordinal === 1)
      Reflect.set(thread, "title", titleSeed);
    const sequence = appendNativeThreadEvents(options.baseDir, state, record, [
      { type: "message.updated", payload: userMessage },
      { type: "run.created", payload: run },
      { type: "turn-item.updated", payload: userItem },
    ]);
    publishNativeShellThread(sequence, record);
    sendSuccess(socket, requestId, { sequence });
    const history = record.messages.map((message) => ({
      role: String(Reflect.get(message, "role") ?? "user"),
      content: String(Reflect.get(message, "text") ?? ""),
    }));
    queueNativeAssistantTurn(options.baseDir, threadId, runId, assistantMessageId, history);
  } catch (error) {
    sendFailure(socket, requestId, error instanceof Error ? error.message : String(error));
  }
};

const handleLaunchThread = (
  socket: NodeNet.Socket,
  options: NativeRuntimeOptions,
  requestId: unknown,
  payload: Record<string, unknown>,
) => {
  try {
    const state = readNativeShellState(options.baseDir);
    const now = new Date().toISOString();
    const threadId = String(payload.threadId ?? NodeCrypto.randomUUID());
    const modelSelection = (
      typeof payload.modelSelection === "object" && payload.modelSelection !== null
        ? payload.modelSelection
        : { instanceId: "devReplay", model: "replay" }
    ) as Record<string, unknown>;
    const workspace = (
      typeof payload.workspaceStrategy === "object" && payload.workspaceStrategy !== null
        ? payload.workspaceStrategy
        : {}
    ) as Record<string, unknown>;
    const title = String(payload.title ?? "New thread");
    const thread: Record<string, unknown> = {
      createdBy: "user",
      creationSource: payload.creationSource ?? "web",
      id: threadId,
      projectId: String(payload.projectId ?? ""),
      title,
      providerInstanceId: Reflect.get(modelSelection, "instanceId") ?? "devReplay",
      modelSelection,
      runtimeMode: payload.runtimeMode ?? "full-access",
      interactionMode: payload.interactionMode ?? "default",
      branch: Reflect.get(workspace, "branch") ?? null,
      worktreePath: Reflect.get(workspace, "worktreePath") ?? null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      latestRunId: null,
      activeRunId: null,
      status: "idle",
      latestVisibleMessage: null,
      latestUserMessageAt: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
    const record: NativeThreadRecord = {
      thread,
      runs: [],
      messages: [],
      turnItems: [],
      ...emptyNativeThreadCollections(),
      events: [],
    };
    state.threads.push(record);
    const events: Array<{ type: string; payload: unknown }> = [
      { type: "thread.created", payload: thread },
    ];
    let pendingAssistantTurn: { runId: string; assistantMessageId: string } | undefined;
    const initial = (
      typeof payload.initialMessage === "object" && payload.initialMessage !== null
        ? payload.initialMessage
        : undefined
    ) as Record<string, unknown> | undefined;
    if (initial !== undefined) {
      const text = String(Reflect.get(initial, "text") ?? "");
      const messageId = String(Reflect.get(initial, "messageId") ?? NodeCrypto.randomUUID());
      const assistantMessageId = NodeCrypto.randomUUID();
      const runId = NodeCrypto.randomUUID();
      const attachments = Array.isArray(Reflect.get(initial, "attachments"))
        ? (Reflect.get(initial, "attachments") as Array<unknown>)
        : [];
      const providerInstanceId = Reflect.get(modelSelection, "instanceId") ?? "devReplay";
      const userMessage = {
        createdBy: "user",
        creationSource: payload.creationSource ?? "web",
        id: messageId,
        threadId,
        runId,
        nodeId: null,
        role: "user",
        text,
        attachments,
        streaming: false,
        createdAt: now,
        updatedAt: now,
      };
      const run: Record<string, unknown> = {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: messageId,
        rootNodeId: null,
        activeAttemptId: null,
        status: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      const userItem = {
        ...nativeTurnItemBase(NodeCrypto.randomUUID(), threadId, runId, 0, now),
        createdBy: "user",
        creationSource: payload.creationSource ?? "web",
        type: "user_message",
        messageId,
        inputIntent: "turn_start",
        text,
        attachments,
      };
      record.messages.push(userMessage);
      record.runs.push(run);
      record.turnItems.push(userItem);
      Reflect.set(thread, "latestRunId", runId);
      Reflect.set(thread, "activeRunId", runId);
      Reflect.set(thread, "status", "running");
      Reflect.set(thread, "latestVisibleMessage", {
        id: messageId,
        role: "user",
        text,
        updatedAt: now,
      });
      Reflect.set(thread, "latestUserMessageAt", now);
      events.push(
        { type: "message.updated", payload: userMessage },
        { type: "run.created", payload: run },
        { type: "turn-item.updated", payload: userItem },
      );
      pendingAssistantTurn = { runId, assistantMessageId };
    }
    const sequence = appendNativeThreadEvents(options.baseDir, state, record, events);
    publishNativeShellThread(sequence, record);
    sendSuccess(socket, requestId, {
      threadId,
      projection: nativeThreadProjection(record),
      resumed: false,
      sequence,
    });
    if (pendingAssistantTurn !== undefined) {
      const history = record.messages.map((message) => ({
        role: String(Reflect.get(message, "role") ?? "user"),
        content: String(Reflect.get(message, "text") ?? ""),
      }));
      queueNativeAssistantTurn(
        options.baseDir,
        threadId,
        pendingAssistantTurn.runId,
        pendingAssistantTurn.assistantMessageId,
        history,
      );
    }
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
  if (method === "subscribeServerConfig") {
    sendChunk(socket, requestId, [
      { version: 1, type: "snapshot", config: nativeServerConfig(options) },
    ]);
    if (payload.usageLimitSources === true) {
      sendChunk(socket, requestId, [
        { version: 1, type: "usageLimitSourcesUpdated", payload: { sources: [] } },
      ]);
    }
    if (payload.environmentThemes === true) {
      sendChunk(socket, requestId, [
        { version: 1, type: "environmentThemesUpdated", payload: { themes: [] } },
      ]);
    }
    return;
  }
  if (method === "subscribeServerLifecycle") {
    sendChunk(socket, requestId, nativeLifecycleEvents(options));
    return;
  }
  if (method === "subscribeDeviceState") {
    sendChunk(socket, requestId, [nativeDeviceState()]);
    return;
  }
  if (method === "orchestration.subscribeShell") {
    if (hasShellState(options.baseDir)) {
      closeForFallback(socket, options, ticket);
      return;
    }
    const snapshot = nativeShellSnapshot(options.baseDir);
    const afterSequence = Number(payload.afterSequence ?? snapshot.snapshotSequence);
    if (payload.afterSequence === undefined || afterSequence < snapshot.snapshotSequence) {
      sendChunk(socket, requestId, [{ kind: "snapshot", snapshot }]);
    }
    if (payload.requestCompletionMarker === true) {
      sendChunk(socket, requestId, [{ kind: "synchronized" }]);
    }
    shellSubscriptions.push({ socket, requestId, afterSequence });
    return;
  }
  if (method === "projects.ensureScratch") {
    sendSuccess(socket, requestId, { projectId: ensureNativeScratchProject(options.baseDir) });
    return;
  }
  if (method === "projects.readFile") {
    const cwd = String(payload.cwd ?? "");
    const relativePath = String(payload.relativePath ?? "");
    const resolved = NodePath.isAbsolute(relativePath)
      ? relativePath
      : NodePath.resolve(cwd, relativePath);
    if (!NodePath.isAbsolute(relativePath)) {
      const root = NodePath.resolve(cwd);
      if (resolved !== root && !resolved.startsWith(`${root}${NodePath.sep}`)) {
        sendFailure(socket, requestId, "Workspace path escapes the project root.");
        return;
      }
    }
    try {
      const contents = NodeFS.readFileSync(resolved, "utf8");
      sendSuccess(socket, requestId, {
        relativePath,
        contents,
        byteLength: Buffer.byteLength(contents),
        truncated: false,
        exists: true,
      });
    } catch {
      if (payload.allowMissing === true) {
        sendSuccess(socket, requestId, {
          relativePath,
          contents: "",
          byteLength: 0,
          truncated: false,
          exists: false,
        });
      } else {
        sendFailure(socket, requestId, "Failed to read workspace file.");
      }
    }
    return;
  }
  if (method === "subscribeTerminalMetadata") {
    sendChunk(socket, requestId, [{ type: "snapshot", terminals: [] }]);
    return;
  }
  if (method === "preview.list") {
    sendSuccess(socket, requestId, {
      sessions: [],
      serverEpoch: nativeEnvironmentId(options.baseDir),
      revision: 0,
    });
    return;
  }
  if (method === "subscribePreviewEvents") {
    return;
  }
  if (method === "subscribeVcsStatus") {
    const cwd =
      typeof payload.cwd === "string" && payload.cwd.length > 0
        ? payload.cwd
        : options.projectPath ?? process.cwd();
    sendChunk(socket, requestId, [readVcsSnapshot(cwd)]);
    return;
  }
  if (method === "subscribeProjectClones") {
    sendChunk(socket, requestId, [[]]);
    return;
  }
  if (method === "subscribeAuthAccess") {
    sendChunk(socket, requestId, [nativeAuthAccessSnapshot(options.baseDir)]);
    return;
  }
  if (method === "server.getProviderRuntimeModeLimits") {
    sendSuccess(socket, requestId, { limits: [] });
    return;
  }
  if (method === "server.refreshProviders") {
    const config = nativeServerConfig(options);
    sendSuccess(socket, requestId, { providers: Reflect.get(config, "providers") ?? [] });
    return;
  }
  if (method === "server.updateSettings") {
    const patch = payload.patch;
    const file = NodePath.join(options.baseDir, "userdata", "settings.json");
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    let current: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8"));
      if (typeof parsed === "object" && parsed !== null) current = parsed as Record<string, unknown>;
    } catch {
      current = {};
    }
    if (typeof patch === "object" && patch !== null) {
      Object.assign(current, patch);
    }
    NodeFS.writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`);
    const config = nativeServerConfig(options);
    sendSuccess(socket, requestId, Reflect.get(config, "settings") ?? current);
    return;
  }
  if (method === "agentSessions.scan") {
    sendSuccess(socket, requestId, { candidates: [], scannedAt: new Date().toISOString() });
    return;
  }
  if (method === "preview.reportProfiles" || method === "server.reportClientActivity") {
    sendSuccess(socket, requestId, null);
    return;
  }
  if (method === "orchestration.getArchivedShellSnapshot") {
    sendSuccess(socket, requestId, { projects: [], threads: [] });
    return;
  }
  if (method === "subscribeDiscoveredLocalServers") {
    sendChunk(socket, requestId, [{ servers: [], scannedAt: new Date().toISOString() }]);
    return;
  }
  if (method === "scheduledTasks.subscribe") {
    sendChunk(socket, requestId, [{ tasks: [], timeZone: "UTC" }]);
    return;
  }
  if (method === "orchestration.getThreadProjection") {
    const record = findNativeThread(
      readNativeShellState(options.baseDir),
      String(payload.threadId ?? ""),
    );
    if (record === undefined) sendFailure(socket, requestId, "Thread not found.");
    else sendSuccess(socket, requestId, nativeThreadProjection(record));
    return;
  }
  if (method === "orchestration.getThreadTitles") {
    const state = readNativeShellState(options.baseDir);
    const ids = Array.isArray(payload.threadIds) ? payload.threadIds : [];
    const titles: Record<string, unknown> = {};
    for (const rawId of ids) {
      if (typeof rawId !== "string") continue;
      const record = findNativeThread(state, rawId);
      if (record !== undefined) titles[rawId] = Reflect.get(record.thread, "title") ?? "";
    }
    sendSuccess(socket, requestId, titles);
    return;
  }
  if (method === "orchestration.searchThreads") {
    const state = readNativeShellState(options.baseDir);
    const query = String(payload.query ?? "");
    const limit = typeof payload.limit === "number" ? payload.limit : 20;
    const indexed = searchNativeMessages(options.baseDir, query, limit);
    const matches =
      indexed !== undefined && indexed.length > 0
        ? indexed
        : scanNativeMessages(state.threads, query, limit);
    sendSuccess(socket, requestId, { matches });
    return;
  }
  if (method === "orchestration.subscribeCommandOutput") {
    const state = readNativeShellState(options.baseDir);
    const record = findNativeThread(state, String(payload.threadId ?? ""));
    const itemId = String(payload.itemId ?? "");
    const live = snapshotCommandOutput(String(payload.threadId ?? ""), itemId);
    if (live !== undefined) {
      sendChunk(socket, requestId, [live]);
      subscribeCommandOutput(String(payload.threadId ?? ""), itemId, (frame) => {
        sendChunk(socket, requestId, [frame]);
      });
      return;
    }
    const item =
      record === undefined
        ? undefined
        : ((record.turnItems ?? []) as ReadonlyArray<Record<string, unknown>>).find(
            (candidate) => Reflect.get(candidate, "id") === itemId,
          );
    if (record !== undefined && item !== undefined) {
      const runId = String(Reflect.get(item, "runId") ?? "");
      const run = ((record.runs ?? []) as ReadonlyArray<Record<string, unknown>>).find(
        (candidate) => Reflect.get(candidate, "id") === runId,
      );
      const running = run !== undefined && Reflect.get(run, "status") === "running";
      const output = Reflect.get(item, "output");
      sendChunk(socket, requestId, [
        {
          kind: "replace",
          text: typeof output === "string" ? output : "",
          truncated: false,
          running,
        },
      ]);
      subscribeCommandOutput(String(payload.threadId ?? ""), itemId, (frame) => {
        sendChunk(socket, requestId, [frame]);
      });
    }
    return;
  }
  if (method === "orchestration.getThreadFamily") {
    const state = readNativeShellState(options.baseDir);
    const family = nativeFamilyThreads(state.threads, String(payload.threadId ?? ""));
    sendSuccess(socket, requestId, {
      snapshotSequence: state.sequence,
      threads: family.map(nativeThreadShell),
    });
    return;
  }
  if (method === "orchestration.getWorktreeThreadIds") {
    const state = readNativeShellState(options.baseDir);
    const worktreePath = String(payload.worktreePath ?? "");
    const threadIds: Array<string> = [];
    for (const record of state.threads) {
      if (Reflect.get(record.thread, "deletedAt") != null) continue;
      const workspace = Reflect.get(record.thread, "workspaceStrategy");
      const path =
        workspace !== null && typeof workspace === "object"
          ? Reflect.get(workspace as object, "worktreePath") ??
            Reflect.get(record.thread, "worktreePath")
          : Reflect.get(record.thread, "worktreePath");
      if (typeof path === "string" && path === worktreePath) {
        threadIds.push(String(Reflect.get(record.thread, "id") ?? ""));
      }
    }
    sendSuccess(socket, requestId, { threadIds });
    return;
  }
  if (method === "orchestration.getThreadLinkMetadata") {
    const state = readNativeShellState(options.baseDir);
    const ids = Array.isArray(payload.threadIds) ? payload.threadIds : [];
    const metadata: Record<string, unknown> = {};
    for (const rawId of ids) {
      if (typeof rawId !== "string") continue;
      const record = findNativeThread(state, rawId);
      if (record !== undefined && Reflect.get(record.thread, "deletedAt") == null) {
        metadata[rawId] = {
          title: Reflect.get(record.thread, "title") ?? "",
          projectId: Reflect.get(record.thread, "projectId") ?? "",
        };
      }
    }
    sendSuccess(socket, requestId, metadata);
    return;
  }
  if (method === "orchestration.getTurnItem") {
    const state = readNativeShellState(options.baseDir);
    const record = findNativeThread(state, String(payload.threadId ?? ""));
    const itemId = String(payload.itemId ?? "");
    const item =
      record === undefined
        ? null
        : ((record.turnItems ?? []) as ReadonlyArray<Record<string, unknown>>).find(
            (candidate) => Reflect.get(candidate, "id") === itemId,
          ) ?? null;
    sendSuccess(socket, requestId, { item });
    return;
  }
  if (method === "orchestration.launchThread") {
    handleLaunchThread(socket, options, requestId, payload);
    return;
  }
  if (method === "orchestration.searchThread" || method === "orchestration.searchThreadStream") {
    const state = readNativeShellState(options.baseDir);
    const record = findNativeThread(state, String(payload.threadId ?? ""));
    const query = String(payload.query ?? "").toLowerCase();
    const matches: Array<Record<string, unknown>> = [];
    if (record !== undefined && query.length > 0) {
      for (const item of record.turnItems) {
        const text = String(Reflect.get(item, "text") ?? Reflect.get(item, "input") ?? "");
        if (text.toLowerCase().includes(query)) {
          matches.push({
            entryId: String(Reflect.get(item, "id") ?? ""),
            runId: Reflect.get(item, "runId") ?? null,
            occurrence: 0,
          });
        }
      }
    }
    const requested = typeof payload.index === "number" ? payload.index : 0;
    const activeIndex =
      matches.length === 0 ? 0 : Math.min(Math.max(0, requested), matches.length - 1);
    const result = {
      complete: true,
      snapshotSequence: state.sequence,
      totalMatches: matches.length,
      activeIndex,
      match: matches[activeIndex] ?? null,
      navigation: matches.map((match) => ({
        entryId: match.entryId,
        runId: match.runId,
        startIndex: 0,
        count: 1,
      })),
    };
    if (method === "orchestration.searchThreadStream") {
      sendChunk(socket, requestId, [result]);
    }
    sendSuccess(socket, requestId, result);
    return;
  }
  if (method === "orchestration.getTurnDiff" || method === "orchestration.getFullThreadDiff") {
    const state = readNativeShellState(options.baseDir);
    const record = findNativeThread(state, String(payload.threadId ?? ""));
    if (record === undefined) {
      sendFailure(socket, requestId, "Thread not found.");
      return;
    }
    const workspace =
      typeof Reflect.get(record.thread, "worktreePath") === "string"
        ? String(Reflect.get(record.thread, "worktreePath"))
        : options.projectPath ?? process.cwd();
    const fromTurnCount =
      method === "orchestration.getFullThreadDiff" ? 0 : Number(payload.fromTurnCount ?? 0);
    const toTurnCount = Number(payload.toTurnCount ?? record.runs.length);
    sendSuccess(socket, requestId, {
      threadId: Reflect.get(record.thread, "id"),
      fromTurnCount,
      toTurnCount,
      diff: gitDiff(workspace, payload.ignoreWhitespace === true),
    });
    return;
  }
  if (method === "orchestration.getOlderSettledThreads") {
    const state = readNativeShellState(options.baseDir);
    const before = (
      typeof payload.before === "object" && payload.before !== null ? payload.before : {}
    ) as Record<string, unknown>;
    const beforeAt = Date.parse(String(Reflect.get(before, "settledAt") ?? "")) || Date.now();
    const limit = typeof payload.limit === "number" ? payload.limit : 20;
    const settled = state.threads.filter((record) => {
      if (Reflect.get(record.thread, "deletedAt") != null) return false;
      const settledAt = Reflect.get(record.thread, "settledAt");
      if (typeof settledAt !== "string") return false;
      const at = Date.parse(settledAt);
      return Number.isFinite(at) && at < beforeAt;
    });
    const counts: Array<Record<string, unknown>> = [];
    const byProject = new Map<string, number>();
    for (const record of settled) {
      const projectId = String(Reflect.get(record.thread, "projectId") ?? "");
      byProject.set(projectId, (byProject.get(projectId) ?? 0) + 1);
    }
    for (const [projectId, count] of byProject) counts.push({ projectId, count });
    sendSuccess(socket, requestId, {
      snapshotSequence: state.sequence,
      threads: limit === 0 ? [] : settled.slice(0, limit).map(nativeThreadShell),
      counts,
    });
    return;
  }
  if (method === "assets.createUrl") {
    const resource =
      typeof payload.resource === "object" && payload.resource !== null
        ? (payload.resource as Record<string, unknown>)
        : {};
    const threadId = Reflect.get(resource, "threadId");
    const record =
      typeof threadId === "string"
        ? findNativeThread(readNativeShellState(options.baseDir), threadId)
        : undefined;
    const workspace =
      record !== undefined && typeof Reflect.get(record.thread, "worktreePath") === "string"
        ? String(Reflect.get(record.thread, "worktreePath"))
        : options.projectPath ?? process.cwd();
    const minted = createAssetUrl(options.baseDir, resource, workspace);
    if ("error" in minted) {
      sendFailure(socket, requestId, minted.error);
      return;
    }
    sendSuccess(socket, requestId, minted);
    return;
  }
  if (method === "orchestration.forceStopThread") {
    const threadId = String(payload.threadId ?? "");
    const record = findNativeThread(readNativeShellState(options.baseDir), threadId);
    if (record === undefined) {
      sendFailure(socket, requestId, "Thread not found.");
      return;
    }
    const requestedRunId = payload.runId;
    const latestRunId = Reflect.get(record.thread, "latestRunId") ?? Reflect.get(record.thread, "activeRunId");
    if (
      typeof requestedRunId === "string" &&
      typeof latestRunId === "string" &&
      requestedRunId !== latestRunId
    ) {
      sendFailure(socket, requestId, "A new turn started, so nothing was force stopped.");
      return;
    }
    const liveProcess = nativeTurnProcesses[threadId];
    if (liveProcess !== undefined) {
      try {
        liveProcess.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      delete nativeTurnProcesses[threadId];
    }
    const now = new Date().toISOString();
    Reflect.set(record.thread, "activeRunId", null);
    Reflect.set(record.thread, "status", "idle");
    Reflect.set(record.thread, "updatedAt", now);
    const lastRun = record.runs[record.runs.length - 1];
    if (lastRun !== undefined && Reflect.get(lastRun, "status") === "running") {
      Reflect.set(lastRun, "status", "interrupted");
      Reflect.set(lastRun, "completedAt", now);
    }
    const sequence = appendNativeThreadEvents(
      options.baseDir,
      readNativeShellState(options.baseDir),
      record,
      [
        { type: "thread.updated", payload: record.thread },
        ...(lastRun === undefined ? [] : [{ type: "run.updated", payload: lastRun }]),
      ],
    );
    publishNativeShellThread(sequence, record);
    sendSuccess(socket, requestId, {
      outcome: liveProcess === undefined ? "released" : "killed",
      sharedWithThreadIds: [],
    });
    return;
  }
  if (method === "orchestration.getWorkflowScript") {
    const result = readNativeWorkflowScript({ scriptPath: String(payload.scriptPath ?? "") });
    if ("error" in result) {
      sendFailure(socket, requestId, result.error);
      return;
    }
    sendSuccess(socket, requestId, result);
    return;
  }
  if (method === "orchestration.getNativeChildWork") {
    sendSuccess(socket, requestId, { children: [] });
    return;
  }
  if (method === "orchestration.stopWorkflow") {
    sendSuccess(socket, requestId, undefined);
    return;
  }
  if (method === "orchestration.subscribePromptSuggestion") {
    sendChunk(socket, requestId, []);
    return;
  }
  if (method === "assets.persistChatAttachments") {
    const attachments = Array.isArray(payload.attachments) ? payload.attachments : [];
    sendSuccess(socket, requestId, { attachments });
    return;
  }
  if (method === "attachments.delete") {
    deleteAttachment(options.baseDir, String(payload.attachmentId ?? ""));
    sendSuccess(socket, requestId, undefined);
    return;
  }
  if (method === "attachments.createUploadUrl") {
    const minted = createUploadUrl(options.baseDir, {
      name: String(payload.name ?? "attachment"),
      mimeType: String(payload.mimeType ?? "application/octet-stream"),
      sizeBytes: Number(payload.sizeBytes ?? 0),
    });
    if ("error" in minted) {
      sendFailure(socket, requestId, minted.error);
      return;
    }
    sendSuccess(socket, requestId, minted);
    return;
  }
  if (method === "server.probe") {
    sendSuccess(socket, requestId, {});
    return;
  }
  if (method === "server.getConfig") {
    sendSuccess(socket, requestId, nativeServerConfig(options));
    return;
  }
  if (method === "server.getSettings") {
    const config = nativeServerConfig(options);
    sendSuccess(socket, requestId, Reflect.get(config, "settings") ?? {});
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
  // A disconnecting client must never crash the process or the turn chain:
  // tcp errors surface as async 'error' events, not write() exceptions.
  socket.on("error", () => undefined);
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

const lazyStaticRoots: Array<string> = [];

const staticRoots = (): ReadonlyArray<string> =>
  [
    NodePath.join(process.cwd(), "client"),
    NodePath.join(NodePath.dirname(process.execPath), "client"),
    ...lazyStaticRoots,
  ].filter((root) => NodeFS.existsSync(NodePath.join(root, "index.html")));

// Web assets dominate the distribution (~100 MiB compressed) while the core is a few MiB,
// so the client can ship separately: when no bundled client exists, download the versioned
// tarball once and serve it from the cache afterwards.
const ensureLazyClientAssets = async (baseDir: string): Promise<void> => {
  if (staticRoots().length > 0) return;
  const url =
    process.env.T3_CLIENT_URL ??
    "https://github.com/espetro/t3code/releases/download/scriptc-native/client-dist.tar.gz";
  const cacheDir = NodePath.join(baseDir, "client-cache");
  const finalDir = NodePath.join(cacheDir, "current");
  const markerPath = NodePath.join(finalDir, ".url");
  // A previously cached client is always better than none; a configured URL refreshes the
  // cache whenever it changes, which is how versioned upgrades invalidate it.
  if (NodeFS.existsSync(NodePath.join(finalDir, "index.html"))) {
    const marker = NodeFS.existsSync(markerPath) ? NodeFS.readFileSync(markerPath, "utf8") : "";
    if (url.length === 0 || marker === url) {
      lazyStaticRoots.push(finalDir);
      return;
    }
  }
  if (url.length === 0) return;
  const tmpDir = NodePath.join(cacheDir, "download");
  NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  NodeFS.mkdirSync(tmpDir, { recursive: true });
  process.stdout.write(`Downloading web client assets from ${url} ...\n`);
  const ok = await new Promise<boolean>((resolve) => {
    const child = NodeChildProcess.spawn(
      "sh",
      ["-c", "curl -fsSL \"$0\" | tar xz -C \"$1\"", url, tmpDir],
      { stdio: ["ignore", "ignore", "inherit"] },
    );
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0));
  });
  if (!ok) {
    process.stderr.write("Web client download failed; asset requests will not be served.\n");
    return;
  }
  let extracted = tmpDir;
  if (!NodeFS.existsSync(NodePath.join(extracted, "index.html"))) {
    const entries = NodeFS.readdirSync(tmpDir);
    const only = entries.length === 1 ? entries[0] : undefined;
    const nested = only === undefined ? "" : NodePath.join(tmpDir, only);
    if (nested.length > 0 && NodeFS.existsSync(NodePath.join(nested, "index.html"))) {
      extracted = nested;
    }
  }
  if (!NodeFS.existsSync(NodePath.join(extracted, "index.html"))) {
    process.stderr.write("Web client archive did not contain index.html at its root.\n");
    return;
  }
  NodeFS.rmSync(finalDir, { recursive: true, force: true });
  NodeFS.mkdirSync(cacheDir, { recursive: true });
  if (extracted === tmpDir) {
    NodeFS.renameSync(tmpDir, finalDir);
  } else {
    NodeFS.renameSync(extracted, finalDir);
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
  NodeFS.writeFileSync(markerPath, url);
  lazyStaticRoots.push(finalDir);
  process.stdout.write("Web client assets cached.\n");
};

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
    if (request.method === "GET" && url.pathname === "/.well-known/t3/environment") {
      sendHttp(
        response,
        200,
        JSON.stringify(nativeEnvironmentDescriptor(runtimeOptions)),
        "application/json",
      );
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/auth/session") {
      handleAuthSession(request, response, runtimeOptions);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/auth/browser-session") {
      void handleBrowserSession(request, response, runtimeOptions).catch((error: unknown) => {
        sendHttp(
          response,
          500,
          error instanceof Error ? error.message : String(error),
          "text/plain; charset=utf-8",
        );
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/oauth/token") {
      void handleTokenExchange(request, response, runtimeOptions).catch((error: unknown) => {
        sendHttp(
          response,
          500,
          error instanceof Error ? error.message : String(error),
          "text/plain; charset=utf-8",
        );
      });
      return;
    }
    if (
      request.method === "POST" &&
      (url.pathname === "/api/observability/v1/traces" ||
        url.pathname === "/api/observability/v1/metrics" ||
        url.pathname === "/api/observability/v1/logs")
    ) {
      if (fallbackActive()) {
        proxyWhenReady(request, response, runtimeOptions);
        return;
      }
      response.writeHead(204);
      response.end();
      return;
    }
    if (
      request.method === "GET" &&
      (url.pathname === "/api/diagnostics/runtime" || url.pathname === "/metrics")
    ) {
      const credential = nativeRequestCredential(request, runtimeOptions);
      if (!hasNativeAccess(runtimeOptions, credential)) {
        sendHttp(response, 401, "unauthorized", "text/plain; charset=utf-8");
        return;
      }
      const status = persistRuntimeStatus();
      if (url.pathname === "/metrics") {
        sendHttp(
          response,
          200,
          formatPrometheus(status),
          "text/plain; version=0.0.4; charset=utf-8",
        );
        return;
      }
      sendHttp(response, 200, JSON.stringify(status), "application/json");
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/orchestration/shell") {
      const bearer = bearerToken(
        typeof request.headers.authorization === "string"
          ? request.headers.authorization
          : undefined,
      );
      const cookie = cookieToken(
        typeof request.headers.cookie === "string" ? request.headers.cookie : undefined,
        nativeSessionCookieName(runtimeOptions),
      );
      const credential = bearer.length > 0 ? bearer : cookie;
      if (!hasNativeAccess(runtimeOptions, credential)) {
        sendHttp(response, 401, "unauthorized", "text/plain; charset=utf-8");
        return;
      }
      if (!hasShellState(runtimeOptions.baseDir)) {
        sendHttp(
          response,
          200,
          JSON.stringify(nativeShellSnapshot(runtimeOptions.baseDir)),
          "application/json",
        );
        return;
      }
    }
    if (
      request.method === "GET" &&
      url.pathname.startsWith("/api/orchestration/threads/") &&
      !hasShellState(runtimeOptions.baseDir)
    ) {
      const bearer = bearerToken(
        typeof request.headers.authorization === "string"
          ? request.headers.authorization
          : undefined,
      );
      const cookie = cookieToken(
        typeof request.headers.cookie === "string" ? request.headers.cookie : undefined,
        nativeSessionCookieName(runtimeOptions),
      );
      const credential = bearer.length > 0 ? bearer : cookie;
      if (!hasNativeAccess(runtimeOptions, credential)) {
        sendHttp(response, 401, "unauthorized", "text/plain; charset=utf-8");
        return;
      }
      const rest = url.pathname.slice("/api/orchestration/threads/".length);
      const segments = rest.split("/");
      const threadId = segments[0] ?? "";
      const suffix = segments.length > 1 ? segments[1] : "";
      const state = readNativeShellState(runtimeOptions.baseDir);
      const record = findNativeThread(state, threadId);
      if (record === undefined) {
        sendHttp(response, 404, "thread not found", "text/plain; charset=utf-8");
        return;
      }
      if (suffix === "" || suffix === "bounded") {
        const body = {
          snapshotSequence: state.sequence,
          projection: nativeThreadProjection(record),
          historyCursor: null,
          hasMoreHistory: false,
          latestLocalTurnOrdinal: null,
        };
        sendHttp(response, 200, JSON.stringify(body), "application/json");
        return;
      }
      if (suffix === "transcript") {
        sendHttp(
          response,
          200,
          JSON.stringify({
            threadId,
            title: Reflect.get(record.thread, "title") ?? "",
            updatedAt: Reflect.get(record.thread, "updatedAt") ?? new Date().toISOString(),
            items: record.turnItems,
          }),
          "application/json",
        );
        return;
      }
    }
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
    if (
      request.method === "POST" &&
      url.pathname === "/api/auth/connect-devices/approve"
    ) {
      const credential = nativeRequestCredential(request, runtimeOptions);
      if (!hasNativeAccess(runtimeOptions, credential)) {
        sendHttp(response, 401, "unauthorized", "text/plain; charset=utf-8");
        return;
      }
      void readRequestBody(request).then((body) => {
        let pairingLinkId = "";
        try {
          const parsed: unknown = JSON.parse(body);
          if (typeof parsed === "object" && parsed !== null) {
            pairingLinkId = String(Reflect.get(parsed, "pairingLinkId") ?? "");
          }
        } catch {
          pairingLinkId = "";
        }
        const approved = pairingLinkId.length > 0 && approveConnectDevice(runtimeOptions.baseDir, pairingLinkId);
        sendHttp(response, 200, JSON.stringify({ approved }), "application/json");
      });
      return;
    }
    if (
      request.method === "POST" &&
      url.pathname === "/api/auth/connect-devices/revoke"
    ) {
      const credential = nativeRequestCredential(request, runtimeOptions);
      if (!hasNativeAccess(runtimeOptions, credential)) {
        sendHttp(response, 401, "unauthorized", "text/plain; charset=utf-8");
        return;
      }
      void readRequestBody(request).then((body) => {
        let proofKeyThumbprint = "";
        try {
          const parsed: unknown = JSON.parse(body);
          if (typeof parsed === "object" && parsed !== null) {
            proofKeyThumbprint = String(Reflect.get(parsed, "proofKeyThumbprint") ?? "");
          }
        } catch {
          proofKeyThumbprint = "";
        }
        const revoked =
          proofKeyThumbprint.length > 0 &&
          revokeConnectDevice(runtimeOptions.baseDir, proofKeyThumbprint);
        sendHttp(response, 200, JSON.stringify({ revoked }), "application/json");
      });
      return;
    }
    if (request.method === "PUT" && url.pathname.startsWith("/api/attachments/upload/")) {
      const credential = nativeRequestCredential(request, runtimeOptions);
      if (!hasNativeAccess(runtimeOptions, credential)) {
        sendHttp(response, 401, "unauthorized", "text/plain; charset=utf-8");
        return;
      }
      const token = decodeURIComponent(url.pathname.slice("/api/attachments/upload/".length));
      const chunks: Array<Buffer> = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.once("end", () => {
        const stored = storeUpload(runtimeOptions.baseDir, token, Buffer.concat(chunks));
        if ("error" in stored) {
          sendHttp(response, 400, stored.error, "text/plain; charset=utf-8");
          return;
        }
        sendHttp(response, 204, "", "text/plain; charset=utf-8");
      });
      return;
    }
    if (request.method === "GET" && url.pathname.startsWith("/api/assets/")) {
      const rest = url.pathname.slice("/api/assets/".length);
      const slash = rest.indexOf("/");
      const token = decodeURIComponent(slash < 0 ? rest : rest.slice(0, slash));
      const resolved = resolveAssetFile(runtimeOptions.baseDir, token);
      if (resolved === undefined) {
        sendHttp(response, 404, "not found", "text/plain; charset=utf-8");
        return;
      }
      const size = NodeFS.statSync(resolved.path).size;
      response.writeHead(200, {
        "content-type": resolved.mimeType || mimeFromPath(resolved.path),
        "content-length": String(size),
        "content-disposition": `inline; filename="${resolved.fileName.replace(/"/g, "")}"`,
      });
      const stream = NodeFS.createReadStream(resolved.path);
      stream.on("data", (chunk: Buffer | string) => {
        response.write(chunk);
      });
      stream.once("end", () => response.end());
      stream.once("error", () => response.end());
      return;
    }
    if (
      request.method === "POST" &&
      (url.pathname === "/api/auth/websocket-ticket" ||
        url.pathname === "/api/auth/websocket-ticket/rpc" ||
        url.pathname === "/api/auth/websocket-ticket/media")
    ) {
      const token = bearerToken(
        typeof request.headers.authorization === "string"
          ? request.headers.authorization
          : undefined,
      );
      const cookie = cookieToken(
        typeof request.headers.cookie === "string" ? request.headers.cookie : undefined,
        nativeSessionCookieName(runtimeOptions),
      );
      const accessToken = token.length > 0 ? token : cookie;
      if (!hasNativeAccess(runtimeOptions, accessToken)) {
        sendHttp(response, 401, "unauthorized", "text/plain; charset=utf-8");
        return;
      }
      sendHttp(
        response,
        200,
        JSON.stringify({
          ticket: issueNativeTicket(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
        "application/json",
      );
      return;
    }
    const credential = nativeRequestCredential(request, runtimeOptions);
    if (!allowFallbackHttp(hasNativeAccess(runtimeOptions, credential))) {
      sendHttp(response, 401, "unauthorized", "text/plain; charset=utf-8");
      return;
    }
    proxyWhenReady(request, response, runtimeOptions);
  });

  server.on(
    "upgrade",
    (request: NodeHttp.IncomingMessage, socket: NodeNet.Socket, head: Buffer) => {
      const url = new URL(request.url ?? "/ws", "http://127.0.0.1");
      const ticket = url.searchParams.get("wsTicket") ?? "";
      const credential = nativeRequestCredential(request, runtimeOptions);
      const nativeAuthorized =
        hasNativeTicket(ticket) || hasNativeAccess(runtimeOptions, credential);
      const key = request.headers["sec-websocket-key"];
      const useFallback =
        nativeAuthorized && hasShellState(runtimeOptions.baseDir)
          ? true
          : allowFallbackWebSocket({
              authorized: nativeAuthorized,
              isFallbackTicket: fallbackTickets.has(ticket),
              fallbackActive: fallbackActive(),
              hasNativeTicket: hasNativeTicket(ticket),
            });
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
        !nativeAuthorized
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
  const foreignPid = liveForeignServerPid(options.baseDir);
  if (foreignPid !== undefined) {
    throw new Error(
      `Another T3 Code server is already using ${options.baseDir} (pid ${String(foreignPid)}). Stop it first (\`t3 service stop\`) so the native CLI can open ~/.t3.`,
    );
  }
  ensureAuthSchema(options.baseDir);
  const bootstrapLink = createPairingLink(options.baseDir, {
    subject: "administrative-bootstrap",
    ttlMs: 24 * 60 * 60 * 1000,
  });
  const token = bootstrapLink.credential;
  await ensureLazyClientAssets(options.baseDir);
  const server = listenLean(options);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => resolve());
  });
  NodeFS.mkdirSync(NodePath.join(options.baseDir, "userdata"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(options.baseDir, "userdata", "server-runtime.json"),
    `${JSON.stringify({
      version: 1,
      pid: process.pid,
      host: options.host,
      port: options.port,
      origin: `http://${options.host === "0.0.0.0" || options.host === "::" ? "127.0.0.1" : options.host}:${String(options.port)}`,
      startedAt: new Date().toISOString(),
      serverVersion: "0.1.13",
      managedPolicy: null,
      ownerId: nativeEnvironmentId(options.baseDir),
    })}
`,
  );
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
  setRuntimeListen({
    baseDir: options.baseDir,
    host: options.host,
    port: options.port,
  });
  const runtimeTicker = setInterval(() => {
    persistRuntimeStatus();
  }, 15_000);
  runtimeTicker.unref();
  process.stdout.write(
    `pairingUrl: http://${options.host === "0.0.0.0" || options.host === "::" ? "127.0.0.1" : options.host}:${String(options.port)}/pair#token=${token}\n`,
  );
};
