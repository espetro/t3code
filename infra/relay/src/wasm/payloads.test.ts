import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

import {
  sanitizeApnsNotificationPayload,
  truncateText,
} from "../agentActivity/agentActivityPayloads.ts";
import { instantiatePayloadsWasm } from "./payloads.ts";

const wasmPath = NodePath.join(
  NodeURL.fileURLToPath(new URL("..", import.meta.url)),
  "wasm",
  "payloads.wasm",
);

const wasmExists = NodeFS.existsSync(wasmPath);

describe("payloads wasm reactor", () => {
  it.skipIf(!wasmExists)("matches the TypeScript implementation on truncation cases", async () => {
    const wasm = await instantiatePayloadsWasm(NodeFS.readFileSync(wasmPath));
    const cases = [
      ["", 10],
      ["short", 10],
      ["  padded short  ", 100],
      ["a".repeat(500), 120],
      ["multi word status text that keeps going and going", 40],
      ["emoji tail \u{1F600}", 8],
      ["exactly ten", 11],
    ] as const;
    for (const [input, maxLength] of cases) {
      expect(wasm.truncateText(input, maxLength)).toBe(truncateText(input, maxLength));
    }
  });

  it.skipIf(!wasmExists)("matches the TypeScript sanitizer on notification payloads", async () => {
    const wasm = await instantiatePayloadsWasm(NodeFS.readFileSync(wasmPath));
    const payload = {
      title: "x".repeat(300),
      body: "status body",
      environmentId: "env-1",
      threadId: "thread-1",
      deepLink: "//evil-bypass",
      phase: "running",
      updatedAt: "2026-12-10T00:00:00.000Z",
    };
    const expected = JSON.stringify(sanitizeApnsNotificationPayload(payload));
    expect(wasm.sanitizeApnsPayloadJson(JSON.stringify(payload))).toBe(expected);
  });
});
