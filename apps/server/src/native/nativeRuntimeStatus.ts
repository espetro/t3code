// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Native runtime status binds node builtins for local tooling.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface NativeListenStatus {
  readonly host: string;
  readonly port: number;
}

export interface NativeFallbackStatus {
  readonly pid: number | undefined;
  readonly port: number;
  readonly ready: boolean;
  readonly spawnedAt: string;
  readonly readyAt: string | undefined;
  readonly readyWaitMs: number | undefined;
  readonly rssBytes: number | undefined;
}

export interface NativeRuntimeStatus {
  readonly schemaVersion: 1;
  readonly kind: "native";
  readonly pid: number;
  readonly ppid: number | undefined;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly listen: NativeListenStatus;
  readonly rssBytes: number;
  readonly cpuUserUs: number;
  readonly cpuSystemUs: number;
  readonly fallback: NativeFallbackStatus | undefined;
  readonly otelSdkDisabled: boolean;
  readonly otelExportConfigured: boolean;
}

export interface NativeRuntimeEvent {
  readonly t: string;
  readonly event: string;
  readonly pid: number;
  readonly waitMs?: number;
  readonly fallbackPid?: number;
  readonly fallbackPort?: number;
}

const EVENT_LOG_MAX_BYTES = 512 * 1024;

let listen: NativeListenStatus | undefined;
let startedAt: string | undefined;
let fallback: NativeFallbackStatus | undefined;
let persistBaseDir: string | undefined;

const otelExportConfigured = (env: NodeJS.ProcessEnv): boolean => {
  const keys = [
    "T3CODE_OTLP_TRACES_URL",
    "T3CODE_OTLP_METRICS_URL",
    "T3CODE_OTLP_LOGS_URL",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
    "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
    "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
  ];
  return keys.some((key) => {
    const value = env[key];
    return value !== undefined && value.length > 0;
  });
};

const otelSdkDisabled = (env: NodeJS.ProcessEnv): boolean => {
  const t3 = env.T3CODE_OTEL_SDK_DISABLED?.trim().toLowerCase();
  if (t3 === "1" || t3 === "true" || t3 === "yes" || t3 === "on") return true;
  return env.OTEL_SDK_DISABLED?.trim().toLowerCase() === "true";
};

export const pidRssBytes = (pid: number): number | undefined => {
  try {
    const statm = NodeFS.readFileSync(`/proc/${String(pid)}/statm`, "utf8");
    const pages = Number(statm.trim().split(/\s+/)[1]);
    if (!Number.isFinite(pages) || pages < 0) return undefined;
    return pages * 4096;
  } catch {
    return undefined;
  }
};

export const setRuntimeListen = (input: {
  readonly baseDir: string;
  readonly host: string;
  readonly port: number;
}): void => {
  persistBaseDir = input.baseDir;
  listen = { host: input.host, port: input.port };
  startedAt = startedAt ?? new Date().toISOString();
  persistRuntimeStatus();
  appendRuntimeEvent({ event: "listen", pid: process.pid });
};

export const setRuntimeFallback = (input: {
  readonly pid: number | undefined;
  readonly port: number;
  readonly ready: boolean;
  readonly spawnedAt: string;
  readonly readyAt?: string;
  readonly readyWaitMs?: number;
}): void => {
  fallback = {
    pid: input.pid,
    port: input.port,
    ready: input.ready,
    spawnedAt: input.spawnedAt,
    readyAt: input.readyAt,
    readyWaitMs: input.readyWaitMs,
    rssBytes: input.pid === undefined ? undefined : pidRssBytes(input.pid),
  };
  persistRuntimeStatus();
};

export const clearRuntimeFallback = (): void => {
  const previous = fallback;
  fallback = undefined;
  persistRuntimeStatus();
  if (previous !== undefined) {
    appendRuntimeEvent({
      event: "fallback_stop",
      pid: process.pid,
      ...(previous.pid === undefined ? {} : { fallbackPid: previous.pid }),
      fallbackPort: previous.port,
    });
  }
};

export const appendRuntimeEvent = (input: {
  readonly event: string;
  readonly pid: number;
  readonly waitMs?: number;
  readonly fallbackPid?: number;
  readonly fallbackPort?: number;
}): void => {
  const baseDir = persistBaseDir;
  if (baseDir === undefined) return;
  const line = `${JSON.stringify({
    t: new Date().toISOString(),
    event: input.event,
    pid: input.pid,
    ...(input.waitMs === undefined ? {} : { waitMs: input.waitMs }),
    ...(input.fallbackPid === undefined ? {} : { fallbackPid: input.fallbackPid }),
    ...(input.fallbackPort === undefined ? {} : { fallbackPort: input.fallbackPort }),
  } satisfies NativeRuntimeEvent)}\n`;
  const file = runtimeEventsPath(baseDir);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  try {
    if (NodeFS.existsSync(file) && NodeFS.statSync(file).size + line.length > EVENT_LOG_MAX_BYTES) {
      NodeFS.renameSync(file, `${file}.1`);
    }
  } catch {
    // Keep appending even if rotation fails.
  }
  NodeFS.appendFileSync(file, line);
};

export const readRuntimeStatus = (env: NodeJS.ProcessEnv = process.env): NativeRuntimeStatus => {
  const cpu = process.cpuUsage();
  const rss = process.memoryUsage().rss;
  const currentFallback =
    fallback === undefined
      ? undefined
      : {
          ...fallback,
          rssBytes:
            fallback.pid === undefined ? fallback.rssBytes : (pidRssBytes(fallback.pid) ?? fallback.rssBytes),
        };
  return {
    schemaVersion: 1,
    kind: "native",
    pid: process.pid,
    ppid: process.ppid,
    startedAt: startedAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    listen: listen ?? { host: "127.0.0.1", port: 0 },
    rssBytes: rss,
    cpuUserUs: cpu.user,
    cpuSystemUs: cpu.system,
    fallback: currentFallback,
    otelSdkDisabled: otelSdkDisabled(env),
    otelExportConfigured: otelExportConfigured(env),
  };
};

export const formatPrometheus = (status: NativeRuntimeStatus): string => {
  const fallbackUp = status.fallback?.ready === true ? 1 : 0;
  const fallbackWait =
    status.fallback?.readyWaitMs === undefined ? undefined : status.fallback.readyWaitMs / 1000;
  const lines = [
    "# HELP t3_native_process_resident_memory_bytes Resident set of the native t3 process.",
    "# TYPE t3_native_process_resident_memory_bytes gauge",
    `t3_native_process_resident_memory_bytes ${String(status.rssBytes)}`,
    "# HELP t3_native_fallback_up 1 when the Node compatibility server has answered /api/orchestration/shell 200.",
    "# TYPE t3_native_fallback_up gauge",
    `t3_native_fallback_up ${String(fallbackUp)}`,
    "# HELP t3_native_otel_export_configured 1 when an OTLP endpoint is set in the environment.",
    "# TYPE t3_native_otel_export_configured gauge",
    `t3_native_otel_export_configured ${status.otelExportConfigured ? "1" : "0"}`,
  ];
  if (status.fallback?.rssBytes !== undefined) {
    lines.push(
      "# HELP t3_native_fallback_resident_memory_bytes Resident set of the Node compatibility server.",
      "# TYPE t3_native_fallback_resident_memory_bytes gauge",
      `t3_native_fallback_resident_memory_bytes ${String(status.fallback.rssBytes)}`,
    );
  }
  if (fallbackWait !== undefined) {
    lines.push(
      "# HELP t3_native_fallback_ready_wait_seconds Time from fallback spawn until shell 200.",
      "# TYPE t3_native_fallback_ready_wait_seconds gauge",
      `t3_native_fallback_ready_wait_seconds ${String(fallbackWait)}`,
    );
  }
  return `${lines.join("\n")}\n`;
};

export const runtimeStatusPath = (baseDir: string): string =>
  NodePath.join(baseDir, "userdata", "logs", "runtime-status.json");

export const runtimeEventsPath = (baseDir: string): string =>
  NodePath.join(baseDir, "userdata", "logs", "runtime-events.ndjson");

export const persistRuntimeStatus = (): NativeRuntimeStatus => {
  const status = readRuntimeStatus();
  const baseDir = persistBaseDir;
  if (baseDir === undefined) return status;
  const file = runtimeStatusPath(baseDir);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, `${JSON.stringify(status)}\n`);
  return status;
};

export const formatDoctorRuntime = (baseDir: string): string | undefined => {
  const file = runtimeStatusPath(baseDir);
  if (!NodeFS.existsSync(file)) return undefined;
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const pid = Reflect.get(parsed, "pid");
    const rss = Reflect.get(parsed, "rssBytes");
    const fallbackRow = Reflect.get(parsed, "fallback");
    const listenRow = Reflect.get(parsed, "listen");
    const port =
      typeof listenRow === "object" && listenRow !== null ? Reflect.get(listenRow, "port") : undefined;
    const fallbackPid =
      typeof fallbackRow === "object" && fallbackRow !== null
        ? Reflect.get(fallbackRow, "pid")
        : undefined;
    const readyWait =
      typeof fallbackRow === "object" && fallbackRow !== null
        ? Reflect.get(fallbackRow, "readyWaitMs")
        : undefined;
    const rssMiB = typeof rss === "number" ? `${(rss / (1024 * 1024)).toFixed(1)}MiB` : "unknown";
    const fallbackText =
      fallbackRow === undefined || fallbackRow === null
        ? "none"
        : `pid ${String(fallbackPid ?? "?")} wait ${String(readyWait ?? "?")}ms`;
    return `runtime: pid ${String(pid)} rss ${rssMiB} listen ${String(port ?? "?")} fallback ${fallbackText}`;
  } catch {
    return undefined;
  }
};

export const resetRuntimeStatusForTests = (): void => {
  listen = undefined;
  startedAt = undefined;
  fallback = undefined;
  persistBaseDir = undefined;
};
