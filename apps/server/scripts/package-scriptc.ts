#!/usr/bin/env node
/* oxlint-disable t3code/no-global-process-runtime -- packaging script: the host platform is the input, not injected runtime */
// Packages the scriptc native front door with the lazy compatibility-server bundle.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const serverDir = NodePath.resolve(NodeURL.fileURLToPath(new URL("..", import.meta.url)));
const distDir = NodePath.join(serverDir, "dist");
const platform = `${process.platform}-${process.arch}`;
const includeNodeRuntime = process.env.T3_PACKAGE_NODE_RUNTIME !== "0";
const includeClient = process.env.T3_PACKAGE_CLIENT !== "0";
const runtimeFlavor = `${includeNodeRuntime ? "standalone" : "system-node"}${includeClient ? "" : "-core"}`;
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

// Runtime externals load native binaries and data files from disk, so they ship as a
// hoisted node_modules beside the bundle — the same staging the upstream CLI archive does.
const stageRuntimeExternals = () => {
  const repoRoot = NodePath.resolve(serverDir, "..", "..");
  const yamlModule = "yaml";
  return import(yamlModule).then(({ parse }) => {
    const workspace = parse(
      NodeFS.readFileSync(NodePath.join(repoRoot, "pnpm-workspace.yaml"), "utf8"),
    );
    const catalog = workspace.catalog ?? {};
    const serverPackage = JSON.parse(
      NodeFS.readFileSync(NodePath.join(serverDir, "package.json"), "utf8"),
    );
    const resolvedDeps = Object.fromEntries(
      Object.entries(serverPackage.dependencies).map(([name, spec]) => {
        if (typeof spec !== "string" || !spec.startsWith("catalog:")) return [name, spec];
        const key = spec.slice("catalog:".length).trim() || name;
        const resolved = catalog[key];
        if (typeof resolved !== "string") {
          throw new Error(`Unable to resolve catalog dependency ${name} (${spec})`);
        }
        return [name, resolved];
      }),
    );
    const externalNames = [
      "@cursor/sdk",
      "playwright-core",
      "node-pty",
      "ffi-rs",
      "@yuuang/",
      "@ff-labs/",
      "transcribe-cpp",
      "@transcribe-cpp/",
      "koffi",
      "@koromix/",
      "@breezystack/lamejs",
      "speech-rule-engine",
      "@xmldom/xmldom",
      "commander",
      "wicked-good-xpath",
      "@napi-rs/keyring",
      "@clerk/electron-passkeys",
      "node-gyp-build",
      "node-addon-api",
      "bufferutil",
      "utf-8-validate",
    ];
    const cursorRuntime = [
      "@bufbuild/protobuf",
      "@connectrpc/connect",
      "@connectrpc/connect-node",
      "@connectrpc/connect-web",
      "@statsig/js-client",
      "@statsig/client-core",
      "zod",
      "undici",
      "@fastify/busboy",
    ];
    const dependencies = {};
    for (const [name, spec] of Object.entries(resolvedDeps)) {
      const external =
        externalNames.some((prefix) => name.startsWith(prefix)) ||
        cursorRuntime.some((n) => name === n || name.startsWith(`${n}/`));
      if (external) dependencies[name] = spec;
    }
    const fffVersion = resolvedDeps["@ff-labs/fff-node"];
    if (fffVersion !== undefined) {
      const binName =
        process.platform === "darwin"
          ? `@ff-labs/fff-bin-darwin-${process.arch}`
          : process.platform === "win32"
            ? `@ff-labs/fff-bin-win32-${process.arch}`
            : `@ff-labs/fff-bin-linux-${process.arch}-gnu`;
      dependencies[binName] = fffVersion;
    }
    const patchedDependencies = Object.fromEntries(
      Object.entries(workspace.patchedDependencies ?? {}).filter(([patchKey]) => {
        const sep = patchKey.lastIndexOf("@");
        const packageName = sep > 0 ? patchKey.slice(0, sep) : patchKey;
        return Object.hasOwn(dependencies, packageName);
      }),
    );
    NodeFS.writeFileSync(
      NodePath.join(packageDir, "package.json"),
      JSON.stringify({
        name: "t3-native-runtime",
        private: true,
        version: serverPackage.version ?? "0.0.0",
        dependencies,
      }) + "\n",
    );
    const hostOs =
      process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux";
    const yamlLines = [
      "supportedArchitectures:",
      "  os:",
      `    - "${hostOs}"`,
      "  cpu:",
      `    - "${process.arch}"`,
    ];
    if (process.platform === "linux") {
      yamlLines.push("  libc:", '    - "glibc"');
    }
    yamlLines.push(
      "packageExtensions:",
      "  electron-webauthn:",
      "    peerDependenciesMeta:",
      "      typescript:",
      "        optional: true",
      '  "@electron-webauthn/macos":',
      "    peerDependenciesMeta:",
      "      typescript:",
      "        optional: true",
    );
    if (Object.keys(patchedDependencies).length > 0) {
      yamlLines.push("patchedDependencies:");
      for (const [k, v] of Object.entries(patchedDependencies)) {
        yamlLines.push(`  ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
      }
      NodeFS.cpSync(NodePath.join(repoRoot, "patches"), NodePath.join(packageDir, "patches"), {
        recursive: true,
      });
    }
    const allowBuilds = workspace.allowBuilds ?? {};
    if (Object.keys(allowBuilds).length > 0) {
      yamlLines.push("allowBuilds:");
      for (const [k, v] of Object.entries(allowBuilds)) {
        yamlLines.push(`  ${JSON.stringify(k)}: ${v}`);
      }
    }
    yamlLines.push("catalog:");
    for (const [k, v] of Object.entries(catalog)) {
      yamlLines.push(`  ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
    }
    const overrides = workspace.overrides ?? {};
    if (Object.keys(overrides).length > 0) {
      yamlLines.push("overrides:");
      for (const [k, v] of Object.entries(overrides)) {
        yamlLines.push(`  ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
      }
    }
    yamlLines.push("nodeLinker: hoisted");
    NodeFS.writeFileSync(
      NodePath.join(packageDir, "pnpm-workspace.yaml"),
      yamlLines.join("\n") + "\n",
    );
    const vpBin = NodeFS.existsSync(NodePath.join(repoRoot, "node_modules", ".bin", "vp"))
      ? NodePath.join(repoRoot, "node_modules", ".bin", "vp")
      : "vp";
    NodeChildProcess.execFileSync(vpBin, ["install", "--prod"], {
      cwd: packageDir,
      stdio: "inherit",
    });
  });
};

const main = async () => {
  for (const required of ["t3", "bin.mjs", ...(includeClient ? ["client/index.html"] : [])]) {
    if (!NodeFS.existsSync(NodePath.join(distDir, required))) {
      throw new Error(`Missing ${required}; run node scripts/build-scriptc.ts first.`);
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
  }exec "$DIR/t3-native" "$@"\n`;
  NodeFS.writeFileSync(NodePath.join(packageDir, "t3"), launcher, { mode: 0o755 });
  NodeFS.chmodSync(NodePath.join(packageDir, "t3"), 0o755);
  NodeFS.chmodSync(NodePath.join(packageDir, "t3-native"), 0o755);

  await stageRuntimeExternals();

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
    `${JSON.stringify({ packageDir, archive, unpackedBytes, archiveBytes, zstdArchive, zstdArchiveBytes, includeNodeRuntime }, null, 2)}\n`,
  );
};

await main();
