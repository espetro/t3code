// `t3` CLI installation. The electrobun launcher is much simpler than the
// Electron shim because the scriptc island binary already embeds its runtime.
import { existsSync } from "node:fs";
import { access, mkdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { registerBridgeMethods } from "./rpcDispatcher.ts";

const MARKER = "Written by T3 Code: runs the desktop app's bundled t3 CLI.";
const shellWord = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
const home = homedir();
const appRoot = resolve(dirname(process.execPath), "..");
const bundledBin = resolve(dirname(process.execPath), "../Resources/app/bin");
const launcher = join(appRoot, "bin", "t3");
const candidates = [join(home, ".local", "bin"), join(home, "bin")];

const executable = async (path: string) => {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};
const ours = async (path: string) => {
  try {
    const target = await readlink(path);
    if (target !== launcher) return false;
    const content = await readFile(path, "utf8").catch(() => "");
    return content.includes(MARKER) || target === launcher;
  } catch {
    return false;
  }
};
const firstOnPath = async () => {
  for (const directory of (process.env.PATH ?? "").split(":")) {
    const candidate = join(directory, "t3");
    if (await executable(candidate)) return candidate;
  }
  return null;
};
const ensureLauncher = async () => {
  const binary = join(bundledBin, "t3-island");
  if (!existsSync(binary)) throw new Error("The bundled t3 command is missing.");
  const libnode = `${binary}.libnode`;
  const sidecar = join(bundledBin, "ptylib-sidecar");
  const content = [
    "#!/bin/sh",
    `# ${MARKER}`,
    `export SCRIPTC_LIBNODE=${shellWord(libnode)}`,
    `export T3_PTY_ADAPTER=${shellWord(sidecar)}`,
    'export SCRIPTC_NODE_MAX_SEMI_SPACE_SIZE="${SCRIPTC_NODE_MAX_SEMI_SPACE_SIZE:-4}"',
    'export MALLOC_ARENA_MAX="${MALLOC_ARENA_MAX:-2}"',
    `exec ${shellWord(binary)} "$@"`,
    "",
  ].join("\n");
  await mkdir(dirname(launcher), { recursive: true });
  if ((await readFile(launcher, "utf8").catch(() => null)) !== content) {
    await writeFile(launcher, content, { mode: 0o755 });
  }
};
const state = async () => {
  const supported = process.platform === "linux" && existsSync(join(bundledBin, "t3-island"));
  const launcherPath = supported && existsSync(launcher) ? launcher : null;
  let installedPath: string | null = null;
  for (const directory of candidates) {
    const link = join(directory, "t3");
    if (await ours(link)) {
      installedPath = link;
      break;
    }
  }
  const first = await firstOnPath();
  const firstIsOurs = first !== null && (await ours(first));
  const shadowedBy = first !== null && !firstIsOurs ? first : undefined;
  const onPath = firstIsOurs;
  const file = basename(process.env.SHELL ?? "").includes("zsh")
    ? join(home, ".zshrc")
    : join(home, ".profile");
  const line = `export PATH="${dirname(installedPath ?? join(home, ".local", "bin", "t3"))}:$PATH"`;
  const added = await readFile(file, "utf8")
    .then((content) => content.split("\n").some((entry) => entry.trim() === line))
    .catch(() => false);
  return {
    supported,
    installedPath,
    onPath,
    ...(shadowedBy === undefined ? {} : { shadowedBy }),
    ...(installedPath !== null && !onPath ? { pathSetup: { file, added } } : {}),
    launcherPath,
  };
};

registerBridgeMethods({
  "cliCommand.getState": async () => await state(),
  "cliCommand.install": async () => {
    await ensureLauncher();
    for (const directory of candidates) {
      const link = join(directory, "t3");
      try {
        await mkdir(directory, { recursive: true });
        if (!existsSync(link)) await symlink(launcher, link);
        else if (await ours(link)) return await state();
        else continue;
        return await state();
      } catch {
        continue;
      }
    }
    throw new Error("Could not install t3 because the user bin directories are not writable.");
  },
  "cliCommand.uninstall": async () => {
    for (const directory of candidates) {
      const link = join(directory, "t3");
      if (await ours(link)) await rm(link, { force: true });
    }
    return await state();
  },
  "cliCommand.addToPath": async () => {
    const current = await state();
    if (current.installedPath === null) throw new Error("Install the t3 command first.");
    const setup = current.pathSetup;
    if (setup && !setup.added) {
      const line = `\n# Added by T3 Code\nexport PATH="${dirname(current.installedPath)}:$PATH"\n`;
      await writeFile(setup.file, line, { flag: "a" });
    }
    return await state();
  },
});
