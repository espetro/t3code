// Local-environment bearer bootstrap. The shell owns the first-party server's
// pairing credential, so it can perform the same token exchange the Electron
// desktop performs through its backend pool and cache the resulting bearer.

import { registerBridgeMethods } from "./rpcDispatcher.ts";

let serverOrigin: string | null = null;
let bootstrapToken: string | null = null;
let bearerToken: string | null = null;
let pendingToken: Promise<string> | null = null;

export const setLocalEnvironmentServer = (pairUrl: string, desktopToken?: string) => {
  try {
    const url = new URL(pairUrl);
    serverOrigin = url.origin;
    bootstrapToken =
      desktopToken ??
      new URLSearchParams(url.hash.startsWith("#") ? url.hash.slice(1) : url.hash).get("token");
    bearerToken = null;
    pendingToken = null;
  } catch {
    serverOrigin = null;
    bootstrapToken = null;
  }
};

export const getLocalEnvironmentBootstraps = () => {
  if (serverOrigin === null || bootstrapToken === null || bootstrapToken.length === 0) return [];
  return [
    {
      id: "primary",
      label: "This computer",
      runningDistro: null,
      httpBaseUrl: serverOrigin,
      wsBaseUrl: serverOrigin.replace(/^http/, "ws"),
      bootstrapToken,
    },
  ];
};

const exchangeToken = async (): Promise<string> => {
  if (serverOrigin === null || bootstrapToken === null || bootstrapToken.length === 0) {
    throw new Error("The local environment bootstrap credential is unavailable.");
  }
  const response = await fetch(`${serverOrigin}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: bootstrapToken,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    }),
  });
  if (!response.ok) {
    throw new Error(`Local environment token exchange failed with HTTP ${response.status}.`);
  }
  const body = (await response.json()) as { access_token?: unknown };
  if (typeof body.access_token !== "string" || body.access_token.length === 0) {
    throw new Error("Local environment token exchange returned no access token.");
  }
  bearerToken = body.access_token;
  return bearerToken;
};

registerBridgeMethods({
  getLocalEnvironmentBearerToken: () => {
    if (bearerToken !== null) return bearerToken;
    pendingToken ??= exchangeToken().finally(() => {
      pendingToken = null;
    });
    return pendingToken;
  },
});
