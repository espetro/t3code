import { expect, it } from "vite-plus/test";

import {
  allowFallbackHttp,
  allowFallbackWebSocket,
  hasNodeOrchestrationProjection,
} from "./nativeFrontDoor.ts";

it("refuses unauthenticated HTTP and WebSocket fallback", () => {
  expect(allowFallbackHttp(false)).toBe(false);
  expect(allowFallbackHttp(true)).toBe(true);
  expect(
    allowFallbackWebSocket({
      authorized: false,
      isFallbackTicket: false,
      fallbackActive: true,
      hasNativeTicket: false,
    }),
  ).toBe(false);
  expect(
    allowFallbackWebSocket({
      authorized: true,
      isFallbackTicket: false,
      fallbackActive: true,
      hasNativeTicket: false,
    }),
  ).toBe(true);
  expect(
    allowFallbackWebSocket({
      authorized: true,
      isFallbackTicket: true,
      fallbackActive: false,
      hasNativeTicket: true,
    }),
  ).toBe(true);
});

it("treats existing Node projections as history even when native-shell.json exists", () => {
  expect(hasNodeOrchestrationProjection(35, 478)).toBe(true);
  expect(hasNodeOrchestrationProjection(0, 1)).toBe(true);
  expect(hasNodeOrchestrationProjection(3, 0)).toBe(true);
  expect(hasNodeOrchestrationProjection(0, 12)).toBe(true);
  expect(hasNodeOrchestrationProjection(0, 0)).toBe(false);
});
