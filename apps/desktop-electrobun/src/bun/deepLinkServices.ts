// Linux deep-link registration and single-instance forwarding. Electrobun has
// no protocol API, so the shell owns the xdg desktop entry and a small unix
// socket that forwards arguments from later launches into the running app.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promptLinkAppPath } from "@t3tools/shared/promptLinks";
import { readPairingAppLink } from "@t3tools/shared/remote";
import { providerAuthReturnUrl } from "@t3tools/shared/providerAuthReturnUrl";
import { navigateMainWindow, revealMainWindow } from "./windowServices.ts";
import { receiveWebLink } from "./webLinksServices.ts";
import { startProviderAuthHandoff } from "./providerAuthServices.ts";

const socketPath = join(
  process.env.XDG_RUNTIME_DIR ?? tmpdir(),
  `ai.t3code.app-${process.getuid?.() ?? 0}.sock`,
);
const appRoot = resolve(dirname(process.execPath), "..");
const applicationsDir = join(
  process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"),
  "applications",
);
const desktopPath = join(applicationsDir, "ai.t3code.app-url.desktop");

const isWebPageFile = (value: string) => /\.x?html?$/i.test(value);
const isWebLink = (value: string) => {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
};

const appLinkDestination = (value: string) => {
  const destination = providerAuthReturnUrl(value);
  if (destination === undefined) return undefined;
  try {
    const url = new URL(destination);
    if (!url.pathname.startsWith("/")) return undefined;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return undefined;
  }
};

export const handleLaunchArguments = (args: readonly string[], currentAppUrl?: string) => {
  let handled = false;
  for (const argument of args) {
    if (startProviderAuthHandoff(argument)) {
      handled = true;
      continue;
    }
    const destination = appLinkDestination(argument);
    if (destination !== undefined && currentAppUrl !== undefined) {
      navigateMainWindow(new URL(destination, currentAppUrl).toString());
      handled = true;
      continue;
    }
    if (
      isWebLink(argument) ||
      promptLinkAppPath(argument) !== null ||
      readPairingAppLink(argument) !== null
    ) {
      receiveWebLink(argument);
      handled = true;
      continue;
    }
    if (argument.startsWith("/") && isWebPageFile(argument)) {
      receiveWebLink(pathToFileURL(argument).toString());
      handled = true;
    }
  }
  if (!handled) revealMainWindow();
};

export const forwardSecondInstanceIfNeeded = (args: readonly string[]) =>
  new Promise<boolean>((resolveForward) => {
    if (!existsSync(socketPath)) {
      resolveForward(false);
      return;
    }
    const client = createConnection(socketPath);
    const fail = () => {
      client.destroy();
      resolveForward(false);
    };
    client.setTimeout(800, fail);
    client.once("error", () => {
      // A dead socket is left behind by an unclean shutdown.
      void rm(socketPath, { force: true }).catch(() => undefined);
      resolveForward(false);
    });
    client.once("connect", () => {
      client.end(JSON.stringify(args), () => resolveForward(true));
    });
  });

export const listenForSecondInstances = (currentAppUrl: () => string | undefined) => {
  void rm(socketPath, { force: true }).then(() => {
    const server = createServer((socket) => {
      let data = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        data += chunk;
      });
      socket.on("end", () => {
        try {
          const args = JSON.parse(data);
          if (Array.isArray(args) && args.every((value) => typeof value === "string")) {
            handleLaunchArguments(args, currentAppUrl());
          } else {
            revealMainWindow();
          }
        } catch {
          revealMainWindow();
        }
      });
    });
    server.listen(socketPath, () => {
      void chmod(socketPath, 0o600).catch(() => undefined);
    });
    server.unref();
  });
};

export const registerLinuxUrlHandler = () => {
  // Only installed stable shells own t3code links; a dev build must not hijack
  // them from the user's real install.
  if (process.platform !== "linux" || !process.execPath.includes("/stable/app/bin/")) return;
  const launcher = join(appRoot, "bin", "launcher");
  const escaped = launcher.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
  const content = [
    "[Desktop Entry]",
    "Type=Application",
    "Name=T3 Code Link Opener",
    `Exec="${escaped}" %U`,
    "Terminal=false",
    "NoDisplay=true",
    "StartupNotify=false",
    "MimeType=x-scheme-handler/t3code;",
    "",
  ].join("\n");
  void (async () => {
    await mkdir(applicationsDir, { recursive: true });
    await writeFile(desktopPath, content);
    const registration = spawn(
      "xdg-mime",
      ["default", "ai.t3code.app-url.desktop", "x-scheme-handler/t3code"],
      { stdio: "ignore" },
    );
    registration.on("error", () => undefined);
    registration.unref();
  })().catch(() => undefined);
};
