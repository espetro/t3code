import * as NodeHttp from "node:http";

import { expect, it } from "vite-plus/test";

import { copyProxyHeaders } from "./fallback.ts";

it("forwards the supervisor token and orchestration protocol, dropping hop-by-hop headers", () => {
  const captured: Record<string, string | ReadonlyArray<string>> = {};
  const upstream = {
    setHeader(name: string, value: string | ReadonlyArray<string>) {
      captured[name.toLowerCase()] = value;
    },
    getHeader(name: string) {
      return captured[name.toLowerCase()];
    },
  } as unknown as NodeHttp.ClientRequest;
  copyProxyHeaders(
    {
      host: "127.0.0.1:13773",
      connection: "keep-alive",
      authorization: "Bearer client-token",
      cookie: "t3=abc",
    },
    upstream,
    "supervisor-token",
  );
  expect(captured.host).toBeUndefined();
  expect(captured.connection).toBeUndefined();
  expect(captured.authorization).toBe("Bearer supervisor-token");
  expect(captured.cookie).toBe("t3=abc");
  expect(captured["x-t3-orchestration-protocol"]).toBe("2");
});
