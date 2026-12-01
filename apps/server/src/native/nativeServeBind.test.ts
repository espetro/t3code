import { expect, it } from "vite-plus/test";

import { canRunServeNatively, resolveNativeServeBind } from "./nativeServeBind.ts";

it("honors T3CODE_PORT and T3CODE_LAN when flags are omitted", () => {
  expect(resolveNativeServeBind({ env: {} })).toEqual({ host: "127.0.0.1", port: 13773 });
  expect(resolveNativeServeBind({ env: { T3CODE_PORT: "3773", T3CODE_LAN: "true" } })).toEqual({
    host: "0.0.0.0",
    port: 3773,
  });
  expect(
    resolveNativeServeBind({
      hostFlag: "127.0.0.1",
      portFlag: "4000",
      env: { T3CODE_PORT: "3773", T3CODE_LAN: "true", T3CODE_HOST: "0.0.0.0" },
    }),
  ).toEqual({ host: "127.0.0.1", port: 4000 });
  expect(resolveNativeServeBind({ env: { T3CODE_HOST: "10.0.0.2", T3CODE_LAN: "false" } })).toEqual({
    host: "10.0.0.2",
    port: 13773,
  });
  expect(resolveNativeServeBind({ lanFlag: true, env: {} })).toEqual({
    host: "0.0.0.0",
    port: 13773,
  });
});

it("keeps official serve flags on the native front door instead of delegating", () => {
  expect(canRunServeNatively([])).toBe(true);
  expect(
    canRunServeNatively([
      "--base-dir",
      "/tmp/t3",
      "--host",
      "127.0.0.1",
      "--port",
      "18774",
      "--mode",
      "web",
      "--dev-url",
      "http://127.0.0.1:18774",
      "--no-browser",
    ]),
  ).toBe(true);
  expect(canRunServeNatively(["--mode=web", "--no-browser"])).toBe(true);
  expect(canRunServeNatively(["--lan"])).toBe(true);
  expect(canRunServeNatively(["--tailscale-serve"])).toBe(false);
});
