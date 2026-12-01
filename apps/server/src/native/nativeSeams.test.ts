import { expect, it } from "vite-plus/test";

import { isNativeSeamDispatch, isNativeSeamMethod, nativeSeamError } from "./nativeSeams.ts";

it("keeps named islands off Node fallback and everything else native", () => {
  expect(isNativeSeamMethod("peerLinks.list")).toBe(true);
  expect(isNativeSeamMethod("mcpApps.callTool")).toBe(true);
  expect(isNativeSeamMethod("server.updateServer")).toBe(true);
  expect(isNativeSeamMethod("orchestration.dispatchCommand")).toBe(false);
  expect(isNativeSeamMethod("server.getSettings")).toBe(false);
  expect(isNativeSeamDispatch("delegated_task.remote.request")).toBe(true);
  expect(isNativeSeamDispatch("thread.merge_back")).toBe(false);
  expect(nativeSeamError("speech.start")).toContain("stays off the Node fallback");
});
