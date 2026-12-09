# 03 — Event loop stalls up to 12 s: diagnose, then fix

**Repo:** pingdotgg/t3code
**Priority:** medium-high — 12 s of full unresponsiveness is severe
**Estimated size:** investigation first, then targeted fix

## Problem

Event-loop stall monitor recorded 21 stalls in 7 days on a production install. Worst: 12,271 ms delay, utilization 1.0, ~10,770 major page faults. Stalls cluster during concurrent turns when multiple provider processes spawn. During a stall the server processes no requests or websocket traffic.

Suspects (unconfirmed): synchronous git via `executeGit` (`git status`/`git fetch` on large repos), large JSON serialization (event-sourced orchestration payloads), GC pressure, or provider-spawn bursts.

## Where to look

- Stall monitor source: search for the stall telemetry ("majorPageFaults", "delay", utilization) under `apps/server/src/` to find what is measured and where diagnostics could hook in.
- `apps/server/src/vcs/` — `GitVcsDriverCore.ts`, `executeGit` call sites; check which git invocations run synchronously on the main loop vs in fibers/workers.
- Orchestration event pipeline: `Orchestrator` → `EventSink` → `EffectWorker` (`docs/internals/01_architecture.md`, `02_effect-services.md`); look for large synchronous `JSON.parse/stringify` or Schema decode on hot paths.
- Provider spawn path: `apps/server/src/orchestration-v2/` and `apps/server/src/provider/` — what runs synchronously at turn start.

## Suggested approach

Phase 1 — reproduce/diagnose:

1. Find whether stall events carry any heap/CPU snapshot today; if not, add opt-in capture (e.g. write a heap profile or `--cpu-prof`-style diagnostic on stall threshold) behind a config flag or log-env var. A diagnostic-only PR is a valid deliverable.
2. Audit `executeGit` and VCS paths for synchronous child_process exec on the event loop; list candidates with file:line.

Phase 2 — fix (only after phase 1 names a culprit):

- Chunk long synchronous work into Effect fibers, move git to worker threads if the codebase already has that pattern, or yield between batches.
- Do not speculate-fix; if phase 1 is inconclusive, deliver the instrumentation PR plus a written findings comment on the issue.

## Constraints

- Read `docs/internals/02_effect-services.md` before touching server services.
- Keep the change minimal; this is upstream-facing so favor the smallest correct fix.
- Heavy local verification (`vp run typecheck`, tests) per AGENTS.md; do not run repo-wide checks unless needed.

## Deliverable

Either (a) instrumentation PR + findings writeup, or (b) root-caused fix PR. Title e.g. `fix(server): event loop stalls during concurrent provider spawns` or `feat(server): capture diagnostics on event-loop stall`. Body includes the 21-stall/12.2 s evidence and model/harness line.
