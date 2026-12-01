// @effect-diagnostics nodeBuiltinImport:off -- Codex provider tests spawn a fake CLI.
import * as NodeFS from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { parseCodexJsonlLine, spawnCodexTurn } from "./nativeCodexProvider.ts";

it("parses Codex exec JSONL thread, message, and tool frames", () => {
  expect(parseCodexJsonlLine('{"type":"thread.started","thread_id":"t1"}')).toEqual({
    sessionId: "t1",
  });
  expect(
    parseCodexJsonlLine(
      '{"type":"item.completed","item":{"type":"agent_message","text":"hello"}}',
    ),
  ).toEqual({ text: "hello", replaceText: true });
  expect(
    parseCodexJsonlLine(
      '{"type":"item.completed","item":{"type":"command_execution","command":"ls"}}',
    ),
  ).toEqual({ tool: { kind: "command", title: "ls", detail: "ls" } });
  expect(parseCodexJsonlLine('{"type":"turn.completed"}')).toEqual({ done: true });
});

it("spawns a fake Codex CLI and streams JSONL text", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "t3-native-codex-"));
  const bin = NodePath.join(dir, "codex");
  NodeFS.writeFileSync(
    bin,
    `#!/usr/bin/env node
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "sess-1" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok:" + Buffer.concat(chunks).toString("utf8") } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
});
`,
  );
  NodeFS.chmodSync(bin, 0o755);
  const texts: Array<string> = [];
  const result = await spawnCodexTurn({
    cwd: dir,
    prompt: "hi",
    codexBin: bin,
    onText: (text) => {
      texts.push(text);
    },
    onToolEvent: () => undefined,
  });
  expect(result.error).toBe(false);
  expect(result.sessionId).toBe("sess-1");
  expect(result.text).toContain("ok:hi");
  expect(texts.at(-1)).toContain("ok:hi");
  NodeFS.rmSync(dir, { recursive: true, force: true });
});
