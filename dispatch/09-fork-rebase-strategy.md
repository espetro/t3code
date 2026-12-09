# 09 — Fork strategy: get cursor/* scriptc branches onto current upstream

**Repo:** espectro/t3code (fork)
**Priority:** medium — blocks everything fork-side
**Estimated size:** analysis + plan; execution is a follow-up dispatch

## Problem

Fork `main` (`origin/main`) is ~3,453 commits behind `upstream/main` (pingdotgg/t3code @ `2d433c0666` as of 2026-12-08). All scriptc/native work lives on `cursor/*` branches (e.g. `cursor/scriptc-native-server-7e1f` ~86 ahead of fork main, `cursor/native-core-workflows-4807` ~107 ahead) based on the stale fork main. Every week upstream moves, the rebase cost grows. The upstream PRs from briefs 01-07 will land on upstream main and will NOT be in the fork until this is resolved.

## Steps

1. Map the branch topology: `git fetch upstream`, then for each `cursor/*` branch record merge-base with `upstream/main`, commits ahead/behind, and which files they touch (`git diff --stat merge-base..branch`).
2. Check for existing fork integration branches or release tags (`fork-release` worktree exists locally — inspect it).
3. Estimate rebase vs merge cost per branch: count conflicting files by diffing the branch's touched paths against `upstream/main` changes since merge-base (`git log --name-only merge-base..upstream/main` intersect branch paths).
4. Decide and document a strategy. Options to evaluate:
   - Rebase each cursor branch onto `upstream/main` (clean history, heavy conflict risk on `apps/server`, `packages/contracts`).
   - Merge `upstream/main` into a fork integration branch, then rebase cursor branches onto that (keeps fork main moving, isolates pain).
   - Cherry-pick only the scriptc-relevant commits onto fresh upstream main (smallest diff, loses history).
   - Wait for upstream PRs (briefs 01-07) to land, then do one big sync.
5. Recommend a sequence with dependencies (e.g. sync fork main to upstream first, then rebase scriptc branches, then decide on the scriptc-native-server merge based on brief 08's verdict).

## Deliverable

A markdown report committed on a branch in the fork (`dispatch/` or `reports/`): branch topology table, conflict estimate per branch, recommended strategy with rationale, and a concrete step-by-step execution plan a follow-up agent can run. Do NOT perform the rebase/merge itself — plan only.

## Constraints

- Analysis only; no history rewriting, no pushes to shared branches, no merges.
- Read AGENTS.md sections on worktrees before any test merges in scratch worktrees; keep scratch work outside the main checkout (`~/.worktrees/` per host rules).
