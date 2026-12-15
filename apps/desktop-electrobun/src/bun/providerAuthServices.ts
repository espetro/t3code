// Provider sign-in loopback callbacks. The callback listener itself is shared
// with the Electron shell; only browser opening and window reveal are host
// operations here.
import {
  cancelCodexAuthCallback,
  receiveCodexAuthCallback,
} from "@t3tools/shared/codexAuthCallback";
import {
  codexAuthDeliveryUrl,
  readCodexAuthHandoff,
} from "@t3tools/shared/codexAuthHandoff";
import { openExternal } from "./shellServices.ts";
import { revealMainWindow } from "./windowServices.ts";
import { registerBridgeMethods } from "./rpcDispatcher.ts";


export const startProviderAuthHandoff = (value: string | undefined) => {
  if (value === undefined) return false;
  const request = readCodexAuthHandoff(value, false);
  if (!request) return false;
  void receiveCodexAuthCallback(request.authorizationUrl, openExternal, (callbackUrl) =>
    codexAuthDeliveryUrl(request, callbackUrl),
  ).catch(() => undefined);
  return true;
};

registerBridgeMethods({
  receiveProviderAuthCallback: async (params) => {
    if (typeof params !== "string" || params.length === 0) {
      throw new Error("receiveProviderAuthCallback expects an authorization url");
    }
    const callbackUrl = await receiveCodexAuthCallback(params, openExternal);
    revealMainWindow();
    return callbackUrl;
  },
  cancelProviderAuthCallback: (params) => {
    if (typeof params !== "string" || params.length === 0) {
      throw new Error("cancelProviderAuthCallback expects an authorization url");
    }
    cancelCodexAuthCallback(params);
  },
});
