import * as NodeFs from "node:fs";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as SidecarPtyAdapter from "./SidecarPtyAdapter.ts";

// Integration test against a real ptylib sidecar binary; skipped unless
// T3_PTY_SIDECAR points at one.
const sidecarPath = process.env["T3_PTY_SIDECAR"];
const hasSidecar = sidecarPath !== undefined && NodeFs.existsSync(sidecarPath);

const spawnInput = (args: Array<string>): PtyAdapter.PtySpawnInput => ({
  shell: "/bin/bash",
  args,
  cwd: "/tmp",
  cols: 80,
  rows: 24,
  env: { PATH: "/usr/bin:/bin", TERM: "xterm", HOME: "/tmp" } as NodeJS.ProcessEnv,
});

if (hasSidecar) {
  it("round-trips terminal IO through the sidecar", async () => {
    const process = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* PtyAdapter.PtyAdapter;
        return yield* adapter.spawn(spawnInput([]));
      }).pipe(Effect.provide(SidecarPtyAdapter.layer)),
    );
    assert.isTrue(process.pid > 0);

    let output = "";
    process.onData((data) => {
      output += data;
    });
    process.write("echo sidecar-$((20+22))\n");

    const deadline = Date.now() + 5000;
    while (!output.includes("sidecar-42")) {
      if (Date.now() > deadline) throw new Error("timed out waiting for echo");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.include(output, "sidecar-42");
    process.kill();
  });

  it("reports the exit code of a finished shell", async () => {
    const process = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* PtyAdapter.PtyAdapter;
        return yield* adapter.spawn(spawnInput(["-c", "exit 42"]));
      }).pipe(Effect.provide(SidecarPtyAdapter.layer)),
    );
    const event = await new Promise<PtyAdapter.PtyExitEvent>((resolve) => {
      process.onExit(resolve);
    });
    assert.strictEqual(event.exitCode, 42);
  });
} else {
  it("skips without a sidecar binary", () => {
    assert.isTrue(true);
  });
}
