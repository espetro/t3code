// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- Native fallback supervisor and loopback proxy helpers.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { issueAuthSession } from "./authStore.ts";

interface FallbackRunning {
  readonly port: number;
  readonly accessToken: string;
  readonly ready: Promise<void>;
  readonly child: NodeChildProcess.ChildProcess;
}

let running: FallbackRunning | undefined;
let starting: Promise<FallbackRunning> | undefined;

const text = (chunk: unknown): string => String(chunk);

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

function httpStatus(port: number, path: string): Promise<number> {
  return new Promise((resolve) => {
    const request = NodeHttp.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "GET",
        timeout: 1_000,
      },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    request.once("error", () => resolve(0));
    request.once("timeout", () => {
      request.destroy();
      resolve(0);
    });
    request.end();
  });
}

async function waitForFallback(port: number, child: NodeChildProcess.ChildProcess): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Fallback server exited with code ${String(child.exitCode)}.`);
    }
    const status = await httpStatus(port, "/pair");
    if (status > 0 && status < 500) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Fallback server did not start within 60 seconds.");
}

const fallbackBin = (): string => {
  if (process.env.T3_NATIVE_FALLBACK_BIN !== undefined) return process.env.T3_NATIVE_FALLBACK_BIN;
  return NodePath.join(NodePath.dirname(process.execPath), "bin.mjs");
};

const fallbackNode = (): string => {
  const configured = process.env.T3_NATIVE_FALLBACK_NODE;
  if (configured !== undefined && configured.length > 0) return configured;
  return "node";
};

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
    const accessToken = options.desktopBootstrapToken ?? issueAuthSession(options.baseDir, { ttlMs: 24 * 60 * 60 * 1000 }).token;
    const port = await reservePort();
    const bin = fallbackBin();
    if (!NodeFS.existsSync(bin)) {
      throw new Error(`Fallback server bundle is missing at ${bin}.`);
    }
    const child = NodeChildProcess.spawn(
      fallbackNode(),
      [
        bin,
        "serve",
        "--base-dir",
        options.baseDir,
        "--port",
        String(port),
        "--host",
        "127.0.0.1",
        "--dev-url",
        `http://127.0.0.1:${String(options.publicPort)}`,
        ...(options.projectPath === undefined ? [] : [options.projectPath]),
      ],
      {
        cwd: NodePath.dirname(bin),
        env: {
          ...process.env,
          T3CODE_HOME: options.baseDir,
          T3CODE_DEV_AUTH_TOKEN: accessToken,
          OTEL_SDK_DISABLED: "true",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    child.stdout?.on("data", (chunk: Buffer) => {
      process.stderr.write(`[fallback] ${text(chunk)}`);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write(`[fallback] ${text(chunk)}`);
    });
    const next: FallbackRunning = {
      port,
      accessToken,
      child,
      ready: waitForFallback(port, child),
    };
    running = next;
    process.once("exit", () => {
      child.kill("SIGTERM");
    });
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
  for (const [name, value] of Object.entries(request.headers)) {
    if (name.toLowerCase() === "host") continue;
    if (Array.isArray(value)) {
      upstream.setHeader(name, value);
    } else if (value !== undefined) {
      upstream.setHeader(name, value);
    }
  }
  upstream.setHeader("host", `127.0.0.1:${String(fallback.port)}`);
  // The native front door is the public authentication boundary. Translate any
  // accepted native credential into the fallback supervisor's private credential;
  // browser-session cookies and expiring native access tokens are not shared state.
  upstream.setHeader("authorization", `Bearer ${fallback.accessToken}`);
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
