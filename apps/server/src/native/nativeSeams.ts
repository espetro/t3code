// Named Node-fallback islands. Everything else stays on the lean native
// process so a stray RPC cannot spawn bin.mjs (the main size/RSS cost).
const SEAM_PREFIXES = [
  "peerLinks.",
  "mcpApps.",
  "provider.mcpSignIn",
  "server.commitDesktopUpdate",
  "server.updateServer",
  "server.updateServerWithProgress",
  "speech.",
  "relay.",
  "t3Connect.",
] as const;

const SEAM_DISPATCH_TYPES = new Set(["delegated_task.remote.request", "delegated_task.remote.complete"]);

export const isNativeSeamMethod = (method: string): boolean =>
  SEAM_PREFIXES.some((prefix) => method === prefix || method.startsWith(prefix));

export const isNativeSeamDispatch = (type: string): boolean => SEAM_DISPATCH_TYPES.has(type);

export const nativeSeamError = (name: string): string =>
  `Native lean server does not run ${name}; this island stays off the Node fallback process.`;
