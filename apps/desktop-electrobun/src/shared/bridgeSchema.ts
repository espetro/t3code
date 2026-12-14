// Shared RPC schema for the desktopBridge channel. Both ends import this
// type so the contract is defined once: the webview invokes the single
// generic `desktopBridge` request (method name + params), the bun process
// pushes events back over the `desktopBridgeEvent` message.
import type { RPCSchema } from "electrobun/main";

export type BridgeRPC = {
  bun: RPCSchema<{
    requests: {
      desktopBridge: {
        params: { method: string; params: unknown };
        response: unknown;
      };
    };
    messages: {};
  }>;
  webview: RPCSchema<{
    requests: {};
    messages: {
      desktopBridgeEvent: { event: string; payload: unknown };
    };
  }>;
};
