// @effect-diagnostics nodeBuiltinImport:off -- Native claude provider binds node builtins directly.
// Headless Claude Code provider: spawns the claude CLI per turn with
// stream-json output, parses ndjson frames into text deltas and tool
// events, and threads sessions through --resume for continuity.
import * as NodeChildProcess from "node:child_process";

export interface ClaudeToolEvent {
  readonly kind: "command" | "file-change" | "file-read" | "list";
  readonly title: string;
  readonly detail: string;
}

export interface ClaudeTurnResult {
  readonly text: string;
  readonly sessionId?: string;
  readonly error: boolean;
  readonly errorMessage?: string;
}

const TOOL_KIND_MAP: Record<string, ClaudeToolEvent["kind"]> = {
  Bash: "command",
  Write: "file-change",
  Edit: "file-change",
  NotebookEdit: "file-change",
  Read: "file-read",
  LS: "list",
  Glob: "list",
  Grep: "list",
};

const toolDetail = (name: string, input: unknown): string => {
  if (typeof input !== "object" || input === null) return "";
  if (name === "Bash") {
    const command = Reflect.get(input, "command");
    return typeof command === "string" ? command : "";
  }
  const filePath = Reflect.get(input, "file_path") ?? Reflect.get(input, "path");
  return typeof filePath === "string" ? filePath : "";
};

const toolTitle = (name: string, detail: string): string => {
  if (name === "Bash") return detail.slice(0, 80);
  return `${name.toLowerCase()} ${detail.split("/").pop() ?? detail}`.slice(0, 80);
};

// claude stream-json emits one event per line: system/init once, assistant
// messages as content streams, and a single result frame at the end.
export const spawnClaudeTurn = (options: {
  readonly cwd: string;
  readonly prompt: string;
  readonly claudeBin?: string;
  readonly model?: string;
  readonly sessionId?: string;
  readonly runtimeMode?: string;
  readonly env?: Record<string, string | undefined>;
  readonly onText: (text: string) => void;
  readonly onToolEvent: (event: ClaudeToolEvent) => void;
  readonly onSpawn?: (processHandle: { kill: (signal?: string) => void }) => void;
}): Promise<ClaudeTurnResult> =>
  new Promise((resolve) => {
    const args = [
      "-p",
      options.prompt,
      "--output-format",
      "stream-json",
      "--verbose",
      ...(options.model !== undefined && options.model.length > 0
        ? ["--model", options.model]
        : []),
      ...(options.sessionId !== undefined && options.sessionId.length > 0
        ? ["--resume", options.sessionId]
        : []),
      ...(options.runtimeMode === "full-access" ? ["--dangerously-skip-permissions"] : []),
    ];
    const child = NodeChildProcess.spawn(options.claudeBin ?? "claude", args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...options.env },
    });
    if (options.onSpawn !== undefined) {
      options.onSpawn({
        kill: (signal?: string) => {
          child.kill((signal ?? "SIGTERM") as never);
        },
      });
    }
    let sessionId = options.sessionId;
    let text = "";
    let resultText = "";
    let finished = false;
    let stderr = "";
    let lineBuffer = "";
    const finish = (errorMessage?: string) => {
      if (finished) return;
      finished = true;
      const finalText = resultText.length > 0 ? resultText : text;
      if (errorMessage !== undefined) {
        resolve({
          text: finalText.length > 0 ? finalText : errorMessage,
          ...(sessionId === undefined ? {} : { sessionId }),
          error: true,
          errorMessage,
        });
        return;
      }
      resolve({
        text: finalText,
        ...(sessionId === undefined ? {} : { sessionId }),
        error: finalText.length === 0,
        ...(finalText.length === 0 ? { errorMessage: stderr.slice(0, 200) || "empty result" } : {}),
      });
    };
    const handleLine = (line: string) => {
      if (line.trim().length === 0) return;
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof event !== "object" || event === null) return;
      const type = Reflect.get(event, "type");
      if (type === "system") {
        const sid = Reflect.get(event, "session_id");
        if (typeof sid === "string") sessionId = sid;
        return;
      }
      if (type === "assistant") {
        const message = Reflect.get(event, "message");
        const content =
          typeof message === "object" && message !== null
            ? Reflect.get(message, "content")
            : undefined;
        if (!Array.isArray(content)) return;
        for (const block of content) {
          if (typeof block !== "object" || block === null) continue;
          const blockType = Reflect.get(block, "type");
          if (blockType === "text") {
            const piece = Reflect.get(block, "text");
            if (typeof piece === "string" && piece.length > 0) {
              text = text.length > 0 ? `${text}\n${piece}` : piece;
              options.onText(text);
            }
          } else if (blockType === "tool_use") {
            const name = Reflect.get(block, "name");
            const input = Reflect.get(block, "input");
            if (typeof name === "string") {
              const detail = toolDetail(name, input);
              options.onToolEvent({
                kind: TOOL_KIND_MAP[name] ?? "command",
                title: toolTitle(name, detail),
                detail,
              });
            }
          }
        }
        return;
      }
      if (type === "result") {
        const result = Reflect.get(event, "result");
        if (typeof result === "string" && result.length > 0) resultText = result;
        const isError = Reflect.get(event, "is_error");
        if (isError === true && resultText.length > 0) {
          finish(resultText.slice(0, 200));
          return;
        }
        finish();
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
          finish(`claude exited with code ${String(code ?? -1)}: ${stderr.slice(0, 200)}`);
          return;
        }
        finish();
      }
    });
  });
