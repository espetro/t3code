#!/usr/bin/env node
// Packages the scriptc native front door with the lazy compatibility-server bundle.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const serverDir = NodePath.resolve(NodeURL.fileURLToPath(new URL("..", import.meta.url)));
const distDir = NodePath.join(serverDir, "dist");
const platform = `${process.platform}-${process.arch}`;
const includeNodeRuntime = process.env.T3_PACKAGE_NODE_RUNTIME === "1";
const includeFallbackBundle = process.env.T3_PACKAGE_FALLBACK !== "0";
const includeClient = process.env.T3_PACKAGE_CLIENT !== "0";
const runtimeFlavor = `${includeNodeRuntime ? "standalone" : "system-node"}${includeClient || includeFallbackBundle ? "" : "-core"}`;
const packageDir = NodePath.join(distDir, `t3-native-${platform}-${runtimeFlavor}`);
const archive = NodePath.join(distDir, `t3-native-${platform}-${runtimeFlavor}.tar.gz`);
const zstdArchive = NodePath.join(distDir, `t3-native-${platform}-${runtimeFlavor}.tar.zst`);

const copyFile = (from: string, to: string) => {
  NodeFS.mkdirSync(NodePath.dirname(to), { recursive: true });
  NodeFS.copyFileSync(from, to);
};

const copyDirectory = (from: string, to: string) => {
  NodeFS.mkdirSync(to, { recursive: true });
  for (const entry of NodeFS.readdirSync(from, { withFileTypes: true })) {
    if (entry.name.endsWith(".map")) continue;
    const source = NodePath.join(from, entry.name);
    const target = NodePath.join(to, entry.name);
    if (entry.isDirectory()) copyDirectory(source, target);
    else if (entry.isFile()) copyFile(source, target);
  }
};

const bytesIn = (directory: string): number => {
  let total = 0;
  for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
    const file = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) total += bytesIn(file);
    else if (entry.isFile()) total += NodeFS.statSync(file).size;
  }
  return total;
};

const main = () => {
  const required = ["t3", ...(includeClient ? ["client/index.html"] : [])];
  if (includeFallbackBundle || includeNodeRuntime) required.push("bin.mjs");
  for (const name of required) {
    if (!NodeFS.existsSync(NodePath.join(distDir, name))) {
      throw new Error(`Missing ${name}; run node scripts/build-scriptc.ts first.`);
    }
  }
  NodeFS.rmSync(packageDir, { recursive: true, force: true });
  NodeFS.rmSync(archive, { force: true });
  NodeFS.rmSync(zstdArchive, { force: true });
  NodeFS.mkdirSync(packageDir, { recursive: true });

  copyFile(NodePath.join(distDir, "t3"), NodePath.join(packageDir, "t3-native"));
  for (const entry of NodeFS.readdirSync(distDir)) {
    if (entry.endsWith(".map") || entry.endsWith(".ll")) continue;
    if (!entry.endsWith(".mjs") && !entry.endsWith(".cjs") && !entry.endsWith(".ts")) continue;
    copyFile(NodePath.join(distDir, entry), NodePath.join(packageDir, entry));
  }
  if (includeClient) {
    copyDirectory(NodePath.join(distDir, "client"), NodePath.join(packageDir, "client"));
  }

  if (includeNodeRuntime) {
    copyFile(process.execPath, NodePath.join(packageDir, "node"));
    NodeFS.chmodSync(NodePath.join(packageDir, "node"), 0o755);
  }

  const launcher = `#!/bin/sh\nset -eu\nDIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n${
    includeNodeRuntime ? 'export T3_NATIVE_FALLBACK_NODE="$DIR/node"\n' : ""
  }export T3CODE_HOME="\${T3CODE_HOME:-\$HOME/.t3}"\nexec "$DIR/t3-native" "$@"\n`;
  NodeFS.writeFileSync(
    NodePath.join(packageDir, "README.md"),
    [
      "# T3 Code native (scriptc)",
      "",
      "Front door is the native `t3` binary. The web UI is downloaded on first serve",
      "(or use a `client/` folder beside this binary).",
      "",
      "`./t3 serve` uses `~/.t3`, the same home as official `t3`, so existing config,",
      "sessions, and threads load without a migrate. Stop the official `t3` service first",
      "so two servers do not share the database.",
      "",
      "Unused islands fall back to the newest official `t3` already installed under",
      "`~/.t3/runtime/versions/` (for example 0.1.10). Do not install a newer `t3` just",
      "to satisfy fallback: that migrates sqlite and cannot be undone.",
      "",
      "On macOS, clear Gatekeeper quarantine after download:",
      "`xattr -cr .` then `codesign --sign - --force ./t3-native` if needed.",
      "",
      "```sh",
      "chmod +x t3 t3-native",
      "./t3 serve",
      "```",
      "",
    ].join("\n"),
  );
  NodeFS.writeFileSync(NodePath.join(packageDir, "t3"), launcher, { mode: 0o755 });
  NodeFS.chmodSync(NodePath.join(packageDir, "t3"), 0o755);
  NodeFS.chmodSync(NodePath.join(packageDir, "t3-native"), 0o755);

  NodeChildProcess.execFileSync(
    "tar",
    ["-C", distDir, "-czf", archive, NodePath.basename(packageDir)],
    { stdio: "inherit" },
  );
  let zstdArchiveBytes: number | undefined;
  const zstdAvailable =
    process.env.T3_PACKAGE_ZSTD !== "0" &&
    NodeChildProcess.spawnSync("zstd", ["--version"], { stdio: "ignore" }).status === 0;
  if (zstdAvailable) {
    const uncompressedTar = NodePath.join(distDir, `${NodePath.basename(packageDir)}.tar`);
    NodeFS.rmSync(uncompressedTar, { force: true });
    NodeChildProcess.execFileSync(
      "tar",
      ["-C", distDir, "-cf", uncompressedTar, NodePath.basename(packageDir)],
      { stdio: "inherit" },
    );
    NodeChildProcess.execFileSync("zstd", ["-19", "-q", "-f", uncompressedTar], {
      stdio: "inherit",
    });
    NodeFS.rmSync(uncompressedTar, { force: true });
    NodeFS.renameSync(`${uncompressedTar}.zst`, zstdArchive);
    zstdArchiveBytes = NodeFS.statSync(zstdArchive).size;
  }
  const unpackedBytes = bytesIn(packageDir);
  const archiveBytes = NodeFS.statSync(archive).size;
  process.stdout.write(
    `${JSON.stringify({ packageDir, archive, unpackedBytes, archiveBytes, zstdArchive, zstdArchiveBytes, includeNodeRuntime, includeFallbackBundle }, null, 2)}\n`,
  );
};

main();
