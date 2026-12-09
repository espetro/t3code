# Whole-graph compile spike: scriptc 0.5.2 vs the upstream t3code server

Date: 2026-12-09. Question: with espetro/scriptc#17 (native checker crash) and #18 (512MB wire cap) closed in the 0.5.x line, can we compile the upstream server graph directly instead of maintaining the lean parallel rewrite?

## Verdict: not yet — analysis memory scales past a 31GB box

Three attempts against `apps/server/src/bin.ts` at upstream `6edf38b7fd`:

| attempt | outcome |
| --- | --- |
| native checker, full coverage | `TypeScript API protocol: unexpected end of stream` — the ts7 server process dies early in analysis |
| `SCRIPTC_CHECKER=tsgo`, full coverage | main process past 5.8GB in ~4 minutes, exit 137 (OOM kill) |
| `tsgo`, `--coverage reached` (the documented large-program escape hatch) | survived longer, then `TypeScript API protocol: client is closed` after combined scriptc + tsc-ts memory passed 14GB |

Filed as [espetro/scriptc#49](https://github.com/espetro/scriptc/issues/49) with reproduction steps.

## What this means for the architecture

The lean-rewrite + exact-fallback architecture stands. The endgame decision tree from the bench report is unchanged but now measured rather than speculative: whole-graph compilation is gated on analysis-phase memory scaling, a scriptc-side problem with a filed issue. Until it lands, the native server is the lean implementation and the squash-move onto develop proceeds with the restructured-modules approach where the compile requires it.

## Positive findings in 0.5.2

- `scriptc coverage` exists and is the right instrument for exactly this kind of assessment — blocker categorization without a full compile.
- `--coverage reached` is purpose-built for large programs; it extended survival from ~4 minutes OOM to deep analysis before the type server died. The direction is right, the scaling is not there yet.
- The 0.5.2 CLI adds type-patch tooling, cache warming, and PGO profiles — the toolchain is productionizing fast.

## Side measurement: GraphQL reactions cost (brief 05 evidence)

Measured against the live GitHub API on a busy t3code PR (100+ review threads), using the `rateLimit{cost}` field:

| query shape | points |
| --- | ---: |
| reviewThreads with `reactors(first:10){totalCount nodes{...}}` | **101** |
| same without the reactors connection | **1** |
| reactors trimmed to `first:3`, `first:1`, or even `first:0` (totalCount only) | **101** (the connection itself is the cost, not the page size) |

The reactor-identity expansion is 99% of the query cost, and GitHub charges for the connection shape regardless of page size. Any fix must drop the nested connection entirely; actor lists need lazy per-interaction loading if the UI keeps them.
