#!/usr/bin/env node
// Milestone bench for the lean native entry vs the same source under Node.
// Measures package size, CLI/startup, listen time, and HTTP throughput.
// @effect-diagnostics nodeBuiltinImport:off -- Host bench binds node builtins directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { compareLeanMilestone, type LeanMilestoneSample } from "./report.ts";

const repoRoot = NodePath.resolve(NodeURL.fileURLToPath(new URL("../../..", import.meta.url)));
const defaultNative = NodePath.join(repoRoot, "apps/server/dist/t3");
const defaultNodeEntry = NodePath.join(repoRoot, "apps/server/src/binScriptc.ts");

const argValue = (name: string): string | undefined => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("no port"));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });

const runCli = (
  command: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
): Promise<{ readonly code: number; readonly stdout: string; readonly ms: number }> =>
  new Promise((resolve, reject) => {
    const started = performance.now();
    const child = NodeChildProcess.spawn(command, [...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      resolve({
        code: code ?? 1,
        stdout,
        ms: performance.now() - started,
      });
      if ((code ?? 1) !== 0 && stderr.length > 0) {
        process.stderr.write(stderr.slice(0, 2_000));
      }
    });
  });

const getJson = (url: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const request = NodeHttp.get(url, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode ?? 0));
    });
    request.on("error", reject);
  });

const waitForListen = async (url: string, timeoutMs: number): Promise<number> => {
  const started = performance.now();
  for (;;) {
    try {
      const status = await getJson(url);
      if (status === 200) return performance.now() - started;
    } catch {
      // Not listening yet.
    }
    if (performance.now() - started > timeoutMs) throw new Error(`listen timeout: ${url}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

const rssKb = (pid: number): number => {
  try {
    const status = NodeFS.readFileSync(`/proc/${String(pid)}/status`, "utf8");
    const match = status.match(/^VmRSS:\s+(\d+)\s+kB$/m);
    return match?.[1] === undefined ? 0 : Number(match[1]);
  } catch {
    return 0;
  }
};

const measureThroughput = async (url: string, seconds: number, concurrency: number): Promise<number> => {
  let ok = 0;
  const stopAt = performance.now() + seconds * 1_000;
  const workers = Array.from({ length: concurrency }, async () => {
    while (performance.now() < stopAt) {
      try {
        if ((await getJson(url)) === 200) ok += 1;
      } catch {
        // Dropped connections count against throughput.
      }
    }
  });
  await Promise.all(workers);
  return ok / seconds;
};

const nodeLeanCommand = (): { readonly command: string; readonly prefix: ReadonlyArray<string> } => ({
  command: process.execPath,
  prefix: ["--experimental-strip-types", defaultNodeEntry],
});

const measureEntry = async (input: {
  readonly kind: LeanMilestoneSample["kind"];
  readonly command: string;
  readonly prefix: ReadonlyArray<string>;
  readonly artifactBytes: number;
  readonly archiveBytes?: number;
}): Promise<LeanMilestoneSample> => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "t3-native-lean-bench-"));
  const env = {
    ...process.env,
    T3CODE_HOME: home,
    HOME: home,
  };
  try {
    const version = await runCli(input.command, [...input.prefix, "--version"], env);
    const doctor = await runCli(input.command, [...input.prefix, "doctor", "--base-dir", home], env);
    const port = await freePort();
    const child = NodeChildProcess.spawn(
      input.command,
      [...input.prefix, "serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", home],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    const pid = child.pid;
    if (pid === undefined) throw new Error("server did not spawn");
    const url = `http://127.0.0.1:${String(port)}/.well-known/t3/environment`;
    try {
      const listenMs = await waitForListen(url, 15_000);
      const throughputRps = await measureThroughput(url, 3, 8);
      const rss = rssKb(pid);
      return {
        kind: input.kind,
        entry: [input.command, ...input.prefix].join(" "),
        platform: `${process.platform}-${process.arch}`,
        ...(process.env.GITHUB_SHA === undefined ? {} : { commit: process.env.GITHUB_SHA }),
        versionMs: version.ms,
        doctorMs: doctor.ms,
        listenMs,
        throughputRps,
        rssKb: rss,
        artifactBytes: input.artifactBytes,
        ...(input.archiveBytes === undefined ? {} : { archiveBytes: input.archiveBytes }),
      };
    } finally {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already gone.
          }
          resolve(undefined);
        }, 2_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve(undefined);
        });
      });
    }
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
};

const fileBytes = (path: string): number | undefined => {
  try {
    return NodeFS.statSync(path).size;
  } catch {
    return undefined;
  }
};

const main = async () => {
  const nativePath = argValue("--native-bin") ?? defaultNative;
  const archivePath = argValue("--archive");
  const outDir = argValue("--out") ?? NodePath.join(repoRoot, "apps/server/dist");
  const node = nodeLeanCommand();
  const nodeArtifact = fileBytes(process.execPath) ?? 0;
  const nodeSample = await measureEntry({
    kind: "node-lean",
    command: node.command,
    prefix: node.prefix,
    artifactBytes: nodeArtifact,
  });
  NodeFS.mkdirSync(outDir, { recursive: true });
  const nodeOut = NodePath.join(outDir, "native-lean-node.json");
  NodeFS.writeFileSync(nodeOut, `${JSON.stringify(nodeSample, null, 2)}\n`);
  process.stdout.write(`${nodeOut}\n${JSON.stringify(nodeSample, null, 2)}\n`);

  const nativeBytes = fileBytes(nativePath);
  if (nativeBytes === undefined) {
    const compareOut = NodePath.join(outDir, "native-lean-compare.md");
    NodeFS.writeFileSync(
      compareOut,
      [
        "| metric | node-lean | scriptc-lean | change | |",
        "| :-- | --: | --: | --: | :-- |",
        `| versionMs | ${nodeSample.versionMs.toFixed(1)} | – | n/a | |`,
        `| doctorMs | ${nodeSample.doctorMs.toFixed(1)} | – | n/a | |`,
        `| listenMs | ${nodeSample.listenMs.toFixed(1)} | – | n/a | |`,
        `| throughputRps | ${nodeSample.throughputRps.toFixed(1)} | – | n/a | |`,
        `| rssKb | ${nodeSample.rssKb.toFixed(1)} | – | n/a | |`,
        `| artifactBytes | ${nodeSample.artifactBytes.toFixed(1)} | – | n/a | |`,
        "",
        "scriptc binary missing; recorded Node lean baseline only.",
        "",
      ].join("\n"),
    );
    process.stdout.write(`${compareOut}\nscriptc binary missing; recorded Node lean baseline only.\n`);
    return;
  }
  const nativeSample = await measureEntry({
    kind: "scriptc-lean",
    command: nativePath,
    prefix: [],
    artifactBytes: nativeBytes,
    archiveBytes: archivePath === undefined ? undefined : fileBytes(archivePath),
  });
  const nativeOut = NodePath.join(outDir, "native-lean-scriptc.json");
  NodeFS.writeFileSync(nativeOut, `${JSON.stringify(nativeSample, null, 2)}\n`);
  const compared = compareLeanMilestone(nodeSample, nativeSample);
  const compareOut = NodePath.join(outDir, "native-lean-compare.md");
  NodeFS.writeFileSync(
    compareOut,
    `${compared.table}\n\nregressed: ${compared.regressed.join(", ") || "none"}\nimproved: ${compared.improved.join(", ") || "none"}\n`,
  );
  process.stdout.write(`${nativeOut}\n${compared.table}\n`);
  if (compared.regressed.length > 0) {
    process.stderr.write(`native-lean gate failed: ${compared.regressed.join(", ")}\n`);
    process.exitCode = 1;
  }
};

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exitCode = 1;
});
