// Electrobun's native updater implements the desktop update contract directly:
// the release host carries channel update metadata, the core downloads and
// applies either patch chains or the full bundle, and this service translates
// its state into the renderer-facing desktopBridge shape.
import { Updater } from "electrobun/main";
import { emitBridgeEvent, registerBridgeMethods } from "./rpcDispatcher.ts";

type UpdateStatusEntry = {
  status: string;
  message: string;
  timestamp: number;
  details?: {
    progress?: number;
    bytesDownloaded?: number;
    totalBytes?: number;
    errorMessage?: string;
  };
};

let initialized = false;
let lastEntries: UpdateStatusEntry[] = [];
let lastError: string | null = null;
let lastCheckedAt: string | null = null;

const runtimeArch = () => (process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : "other");

const updateState = async () => {
  const info = Updater.updateInfo();
  let localVersion = "0.1.16";
  try {
    localVersion = await Updater.localInfo.version();
  } catch {
    // Before the first updater operation the native facade may not be initialized.
  }
  const active = lastEntries.at(-1)?.status ?? "idle";
  const error = info.error || lastError;
  let status = "idle";
  if (error) status = "error";
  else if (active === "checking" || active === "check-complete") status = "checking";
  else if (
    active === "downloading" ||
    active === "download-starting" ||
    active === "fetching-patch" ||
    active === "downloading-patch" ||
    active === "downloading-full-bundle" ||
    active === "download-progress"
  ) status = "downloading";
  else if (info.updateReady) status = "downloaded";
  else if (info.updateAvailable) status = "available";
  else if (active === "no-update") status = "up-to-date";

  const lastProgress = [...lastEntries].reverse().find((entry) => entry.details?.progress !== undefined || entry.details?.totalBytes !== undefined)?.details;
  const downloadPercent = status === "downloading"
    ? lastProgress?.progress ??
      (lastProgress?.bytesDownloaded !== undefined && lastProgress.totalBytes
        ? (lastProgress.bytesDownloaded / lastProgress.totalBytes) * 100
        : null)
    : null;

  return {
    enabled: true,
    status,
    channel: "latest",
    currentVersion: localVersion,
    hostArch: runtimeArch(),
    appArch: runtimeArch(),
    runningUnderArm64Translation: false,
    availableVersion: info.updateAvailable || info.updateReady ? info.version || null : null,
    downloadedVersion: info.updateReady ? info.version || null : null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent,
    checkedAt: lastCheckedAt,
    message: error ?? (lastEntries.at(-1)?.message ?? null),
    errorContext: error ? (status === "downloading" ? "download" : status === "downloaded" ? "install" : "check") : null,
    canRetry: error !== null,
  };
};

const publishState = () => {
  void updateState().then((state) => emitBridgeEvent("update-state", state));
};

const ensureUpdater = () => {
  if (initialized) return;
  initialized = true;
  Updater.onStatusChange((entry) => {
    const typed = entry as UpdateStatusEntry;
    lastEntries.push(typed);
    if (lastEntries.length > 200) lastEntries.splice(0, lastEntries.length - 200);
    if (typed.status === "check-complete" || typed.status === "no-update" || typed.status === "update-available") {
      lastCheckedAt = new Date().toISOString();
    }
    if (typed.status === "error") {
      lastError = typed.details?.errorMessage ?? typed.message;
    } else if (typed.status !== "error") {
      lastError = null;
    }
    publishState();
  });
};

registerBridgeMethods({
  getUpdateState: async () => {
    ensureUpdater();
    return updateState();
  },
  setUpdateChannel: async (params) => {
    ensureUpdater();
    const channel = (params as { channel?: unknown } | undefined)?.channel;
    if (channel === "nightly") {
      throw new Error("The electrobun scriptc distribution currently publishes only the latest/stable update channel");
    }
    return updateState();
  },
  checkForUpdate: async () => {
    ensureUpdater();
    try {
      const info = await Updater.checkForUpdate();
      lastCheckedAt = new Date().toISOString();
      lastError = info.error || null;
      return { checked: true, state: await updateState() };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      return { checked: false, state: await updateState() };
    }
  },
  downloadUpdate: async () => {
    ensureUpdater();
    try {
      await Updater.downloadUpdate();
      return { accepted: true, completed: true, state: await updateState() };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      return { accepted: false, completed: false, state: await updateState() };
    }
  },
  installUpdate: async (params) => {
    ensureUpdater();
    const expectedVersion = typeof params === "string" ? params : undefined;
    const info = Updater.updateInfo();
    if (expectedVersion !== undefined && info.version && info.version !== expectedVersion) {
      return { accepted: false, completed: false, state: await updateState() };
    }
    try {
      void Updater.applyUpdate().catch((error) => {
        lastError = error instanceof Error ? error.message : String(error);
        publishState();
      });
      return { accepted: true, completed: false, state: await updateState() };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      return { accepted: false, completed: false, state: await updateState() };
    }
  },
});
