// @effect-diagnostics nodeBuiltinImport:off -- Native Codex provider binds node builtins directly.
// Headless Codex CLI: `codex exec --json` (or `exec resume`) emits one JSON object
// per stdout line. Frames carry thread ids, agent_message text, and tool items.
import * as NodeChildProcess from "node:child_process";

export interface CodexToolEvent {
  readonly kind: "command" | "file-change" | "file-read" | "list";
  readonly title: string;
  readonly detail: string;
}

export interface CodexTurnResult {
  readonly text: string;
  readonly sessionId?: string;
  readonly error: boolean;
  readonly errorMessage?: string;
}

export interface CodexJsonlDelta {
  readonly sessionId?: string;
  readonly text?: string;
  readonly replaceText?: boolean;
  readonly tool?: CodexToolEvent;
  readonly error?: string;
  readonly done?: boolean;
}

const itemText = (item: unknown): string => {
  if (typeof item !== "object" || item === null) return "";
  const text = Reflect.get(item, "text");
  return typeof text === "string" ? text : "";
};

const toolFromItem = (item: unknown): CodexToolEvent | undefined => {
  if (typeof item !== "object" || item === null) return undefined;
  const type = Reflect.get(item, "type");
  if (type === "command_execution") {
    const command = Reflect.get(item, "command") ?? Reflect.get(item, "aggregated_output");
    const detail = typeof command === "string" ? command : "";
    return { kind: "command", title: detail.slice(0, 80), detail };
  }
  if (type === "file_change") {
    const changes = Reflect.get(item, "changes");
    const first =
      Array.isArray(changes) && changes[0] !== undefined && typeof changes[0] === "object"
        ? Reflect.get(changes[0], "path")
        : Reflect.get(item, "path");
    const detail = typeof first === "string" ? first : "";
    return { kind: "file-change", title: `edit ${detail.split("/").pop() ?? detail}`.slice(0, 80), detail };
  }
  if (type === "mcp_tool_call" || type === "web_search") {
    const name = String(Reflect.get(item, "name") ?? type);
    return { kind: "list", title: name.slice(0, 80), detail: name };
  }
  return undefined;
};

/** One JSONL object from `codex exec --json`. Unknown shapes are ignored. */
export const parseCodexJsonlLine = (line: string): CodexJsonlDelta | undefined => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  let event: unknown;
  try {
    event = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (typeof event !== "object" || event === null) return undefined;
  const type = Reflect.get(event, "type");
  if (type === "thread.started") {
    const sessionId = Reflect.get(event, "thread_id");
    return typeof sessionId === "string" ? { sessionId } : undefined;
  }
  if (type === "error") {
    const message = Reflect.get(event, "message") ?? Reflect.get(event, "error");
    return { error: typeof message === "string" ? message : "codex error", done: true };
  }
  if (type === "turn.completed" || type === "turn.failed") {
    const error = type === "turn.failed" ? String(Reflect.get(event, "error") ?? "turn failed") : undefined;
    return error === undefined ? { done: true } : { error, done: true };
  }
  if (
    type === "item.started" ||
    type === "item.updated" ||
    type === "item.completed" ||
    type === "item.agent_message.delta"
  ) {
    const item = Reflect.get(event, "item") ?? event;
    const itemType = typeof item === "object" && item !== null ? Reflect.get(item, "type") : undefined;
    if (itemType === "agent_message" || itemType === "message" || type === "item.agent_message.delta") {
      const delta = Reflect.get(event, "delta") ?? Reflect.get(event, "text");
      const text = itemText(item);
      if (typeof delta === "string" && delta.length > 0) return { text: delta };
      if (text.length > 0) return { text, replaceText: type !== "item.started" };
    }
    const tool = toolFromItem(item);
    if (tool !== undefined && type !== "item.updated") return { tool };
  }
  return undefined;
};

export const spawnCodexTurn = (options: {
  readonly cwd: string;
  readonly prompt: string;
  readonly codexBin?: string;
  readonly model?: string;
  readonly sessionId?: string;
  readonly runtimeMode?: string;
  readonly env?: Record<string, string | undefined>;
  readonly onText: (text: string) => void;
  readonly onToolEvent: (event: CodexToolEvent) => void;
  readonly onSpawn?: (processHandle: { kill: (signal?: string) => void }) => void;
}): Promise<CodexTurnResult> =>
  new Promise((resolve) => {
    const sandbox = options.runtimeMode === "full-access" ? "workspace-write" : "read-only";
    const modelArgs =
      options.model !== undefined && options.model.length > 0 && options.model !== "replay"
        ? ["--model", options.model]
        : [];
    const resume =
      options.sessionId !== undefined && options.sessionId.length > 0
        ? ["resume", options.sessionId]
        : [];
    const args = [
      "exec",
      ...resume,
      "--json",
      "--skip-git-repo-check",
      ...(resume.length === 0 ? ["--ephemeral"] : []),
      "-s",
      sandbox,
      ...modelArgs,
      "-",
    ];
    const child = NodeChildProcess.spawn(options.codexBin ?? "codex", args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...options.env },
    });
    if (options.onSpawn !== undefined) {
      options.onSpawn({
        kill: (signal?: string) => {
          child.kill((signal ?? "SIGTERM") as never);
        },
      });
    }
    child.stdin?.write(options.prompt);
    child.stdin?.end();
    let sessionId = options.sessionId;
    let text = "";
    let finished = false;
    let stderr = "";
    let lineBuffer = "";
    const finish = (errorMessage?: string) => {
      if (finished) return;
      finished = true;
      if (errorMessage !== undefined) {
        resolve({
          text: text.length > 0 ? text : errorMessage,
          ...(sessionId === undefined ? {} : { sessionId }),
          error: true,
          errorMessage,
        });
        return;
      }
      resolve({
        text,
        ...(sessionId === undefined ? {} : { sessionId }),
        error: text.length === 0,
        ...(text.length === 0 ? { errorMessage: stderr.slice(0, 200) || "empty result" } : {}),
      });
    };
    const handleLine = (line: string) => {
      const delta = parseCodexJsonlLine(line);
      if (delta === undefined) return;
      if (delta.sessionId !== undefined) sessionId = delta.sessionId;
      if (delta.text !== undefined) {
        text = delta.replaceText === true ? delta.text : `${text}${delta.text}`;
        options.onText(text);
      }
      if (delta.tool !== undefined) options.onToolEvent(delta.tool);
      if (delta.error !== undefined) {
        finish(delta.error.slice(0, 200));
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      lineBuffer += chunk.toString("utf8");
      for (;;) {
        const newline = lineBuffer.indexOf("\n");
        if (newline < 0) break;
        const line = lineBuffer.slice(0, newline);
        lineBuffer = lineBuffer.slice(newline + 1);
        handleLine(line);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4_000) stderr += chunk.toString("utf8");
    });
    child.on("error", (error: Error) => {
      finish(`spawn error: ${error.message}`);
    });
    child.on("exit", (code: number | null) => {
      if (lineBuffer.trim().length > 0) handleLine(lineBuffer);
      if (!finished) {
        if (code !== 0) {
          finish(`codex exited with code ${String(code ?? -1)}: ${stderr.slice(0, 200)}`);
          return;
        }
        finish();
      }
    });
  });
