// Read-only server exposure state for the shell-managed backend. The shell
// currently always binds loopback, so these probes can be exact even while
// mode mutation and Tailscale orchestration remain unported.
import { registerBridgeMethods } from "./rpcDispatcher.ts";

let runtimePort = 0;

export const setServerExposureRuntimePort = (port: number) => {
  runtimePort = port;
};

const loopbackUrl = () => `http://127.0.0.1:${String(runtimePort)}/`;

const state = () => ({
  mode: "local-only",
  endpointUrl: null,
  advertisedHost: null,
  tailscaleServeEnabled: false,
  tailscaleServePort: 443,
});

registerBridgeMethods({
  getServerExposureState: () => state(),
  getAdvertisedEndpoints: () =>
    runtimePort === 0
      ? []
      : [
          {
            id: `desktop-loopback:${String(runtimePort)}`,
            label: "This machine",
            provider: {
              id: "desktop-core",
              label: "Desktop",
              kind: "core",
              isAddon: false,
            },
            httpBaseUrl: loopbackUrl(),
            wsBaseUrl: `ws://127.0.0.1:${String(runtimePort)}/`,
            reachability: "loopback",
            compatibility: {
              hostedHttpsApp: "mixed-content-blocked",
              desktopApp: "compatible",
            },
            source: "desktop-core",
            status: "available",
            description: "Loopback endpoint for this desktop app.",
          },
        ],
});
