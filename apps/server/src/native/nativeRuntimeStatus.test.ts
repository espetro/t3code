import * as NodeFS from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import {
  formatDoctorRuntime,
  formatPrometheus,
  persistRuntimeStatus,
  readRuntimeStatus,
  resetRuntimeStatusForTests,
  setRuntimeFallback,
  setRuntimeListen,
} from "./nativeRuntimeStatus.ts";

it("exposes prometheus gauges for native rss, fallback readiness, and otel config", () => {
  resetRuntimeStatusForTests();
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "native-runtime-"));
  setRuntimeListen({ baseDir: root, host: "127.0.0.1", port: 18775 });
  setRuntimeFallback({
    pid: process.pid,
    port: 34501,
    ready: true,
    spawnedAt: "2026-12-01T21:00:00.000Z",
    readyAt: "2026-12-01T21:00:01.500Z",
    readyWaitMs: 1557,
  });
  const text = formatPrometheus(
    readRuntimeStatus({
      T3CODE_OTLP_TRACES_URL: "http://127.0.0.1:4318/v1/traces",
    }),
  );
  expect(text).toContain("t3_native_process_resident_memory_bytes ");
  expect(text).toContain("t3_native_fallback_up 1");
  expect(text).toContain("t3_native_fallback_ready_wait_seconds 1.557");
  expect(text).toContain("t3_native_otel_export_configured 1");
  persistRuntimeStatus();
  const doctor = formatDoctorRuntime(root);
  expect(doctor).toContain(`pid ${String(process.pid)}`);
  expect(doctor).toContain("fallback pid");
  expect(doctor).toContain("18775");
});

it("treats OTEL_SDK_DISABLED=true as disabled and omits fallback gauges when idle", () => {
  resetRuntimeStatusForTests();
  const status = readRuntimeStatus({ OTEL_SDK_DISABLED: "true" });
  expect(status.otelSdkDisabled).toBe(true);
  expect(status.fallback).toBeUndefined();
  const text = formatPrometheus(status);
  expect(text).toContain("t3_native_fallback_up 0");
  expect(text).not.toContain("t3_native_fallback_ready_wait_seconds");
});
