// File/state-backed bridge services: settings, connection catalog, host
// identity, update state. These mirror the Electron implementations'
// semantics (JSON documents in the app state dir) with no OS integration
// behind them, so they port exactly.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerBridgeMethods } from "./rpcDispatcher.ts";

const stateDir =
  process.env.T3_DESKTOP_STATE_DIR ??
  path.join(
    process.env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local", "state"),
    "t3code-desktop",
  );
fs.mkdirSync(stateDir, { recursive: true });

const readJsonFile = (file: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir, file), "utf8"));
  } catch {
    return null;
  }
};

const writeJsonFile = (file: string, value: unknown) => {
  const target = path.join(stateDir, file);
  fs.writeFileSync(target, JSON.stringify(value, null, 2));
};

const hostEnvironmentId = (): string => {
  const existing = readJsonFile("host-environment-id");
  if (typeof existing === "string" && existing.length > 0) return existing;
  const id = crypto.randomUUID();
  writeJsonFile("host-environment-id", id);
  return id;
};

registerBridgeMethods({
  getClientSettings: () => readJsonFile("client-settings.json"),
  setClientSettings: (params) => {
    writeJsonFile("client-settings.json", params);
  },
  getConnectionCatalog: () => readJsonFile("connection-catalog.json"),
  setConnectionCatalog: (params) => {
    writeJsonFile("connection-catalog.json", params);
  },
  getHostEnvironmentId: () => hostEnvironmentId(),
  // the updater is not ported; reporting a stable idle state is the honest
  // answer until it is — the alternative is the renderer retrying forever.
  getWslState: () => ({
    enabled: false,
    distro: null,
    available: false,
    wslOnly: false,
    distros: [],
    preflightError: null,
  }),
});
