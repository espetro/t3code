// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- Native fallback supervisor and loopback proxy helpers.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { issueAuthSession } from "./authStore.ts";
import { resolveFallbackInvocation } from "./nativeFallbackResolve.ts";
import {
  appendRuntimeEvent,
  clearRuntimeFallback,
  setRuntimeFallback,
} from "./nativeRuntimeStatus.ts";

interface FallbackRunning {
  readonly port: number;
  readonly accessToken: string;
  readonly ready: Promise<void>;
  readonly child: NodeChildProcess.ChildProcess;
  readonly spawnedAt: string;
}

let running: FallbackRunning | undefined;
let starting: Promise<FallbackRunning> | undefined;
let shutdownHookInstalled = false;

const text = (chunk: unknown): string => String(chunk);

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

export const copyProxyHeaders = (
  source: NodeHttp.IncomingHttpHeaders,
  upstream: NodeHttp.ClientRequest,
  accessToken: string,
): void => {
  for (const [name, value] of Object.entries(source)) {
    if (HOP_BY_HOP.has(name.toLowerCase())) continue;
    if (name.toLowerCase() === "host") continue;
    if (Array.isArray(value)) {
      upstream.setHeader(name, value);
    } else if (value !== undefined) {
      upstream.setHeader(name, value);
    }
  }
  upstream.setHeader("authorization", `Bearer ${accessToken}`);
  if (upstream.getHeader("x-t3-orchestration-protocol") === undefined) {
    upstream.setHeader("x-t3-orchestration-protocol", "2");
  }
};

export const killProcessTree = (child: NodeChildProcess.ChildProcess): void => {
  const pid = child.pid;
  if (pid === undefined) return;
  const term = () => {
    try {
      if (process.platform === "win32") child.kill("SIGTERM");
      else process.kill(-pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        // Already gone.
      }
    }
  };
  const kill = () => {
    try {
      if (process.platform === "win32") child.kill("SIGKILL");
      else process.kill(-pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
  };
  term();
  setTimeout(kill, 2_000).unref();
};

export const stopFallback = (): void => {
  const current = running;
  running = undefined;
  starting = undefined;
  if (current === undefined) return;
  clearRuntimeFallback();
  killProcessTree(current.child);
};

const installShutdownHook = (): void => {
  if (shutdownHookInstalled) return;
  shutdownHookInstalled = true;
  const halt = () => {
    stopFallback();
  };
  process.once("SIGINT", () => {
    halt();
    process.exit(130);
  });
  process.once("SIGTERM", () => {
    halt();
    process.exit(143);
  });
  process.once("exit", halt);
};

function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error("Could not reserve a fallback port."));
      });
    });
  });
}

function httpExchange(
  port: number,
  path: string,
  headers: NodeHttp.OutgoingHttpHeaders,
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve) => {
    const request = NodeHttp.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "GET",
        timeout: 15_000,
        headers,
      },
      (response) => {
        const chunks: Array<Buffer> = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    request.once("error", () => resolve({ status: 0, body: "" }));
    request.once("timeout", () => {
      request.destroy();
      resolve({ status: 0, body: "" });
    });
    request.end();
  });
}

async function waitForFallback(
  port: number,
  child: NodeChildProcess.ChildProcess,
  accessToken: string,
): Promise<void> {
  const deadline = Date.now() + 120_000;
  const withProtocol = {
    authorization: `Bearer ${accessToken}`,
    "x-t3-orchestration-protocol": "2",
  };
  let lastStatus = 0;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Fallback server exited with code ${String(child.exitCode)}.`);
    }
    const current = await httpExchange(port, "/api/orchestration/shell", withProtocol);
    lastStatus = current.status;
    if (current.status === 200) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `Fallback server did not become ready within 120 seconds (last /api/orchestration/shell status ${String(lastStatus)}).`,
  );
}

const fallbackInvocation = (baseDir: string) =>
  resolveFallbackInvocation({
    execPath: process.execPath,
    baseDir,
    env: process.env,
  });

export const fallbackActive = (): boolean => running !== undefined || starting !== undefined;

export async function ensureFallback(options: {
  readonly baseDir: string;
  readonly publicPort: number;
  readonly projectPath?: string;
  readonly desktopBootstrapToken?: string;
}): Promise<FallbackRunning> {
  if (running !== undefined) {
    const current = running;
    return current.ready.then(() => current);
  }
  if (starting !== undefined) return starting;
  starting = (async () => {
    installShutdownHook();
    const accessToken =
      options.desktopBootstrapToken ??
      issueAuthSession(options.baseDir, { ttlMs: 24 * 60 * 60 * 1000 }).token;
    const port = await reservePort();
    const invocation = fallbackInvocation(options.baseDir);
    if (invocation === undefined) {
      throw new Error(
        "Fallback server is missing. Place bin.mjs next to the native binary, set T3_NATIVE_FALLBACK_BIN, or install official t3 so ~/.t3/runtime/versions/<version>/t3 exists.",
      );
    }
    const child = NodeChildProcess.spawn(
      invocation.command,
      [
        ...invocation.args,
        "serve",
        "--base-dir",
        options.baseDir,
        "--port",
        String(port),
        "--host",
        "127.0.0.1",
        "--mode",
        "web",
        "--dev-url",
        `http://127.0.0.1:${String(options.publicPort)}`,
        "--no-browser",
        ...(options.projectPath === undefined ? [] : [options.projectPath]),
      ],
      {
        cwd: NodePath.dirname(invocation.args[0] ?? invocation.command),
        env: {
          ...process.env,
          T3CODE_HOME: options.baseDir,
          T3CODE_DEV_AUTH_TOKEN: accessToken,
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      },
    );
    child.stdout?.on("data", (chunk: Buffer) => {
      process.stderr.write(`[fallback] ${text(chunk)}`);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write(`[fallback] ${text(chunk)}`);
    });
    const spawnedAt = new Date().toISOString();
    const spawnedMs = Date.now();
    setRuntimeFallback({
      pid: child.pid,
      port,
      ready: false,
      spawnedAt,
    });
    appendRuntimeEvent({
      event: "fallback_spawn",
      pid: process.pid,
      ...(child.pid === undefined ? {} : { fallbackPid: child.pid }),
      fallbackPort: port,
    });
    const next: FallbackRunning = {
      port,
      accessToken,
      child,
      spawnedAt,
      ready: waitForFallback(port, child, accessToken).then(() => {
        const readyWaitMs = Date.now() - spawnedMs;
        const readyAt = new Date().toISOString();
        setRuntimeFallback({
          pid: child.pid,
          port,
          ready: true,
          spawnedAt,
          readyAt,
          readyWaitMs,
        });
        appendRuntimeEvent({
          event: "fallback_ready",
          pid: process.pid,
          waitMs: readyWaitMs,
          ...(child.pid === undefined ? {} : { fallbackPid: child.pid }),
          fallbackPort: port,
        });
      }),
    };
    running = next;
    await next.ready;
    return next;
  })();
  try {
    return await starting;
  } finally {
    starting = undefined;
  }
}

export function proxyHttp(
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  fallback: FallbackRunning,
): void {
  const upstream = NodeHttp.request(
    {
      host: "127.0.0.1",
      port: fallback.port,
      path: request.url ?? "/",
      method: request.method ?? "GET",
    },
    (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
      upstreamResponse.pipe(response);
    },
  );
  copyProxyHeaders(request.headers, upstream, fallback.accessToken);
  upstream.setHeader("host", `127.0.0.1:${String(fallback.port)}`);
  upstream.once("error", () => {
    if (!response.headersSent) {
      response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
    }
    response.end("fallback unavailable");
  });
  request.pipe(upstream);
}

export function readJsonBody(response: NodeHttp.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    response.on("data", (chunk: Buffer) => chunks.push(chunk));
    response.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    response.once("error", reject);
  });
}

export function issueUpstreamTicket(fallback: FallbackRunning): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = NodeHttp.request(
      {
        host: "127.0.0.1",
        port: fallback.port,
        path: "/api/auth/websocket-ticket",
        method: "POST",
        headers: {
          authorization: `Bearer ${fallback.accessToken}`,
          "content-length": "0",
        },
      },
      (response) => {
        void readJsonBody(response).then((body) => {
          if ((response.statusCode ?? 500) >= 400) {
            reject(
              new Error(`Fallback ticket failed with ${String(response.statusCode)}: ${body}`),
            );
            return;
          }
          try {
            const parsed: unknown = JSON.parse(body);
            const ticket =
              typeof parsed === "object" && parsed !== null
                ? Reflect.get(parsed, "ticket")
                : undefined;
            if (typeof ticket !== "string" || ticket.length === 0) {
              reject(new Error("Fallback ticket response did not contain a ticket."));
              return;
            }
            resolve(ticket);
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        }, reject);
      },
    );
    request.once("error", reject);
    request.end();
  });
}

export async function proxyWebSocketUpgrade(options: {
  readonly request: NodeHttp.IncomingMessage;
  readonly socket: NodeNet.Socket;
  readonly head: Buffer;
  readonly fallback: FallbackRunning;
}): Promise<void> {
  const { request, socket, head, fallback } = options;
  const ticket = await issueUpstreamTicket(fallback);
  const original = new URL(request.url ?? "/ws", "http://127.0.0.1");
  original.searchParams.set("wsTicket", ticket);
  original.searchParams.delete("dpop");
  const upstream = NodeNet.connect({
    host: "127.0.0.1",
    port: fallback.port,
  });
  upstream.once("connect", () => {
    const lines = [`GET${" "}${original.pathname}${original.search} HTTP/1.1`];
    lines.push(`Host: 127.0.0.1:${String(fallback.port)}`);
    for (const [name, value] of Object.entries(request.headers)) {
      if (name.toLowerCase() === "host") continue;
      if (
        HOP_BY_HOP.has(name.toLowerCase()) &&
        name.toLowerCase() !== "upgrade" &&
        name.toLowerCase() !== "connection"
      ) {
        continue;
      }
      if (Array.isArray(value)) {
        for (const item of value) lines.push(`${name}: ${item}`);
      } else if (value !== undefined) {
        lines.push(`${name}: ${value}`);
      }
    }
    lines.push("", "");
    upstream.write(lines.join("\r\n"));
    if (head.length > 0) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  upstream.once("error", () => {
    socket.destroy();
  });
}
