// @effect-diagnostics nodeBuiltinImport:off -- Probe tests spawn git and a piped child.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { gitDiff, gitExec, parseNumstat, parsePorcelain, readVcsSnapshot } from "./nativeGit.ts";

const tmpRoot = (): string =>
  NodeFS.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "t3-native-git-"));

it("streams ndjson both ways over piped stdin/stdout", async () => {
  const child = NodeChildProcess.spawn(
    process.execPath,
    ["-e", "process.stdin.pipe(process.stdout)"],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  const lines = ['{"type":"ping","n":1}', '{"type":"pong","n":2}'];
  const received: Array<string> = [];
  await new Promise<void>((resolve, reject) => {
    let buffer = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        received.push(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (received.length >= lines.length) {
          child.kill("SIGTERM");
          resolve();
          return;
        }
      }
    });
    child.once("error", reject);
    child.stdin?.write(`${lines.join("\n")}\n`);
    child.stdin?.end();
    setTimeout(() => reject(new Error("stdio pipe probe timed out")), 5_000);
  });
  expect(received).toEqual(lines);
});

it("parses porcelain and numstat records", () => {
  expect(parsePorcelain(" M src/a.ts\n?? new.md\n")).toEqual(["src/a.ts", "new.md"]);
  expect(parseNumstat("12\t3\tsrc/a.ts\n-\t-\tbin.dat\n")).toEqual({
    files: [
      { path: "src/a.ts", insertions: 12, deletions: 3 },
      { path: "bin.dat", insertions: 0, deletions: 0 },
    ],
    insertions: 12,
    deletions: 3,
  });
});

it("reads git status from a real worktree", () => {
  const root = tmpRoot();
  try {
    expect(gitExec(root, ["init", "-q"]).code).toBe(0);
    gitExec(root, ["config", "user.email", "native@example.test"]);
    gitExec(root, ["config", "user.name", "Native Probe"]);
    NodeFS.writeFileSync(NodePath.join(root, "README.md"), "hello\n");
    gitExec(root, ["add", "README.md"]);
    expect(gitExec(root, ["commit", "-q", "-m", "init"]).code).toBe(0);
    NodeFS.writeFileSync(NodePath.join(root, "README.md"), "hello world\n");
    NodeFS.writeFileSync(NodePath.join(root, "extra.txt"), "new\n");
    const snapshot = readVcsSnapshot(root);
    expect(snapshot.local.isRepo).toBe(true);
    expect(snapshot.local.hasWorkingTreeChanges).toBe(true);
    expect(snapshot.local.workingTree.files.some((file) => file.path === "README.md")).toBe(true);
    expect(snapshot.local.workingTree.files.some((file) => file.path === "extra.txt")).toBe(true);
    const diff = gitDiff(root);
    expect(diff).toContain("README.md");
    expect(diff).toContain("hello world");
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
