export const STARTUP_MAX_RATIO = 1.5;
export const LISTEN_MAX_RATIO = 1.5;
export const THROUGHPUT_MIN_RATIO = 0.8;
export const SIZE_MAX_RATIO = 3;

export interface LeanMilestoneSample {
  readonly kind: "node-lean" | "scriptc-lean";
  readonly entry: string;
  readonly platform: string;
  readonly commit?: string;
  readonly versionMs: number;
  readonly doctorMs: number;
  readonly listenMs: number;
  readonly throughputRps: number;
  readonly rssKb: number;
  readonly artifactBytes: number;
  readonly archiveBytes?: number;
}

export interface LeanMilestoneCompare {
  readonly table: string;
  readonly regressed: string[];
  readonly improved: string[];
  readonly compared: number;
  readonly versionRatio: number | null;
  readonly listenRatio: number | null;
  readonly throughputRatio: number | null;
  readonly sizeRatio: number | null;
}

const round = (value: number, digits = 1): string => value.toFixed(digits);

const row = (
  name: string,
  node: number | undefined,
  native: number | undefined,
  lowerIsBetter: boolean,
): { readonly line: string; readonly status: "regressed" | "improved" | "same" | "skip" } => {
  if (node === undefined || native === undefined || node === 0) {
    return {
      line: `| ${name} | ${node === undefined ? "–" : round(node)} | ${native === undefined ? "–" : round(native)} | n/a | |`,
      status: "skip",
    };
  }
  const ratio = native / node;
  const better = lowerIsBetter ? native < node : native > node;
  const worse = lowerIsBetter ? native > node : native < node;
  const change = `${native >= node ? "+" : ""}${round((ratio - 1) * 100, 0)}%`;
  return {
    line: `| ${name} | ${round(node)} | ${round(native)} | ${change} | ${better ? "ahead" : worse ? "behind" : "same"} |`,
    status: better ? "improved" : worse ? "regressed" : "same",
  };
};

export const compareLeanMilestone = (
  node: LeanMilestoneSample,
  native: LeanMilestoneSample,
): LeanMilestoneCompare => {
  const lines = ["| metric | node-lean | scriptc-lean | change | |", "| :-- | --: | --: | --: | :-- |"];
  const regressed: string[] = [];
  const improved: string[] = [];
  let compared = 0;
  const push = (
    name: string,
    nodeValue: number | undefined,
    nativeValue: number | undefined,
    lowerIsBetter: boolean,
    failWhen: (ratio: number) => boolean,
  ) => {
    const result = row(name, nodeValue, nativeValue, lowerIsBetter);
    lines.push(result.line);
    if (result.status === "skip" || nodeValue === undefined || nativeValue === undefined || nodeValue === 0) {
      return;
    }
    compared += 1;
    const ratio = nativeValue / nodeValue;
    if (failWhen(ratio)) regressed.push(name);
    else if (result.status === "improved") improved.push(name);
  };
  push("versionMs", node.versionMs, native.versionMs, true, (ratio) => ratio > STARTUP_MAX_RATIO);
  push("doctorMs", node.doctorMs, native.doctorMs, true, (ratio) => ratio > STARTUP_MAX_RATIO);
  push("listenMs", node.listenMs, native.listenMs, true, (ratio) => ratio > LISTEN_MAX_RATIO);
  push("throughputRps", node.throughputRps, native.throughputRps, false, (ratio) => ratio < THROUGHPUT_MIN_RATIO);
  push("rssKb", node.rssKb, native.rssKb, true, (ratio) => ratio > SIZE_MAX_RATIO);
  push("artifactBytes", node.artifactBytes, native.artifactBytes, true, (ratio) => ratio > SIZE_MAX_RATIO);
  if (node.archiveBytes !== undefined || native.archiveBytes !== undefined) {
    push("archiveBytes", node.archiveBytes, native.archiveBytes, true, (ratio) => ratio > SIZE_MAX_RATIO);
  }
  return {
    table: lines.join("\n"),
    regressed,
    improved,
    compared,
    versionRatio: node.versionMs === 0 ? null : native.versionMs / node.versionMs,
    listenRatio: node.listenMs === 0 ? null : native.listenMs / node.listenMs,
    throughputRatio: node.throughputRps === 0 ? null : native.throughputRps / node.throughputRps,
    sizeRatio: node.artifactBytes === 0 ? null : native.artifactBytes / node.artifactBytes,
  };
};
