// Named 80% islands. The lean native process handles the load-bearing 20%;
// these RPCs (and any other unimplemented method) spawn the compatibility
// server with the system `node` binary — not a bundled libnode.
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
  `Native lean server does not run ${name}; handing the socket to the system-Node fallback.`;
