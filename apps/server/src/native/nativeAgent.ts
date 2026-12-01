// @effect-diagnostics nodeBuiltinImport:off -- Native agent loop binds node builtins directly.
// OpenAI-compatible agent loop: multi-round tool use over the chat-completions
// SSE protocol. Tools operate inside the thread workspace; rounds continue
// until the model answers without tool calls or the round cap is hit.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface NativeAgentToolEvent {
  readonly kind: "command" | "file-change" | "file-read" | "list";
  readonly title: string;
  readonly detail: string;
}

export interface NativeAgentCommandChunk {
  readonly chunk: string;
  readonly done: boolean;
}

interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly argumentsJson: string;
}

const AGENT_ROUND_CAP = 12;
const COMMAND_TIMEOUT_MS = 30_000;
const OUTPUT_CAP = 8_000;

const capOutput = (text: string): string =>
  text.length > OUTPUT_CAP ? `${text.slice(0, OUTPUT_CAP)}\n… (truncated)` : text;

const resolveInWorkspace = (workspace: string, input: string): string | undefined => {
  const root = NodePath.resolve(workspace);
  const resolved = NodePath.isAbsolute(input)
    ? NodePath.resolve(input)
    : NodePath.resolve(root, input);
  if (resolved !== root && !resolved.startsWith(root + NodePath.sep)) return undefined;
  return resolved;
};

const runShellCommand = (
  workspace: string,
  command: string,
  onChunk?: (event: NativeAgentCommandChunk) => void,
): Promise<string> =>
  new Promise((resolve) => {
    const child = NodeChildProcess.spawn("sh", ["-c", command], {
      cwd: workspace,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (out.length < OUTPUT_CAP * 2) out += text;
      onChunk?.({ chunk: text, done: false });
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (err.length < OUTPUT_CAP) err += text;
      onChunk?.({ chunk: text, done: false });
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, COMMAND_TIMEOUT_MS);
    child.on("exit", (code: number | null) => {
      clearTimeout(timer);
      const body = out.length > 0 ? out : err;
      onChunk?.({ chunk: "", done: true });
      resolve(`exit ${String(code ?? -1)}\n${capOutput(body)}`);
    });
    child.on("error", (error: Error) => {
      clearTimeout(timer);
      onChunk?.({ chunk: "", done: true });
      resolve(`spawn error: ${error.message}`);
    });
  });

const executeTool = async (
  workspace: string,
  call: ToolCall,
  onEvent: (event: NativeAgentToolEvent) => void,
  onCommandChunk?: (event: NativeAgentCommandChunk) => void,
): Promise<string> => {
  let args: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(call.argumentsJson);
    if (typeof parsed === "object" && parsed !== null) args = parsed as Record<string, unknown>;
  } catch {
    return "error: invalid tool arguments json";
  }
  const stringArg = (key: string): string => {
    const value = Reflect.get(args, key);
    return typeof value === "string" ? value : "";
  };
  if (call.name === "read_file") {
    const target = resolveInWorkspace(workspace, stringArg("path"));
    if (target === undefined) return "error: path escapes the workspace";
    try {
      const content = NodeFS.readFileSync(target, "utf8");
      onEvent({ kind: "file-read", title: `read ${NodePath.basename(target)}`, detail: target });
      return capOutput(content);
    } catch (error) {
      return `error: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  if (call.name === "write_file") {
    const target = resolveInWorkspace(workspace, stringArg("path"));
    if (target === undefined) return "error: path escapes the workspace";
    try {
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFS.writeFileSync(target, stringArg("content"), "utf8");
      onEvent({ kind: "file-change", title: `write ${NodePath.basename(target)}`, detail: target });
      return "ok";
    } catch (error) {
      return `error: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  if (call.name === "list_directory") {
    const target = resolveInWorkspace(workspace, stringArg("path") || ".");
    if (target === undefined) return "error: path escapes the workspace";
    try {
      const entries = NodeFS.readdirSync(target, { withFileTypes: true });
      const listing = entries
        .slice(0, 200)
        .map((entry) => `${entry.isDirectory() ? "d" : "f"} ${entry.name}`)
        .join("\n");
      onEvent({ kind: "list", title: `ls ${NodePath.basename(target) || "."}`, detail: target });
      return listing.length > 0 ? listing : "(empty)";
    } catch (error) {
      return `error: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  if (call.name === "run_command") {
    const command = stringArg("command");
    if (command.length === 0) return "error: empty command";
    onEvent({ kind: "command", title: command.slice(0, 80), detail: command });
    return await runShellCommand(workspace, command, onCommandChunk);
  }
  return `error: unknown tool ${call.name}`;
};

const AGENT_TOOLS = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a UTF-8 text file inside the workspace.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Workspace-relative file path" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Write a UTF-8 text file inside the workspace, creating parent directories.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative file path" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_directory",
      description: "List entries of a directory inside the workspace.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Workspace-relative directory path" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: "Run a shell command inside the workspace (30s timeout, output capped).",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
  },
];

interface AgentConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly model: string;
}

interface RoundResult {
  readonly text: string;
  readonly toolCalls: ReadonlyArray<ToolCall>;
  readonly finishReason: string;
  readonly error?: string;
}

// Streaming accumulation covers both content deltas and tool_calls fragments:
// the model can stream partial argument json across many SSE chunks.
const requestRound = async (
  config: AgentConfig,
  messages: ReadonlyArray<Record<string, unknown>>,
  onText: (text: string) => void,
): Promise<RoundResult> => {
  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: config.model,
        stream: true,
        tools: AGENT_TOOLS,
        messages,
      }),
    });
  } catch (error) {
    return {
      text: "",
      toolCalls: [],
      finishReason: "error",
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (!response.ok || response.body === null) {
    return { text: "", toolCalls: [], finishReason: "error", error: `http ${String(response.status)}` };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let text = "";
  let finishReason = "stop";
  const toolCalls: Array<{ id: string; name: string; argumentsJson: string }> = [];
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
        if (typeof chunk !== "object" || chunk === null) continue;
        const choices = Reflect.get(chunk, "choices");
        const first = Array.isArray(choices)
          ? (choices[0] as Record<string, unknown> | undefined)
          : undefined;
        if (first === undefined) continue;
        const finish = Reflect.get(first, "finish_reason");
        if (typeof finish === "string" && finish.length > 0) finishReason = finish;
        const delta = Reflect.get(first, "delta");
        if (typeof delta !== "object" || delta === null) continue;
        const piece = Reflect.get(delta, "content");
        if (typeof piece === "string" && piece.length > 0) {
          text += piece;
          onText(text);
        }
        const deltaToolCalls = Reflect.get(delta, "tool_calls");
        if (Array.isArray(deltaToolCalls)) {
          for (const fragment of deltaToolCalls) {
            if (typeof fragment !== "object" || fragment === null) continue;
            const index = Reflect.get(fragment, "index");
            const slot = typeof index === "number" ? index : toolCalls.length - 1;
            const existing = toolCalls[slot];
            const idPart = Reflect.get(fragment, "id");
            const fn = Reflect.get(fragment, "function");
            const namePart =
              typeof fn === "object" && fn !== null ? Reflect.get(fn, "name") : undefined;
            const argsPart =
              typeof fn === "object" && fn !== null ? Reflect.get(fn, "arguments") : undefined;
            if (existing === undefined) {
              toolCalls[slot] = {
                id: typeof idPart === "string" ? idPart : `call_${String(slot)}`,
                name: typeof namePart === "string" ? namePart : "",
                argumentsJson: typeof argsPart === "string" ? argsPart : "",
              };
            } else {
              toolCalls[slot] = {
                id: existing.id,
                name:
                  typeof namePart === "string" && existing.name.length === 0
                    ? namePart
                    : existing.name,
                argumentsJson:
                  existing.argumentsJson + (typeof argsPart === "string" ? argsPart : ""),
              };
            }
          }
        }
      }
    }
  }
  return {
    text,
    toolCalls: toolCalls.filter((call) => call !== undefined && call.name.length > 0),
    finishReason,
  };
};

export interface NativeAgentTurnResult {
  readonly text: string;
  readonly error: boolean;
}

const AGENT_SYSTEM_PROMPT = [
  "You are a coding agent running inside T3 Code, working in a workspace directory.",
  "Use the tools to inspect and modify files and run commands when the task requires it.",
  "Answer concisely. When you change files, say what you changed.",
].join(" ");

export const runNativeAgentTurn = async (options: {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly workspace: string;
  readonly history: ReadonlyArray<{ readonly role: string; readonly content: string }>;
  readonly onText: (text: string) => void;
  readonly onToolEvent: (event: NativeAgentToolEvent) => void;
  readonly onCommandChunk?: (event: NativeAgentCommandChunk) => void;
}): Promise<NativeAgentTurnResult> => {
  const config: AgentConfig = { apiKey: options.apiKey, baseUrl: options.baseUrl, model: options.model };
  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: AGENT_SYSTEM_PROMPT },
    ...options.history.map((message) => ({ role: message.role, content: message.content })),
  ];
  let finalText = "";
  for (let round = 0; round < AGENT_ROUND_CAP; round += 1) {
    const result = await requestRound(config, messages, (text) => {
      if (round === 0 || text.length > 0) options.onText(text);
    });
    if (result.error !== undefined) {
      return { text: `Provider error: ${result.error}`, error: true };
    }
    if (result.toolCalls.length === 0) {
      finalText = result.text.length > 0 ? result.text : finalText;
      if (finalText.length === 0) return { text: "Provider returned an empty response.", error: true };
      return { text: finalText, error: false };
    }
    // Assistant message must echo the tool calls before their results.
    messages.push({
      role: "assistant",
      content: result.text,
      tool_calls: result.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.argumentsJson },
      })),
    });
    if (result.text.length > 0) finalText = result.text;
    for (const call of result.toolCalls) {
      const output = await executeTool(
        options.workspace,
        call,
        options.onToolEvent,
        options.onCommandChunk,
      );
      messages.push({ role: "tool", tool_call_id: call.id, content: output });
    }
  }
  return {
    text: finalText.length > 0 ? finalText : "Stopped after the tool-use round cap.",
    error: finalText.length === 0,
  };
};
