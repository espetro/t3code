import { expect, it } from "vite-plus/test";

import {
  compareLeanMilestone,
  LISTEN_MAX_RATIO,
  SIZE_MAX_RATIO,
  STARTUP_MAX_RATIO,
  THROUGHPUT_MIN_RATIO,
  type LeanMilestoneSample,
} from "./report.ts";

const sample = (kind: LeanMilestoneSample["kind"], override: Partial<LeanMilestoneSample> = {}): LeanMilestoneSample => ({
  kind,
  entry: kind,
  platform: "linux-x64",
  versionMs: 40,
  doctorMs: 80,
  listenMs: 120,
  throughputRps: 800,
  rssKb: 40_000,
  artifactBytes: 20_000_000,
  ...override,
});

it("fails when native startup or size blows past the Node lean gates", () => {
  const result = compareLeanMilestone(
    sample("node-lean"),
    sample("scriptc-lean", {
      versionMs: 40 * STARTUP_MAX_RATIO + 10,
      listenMs: 120 * LISTEN_MAX_RATIO + 10,
      throughputRps: 800 * THROUGHPUT_MIN_RATIO - 50,
      artifactBytes: 20_000_000 * SIZE_MAX_RATIO + 1,
    }),
  );
  expect(result.regressed).toEqual(
    expect.arrayContaining(["versionMs", "listenMs", "throughputRps", "artifactBytes"]),
  );
});

it("passes when native matches or beats the Node lean baseline", () => {
  const result = compareLeanMilestone(
    sample("node-lean"),
    sample("scriptc-lean", {
      versionMs: 30,
      doctorMs: 70,
      listenMs: 90,
      throughputRps: 900,
      rssKb: 30_000,
      artifactBytes: 12_000_000,
    }),
  );
  expect(result.regressed).toEqual([]);
  expect(result.improved).toEqual(
    expect.arrayContaining(["versionMs", "listenMs", "throughputRps", "artifactBytes"]),
  );
});
