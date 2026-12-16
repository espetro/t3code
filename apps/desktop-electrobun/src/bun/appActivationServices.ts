// Desktop-app activation control socket. The packaged `t3 app` CLI speaks
// newline-delimited JSON over a per-user unix socket; the shell brokers one
// request at a time into the renderer, which owns project/thread creation.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { emitBridgeEvent, registerBridgeMethods } from "./rpcDispatcher.ts";
import { revealMainWindow } from "./windowServices.ts";

const PROTOCOL_VERSION = 1;
const MAX_REQUEST_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;

type ActivationRequest = {
  version: 1;
  requestId: string;
  type: "open-workspace";
  workspaceRoot: string;
  platform: "darwin" | "linux" | "win32";
};

type ActivationResponse =
  | {
      version: 1;
      requestId: string;
      ok: true;
      projectId: string;
      threadId: string;
    }
  | {
      version: 1;
      requestId: string;
      ok: false;
      code: string;
      message: string;
    };

const failure = (requestId: string, code: string, message: string): ActivationResponse => ({
  version: PROTOCOL_VERSION,
  requestId,
  ok: false,
  code,
  message,
});

const nonEmpty = (value: unknown) => typeof value === "string" && value.trim().length > 0;

const isActivationRequest = (value: unknown): value is ActivationRequest => {
  if (typeof value !== "object" || value === null) return false;
  const request = value as Record<string, unknown>;
  return (
    request.version === PROTOCOL_VERSION &&
    nonEmpty(request.requestId) &&
    request.type === "open-workspace" &&
    nonEmpty(request.workspaceRoot) &&
    (request.platform === "darwin" || request.platform === "linux" || request.platform === "win32")
  );
};

class ActivationBroker {
  private rendererReady = false;
  private active: {
    request: ActivationRequest;
    resolve: (response: ActivationResponse) => void;
    timeout: ReturnType<typeof setTimeout>;
  } | null = null;
  private queue: Array<{
    request: ActivationRequest;
    resolve: (response: ActivationResponse) => void;
    timeout: ReturnType<typeof setTimeout>;
  }> = [];

  setRendererReady(ready: boolean) {
    this.rendererReady = ready;
    if (ready) this.flush();
    if (!ready && this.active !== null) {
      this.settle(
        failure(
          this.active.request.requestId,
          "renderer-unavailable",
          "The T3 Code renderer became unavailable.",
        ),
      );
    }
  }

  complete(response: ActivationResponse) {
    if (this.active?.request.requestId !== response.requestId) return;
    this.settle(response);
  }

  cancel(requestId: string, response?: ActivationResponse) {
    const queuedIndex = this.queue.findIndex((entry) => entry.request.requestId === requestId);
    if (queuedIndex !== -1) {
      const [entry] = this.queue.splice(queuedIndex, 1);
      clearTimeout(entry.timeout);
      entry.resolve(
        response ??
          failure(
            requestId,
            "renderer-unavailable",
            "The command closed before T3 Code was ready.",
          ),
      );
      return;
    }
    if (this.active?.request.requestId === requestId) {
      this.settle(
        response ??
          failure(
            requestId,
            "renderer-unavailable",
            "The command closed before T3 Code was ready.",
          ),
      );
    }
  }

  request(request: ActivationRequest) {
    return new Promise<ActivationResponse>((resolve) => {
      if (
        this.active?.request.requestId === request.requestId ||
        this.queue.some((entry) => entry.request.requestId === request.requestId)
      ) {
        resolve(failure(request.requestId, "invalid-request", "The request id is already in use."));
        return;
      }
      const timeout = setTimeout(() => {
        this.cancel(
          request.requestId,
          failure(
            request.requestId,
            "request-timeout",
            "The desktop app did not finish opening the project in time.",
          ),
        );
      }, REQUEST_TIMEOUT_MS);
      this.queue.push({ request, resolve, timeout });
      this.flush();
    });
  }

  private settle(response: ActivationResponse) {
    const active = this.active;
    if (active === null) return;
    clearTimeout(active.timeout);
    this.active = null;
    active.resolve(response);
    this.flush();
  }

  private flush() {
    if (!this.rendererReady || this.active !== null || this.queue.length === 0) return;
    const entry = this.queue.shift();
    if (entry === undefined) return;
    this.active = entry;
    revealMainWindow();
    emitBridgeEvent("app-activation-request", entry.request);
  }
}

const broker = new ActivationBroker();

registerBridgeMethods({
  "appActivation.setReady": (params) => {
    broker.setRendererReady(params === true);
  },
  "appActivation.complete": (params) => {
    broker.complete(params as ActivationResponse);
  },
});

const shortHash = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest().subarray(0, 12).toString("hex");

const expandHome = (value: string) => {
  if (value === "~") return NodeOS.homedir();
  if (value.startsWith("~/")) return NodePath.join(NodeOS.homedir(), value.slice(2));
  return value;
};

const controlAddress = () => {
  const configured = process.env.T3CODE_HOME?.trim();
  const baseDir = NodePath.resolve(
    expandHome(
      configured === undefined || configured.length === 0
        ? NodePath.join(NodeOS.homedir(), ".t3")
        : configured,
    ),
  );
  const stateDir = NodePath.join(baseDir, "userdata");
  const stateHash = shortHash(stateDir);
  const userId = process.getuid?.() ?? 0;
  const directory = NodePath.join(NodeOS.tmpdir(), `t3code-${userId}`);
  return { directory, address: NodePath.join(directory, `${stateHash}.sock`) };
};

const ensurePrivateDirectory = (directory: string) => {
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = NodeFS.lstatSync(directory);
  const userId = process.getuid?.();
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error("activation socket path is not a directory");
  if (userId !== undefined && stat.uid !== userId)
    throw new Error("activation socket directory is owned by another user");
  NodeFS.chmodSync(directory, 0o700);
};

const requestIdOf = (value: unknown) => {
  if (typeof value === "object" && value !== null && "requestId" in value) {
    const requestId = (value as { requestId?: unknown }).requestId;
    if (typeof requestId === "string" && requestId.trim().length > 0) return requestId;
  }
  return "invalid-request";
};

const handleConnection = (socket: NodeNet.Socket) => {
  socket.setEncoding("utf8");
  let buffer = "";
  let handled = false;
  let activeRequestId: string | null = null;
  let responseSent = false;
  socket.setTimeout(5_000, () => socket.destroy());

  const finish = (response: ActivationResponse) => {
    responseSent = true;
    if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
  };

  socket.on("data", (chunk) => {
    if (handled) return;
    buffer += chunk;
    if (Buffer.byteLength(buffer, "utf8") > MAX_REQUEST_BYTES) {
      handled = true;
      finish(
        failure("invalid-request", "invalid-request", "The desktop app request is too large."),
      );
      return;
    }
    const newline = buffer.indexOf("\n");
    if (newline === -1) return;
    handled = true;
    socket.setTimeout(0);
    let parsed: unknown;
    try {
      parsed = JSON.parse(buffer.slice(0, newline));
    } catch {
      finish(
        failure("invalid-request", "invalid-request", "The desktop app request is not valid JSON."),
      );
      return;
    }
    if (!isActivationRequest(parsed)) {
      finish(
        failure(requestIdOf(parsed), "invalid-request", "The desktop app request is invalid."),
      );
      return;
    }
    activeRequestId = parsed.requestId;
    void broker.request(parsed).then(finish, () => {
      finish(
        failure(
          parsed.requestId,
          "internal-error",
          "T3 Code could not process the desktop app request.",
        ),
      );
    });
  });
  socket.on("error", () => socket.destroy());
  socket.on("close", () => {
    if (!responseSent && activeRequestId !== null) {
      broker.cancel(activeRequestId);
    }
  });
};

let activationServer: NodeNet.Server | null = null;

export const startAppActivationServer = () => {
  if (activationServer !== null || process.platform !== "linux") return;
  try {
    const { directory, address } = controlAddress();
    ensurePrivateDirectory(directory);
    if (NodeFS.existsSync(address)) NodeFS.unlinkSync(address);
    activationServer = NodeNet.createServer(handleConnection);
    activationServer.listen(address, () => {
      NodeFS.chmodSync(address, 0o600);
    });
    activationServer.unref();
  } catch (error) {
    console.error(`[shell] app activation socket unavailable: ${String(error)}`);
  }
};
