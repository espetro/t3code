// @effect-diagnostics nodeBuiltinImport:off -- Auth store tests write a temp sqlite file.
import * as NodeFS from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import {
  approveConnectDevice,
  createPairingLink,
  listConnectDevices,
  requestConnectDevice,
  revokeConnectDevice,
} from "./authStore.ts";

it("approves and revokes a connect-device key from a pairing link", () => {
  const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "t3-native-connect-"));
  try {
    const link = createPairingLink(baseDir, { label: "phone" });
    expect(
      requestConnectDevice(baseDir, link.id, "thumb-abc", { label: "Pixel", deviceType: "mobile" }),
    ).toBe(true);
    expect(approveConnectDevice(baseDir, link.id)).toBe(true);
    const devices = listConnectDevices(baseDir);
    expect(devices).toHaveLength(1);
    expect(devices[0]?.proofKeyThumbprint).toBe("thumb-abc");
    expect(revokeConnectDevice(baseDir, "thumb-abc")).toBe(true);
    expect(listConnectDevices(baseDir)).toHaveLength(0);
  } finally {
    NodeFS.rmSync(baseDir, { recursive: true, force: true });
  }
});
