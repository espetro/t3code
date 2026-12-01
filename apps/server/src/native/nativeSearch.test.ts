// @effect-diagnostics nodeBuiltinImport:off -- Search tests write a temp sqlite file.
import * as NodeFS from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { scanNativeMessages } from "./nativeSearchScan.ts";
import { indexNativeMessage, searchNativeMessages } from "./nativeSearch.ts";

it("indexes messages in FTS5 and returns snippets", () => {
  const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "t3-native-search-"));
  indexNativeMessage(baseDir, {
    threadId: "t1",
    messageId: "m1",
    projectId: "p1",
    source: "user",
    createdAt: "2026-01-01T00:00:00.000Z",
    text: "the native server should find this needle in hay",
  });
  const hits = searchNativeMessages(baseDir, "needle", 10);
  expect(hits?.some((hit) => hit.messageId === "m1")).toBe(true);
  expect(hits?.[0]?.snippet.toLowerCase()).toContain("needle");
  NodeFS.rmSync(baseDir, { recursive: true, force: true });
});

it("scans in-memory messages when FTS is empty", () => {
  const hits = scanNativeMessages(
    [
      {
        thread: { id: "t1", projectId: "p1" },
        messages: [{ id: "m1", role: "user", text: "hello world", createdAt: "now" }],
      },
    ],
    "hello",
    5,
  );
  expect(hits).toEqual([
    {
      threadId: "t1",
      projectId: "p1",
      source: "user",
      snippet: "hello world",
      messageCreatedAt: "now",
      hits: 1,
      messageId: "m1",
    },
  ]);
});
