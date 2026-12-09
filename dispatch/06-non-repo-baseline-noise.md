# 06 — Skip VCS baseline capture silently for non-repo directories

**Repo:** pingdotgg/t3code
**Priority:** low — log noise only
**Estimated size:** small

## Problem

49 warnings in a week: `orchestration V2 repository baseline capture failed: No supported VCS repository was detected at <path>`. Opening a plain (non-git) directory as a project produces a warning every time baseline capture runs. This is expected, not an error.

## Where to look

- Search for "repository baseline capture failed" and "baseline capture" under `apps/server/src/orchestration-v2/`.
- `VcsDriverRegistry.resolve` returning `VcsUnsupportedOperationError` — find the call site in the baseline capture path.

## Suggested approach

When `resolve` returns `VcsUnsupportedOperationError` (or the equivalent "no supported VCS" signal), skip baseline capture without a warning — optionally a single debug-level log. Keep warnings for real failures (repo exists but capture errored). If other "expected absence" cases exist in the same path (empty repo, bare repo), handle them consistently but do not widen scope.

## Constraints

- Tiny PR. No refactors.
- If the codebase has a convention for expected-skip logging (debug vs silent), follow it.

## Deliverable

PR against pingdotgg/t3code, e.g. `fix(server): non-repo directories no longer warn on baseline capture`. Body: problem, approach, test plan (assert no warning emitted for unsupported VCS), model/harness line.
