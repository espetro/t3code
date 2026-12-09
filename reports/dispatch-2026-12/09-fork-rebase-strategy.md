# Fork rebase strategy: getting scriptc branches onto current upstream

Date: 2026-12-09. Analysis only — no history was rewritten. Upstream reference: `upstream/main` @ `6edf38b7fd`. Fork `main` was already fast-forwarded to `6edf38b7fd` on 2026-12-08 (the ~3,453-commit lag is closed; zero divergence).

## Branch topology

| branch | ahead of merge-base | files touched | new files (no-conflict) | overlap with upstream-changed files | last commit |
| --- | ---: | ---: | ---: | ---: | --- |
| `cursor/scriptc-native-server-7e1f` | 86 | 395 | 259 (66%) | **105** | 2026-11-30 |
| `cursor/scriptc-nodesqlite-drizzle-eval-6f80` | 26 | 348 | — | (subset of the same work) | 2026-11-28 |
| `cursor/export-chttp-scriptc-4eae` | orphan history (no merge-base) | ~35k snapshot | — | — | export snapshot |
| `cursor/export-cutils-ffi-4eae` | orphan history | ~35k snapshot | — | — | export snapshot |
| `cursor/export-scriptc-fixes-4eae` | orphan history | ~35k snapshot | — | — | export snapshot |
| `cursor/scriptc-fork-phase0-4eae` | orphan history | ~35k snapshot | — | — | export snapshot |
| `cursor/native-core-workflows-4807` | **deleted/absent on fork** — superseded | — | — | — | — |
| `fix/non-repo-baseline-noise` | 1 | 3 | 1 | 0 | 2026-12-09 (upstream PR branch, based on current upstream) |

The `export-*` branches are squashed snapshots of the chttp/cutils/scriptc dependency work grafted without upstream ancestry. They are reference material, not rebase candidates; treat them as read-only.

## Where the conflicts concentrate

Of the 105 overlapping files in `scriptc-native-server-7e1f`:

```
31  apps/server/src/orchestration-v2
 9  apps/server/src (root)
 6  apps/server/src/workspace
 5  apps/server/src/vcs
 4  apps/server/src/persistence
 3  packages/shared/src, 3 packages/contracts/src, 3 apps/server/src/sourceControl
```

The branch's own footprint is 66% new files (`apps/server/src/native/*`, vendored platform services, build scripts) which cannot conflict. The pain is concentrated in ~31 orchestration-v2 files the branch adapted for scriptc compatibility, plus contract/shared tweaks — exactly the area upstream touches most actively.

## Options evaluated

1. **Rebase each cursor branch onto upstream/main.** Clean history, but 86 commits × 31 hot files means conflict resolution nearly commit-by-commit; many intermediate commits were themselves experimental and later superseded within the branch. Highest cost, negative value in preserving intermediate states.
2. **Merge upstream/main into the branch.** One big conflict resolution instead of 86, but produces an unreviewable merge and doesn't shrink the diff; the branch stays a long-lived divergence — the same problem again in a month.
3. **Cherry-pick / squash the scriptc-relevant final state onto fresh upstream main.** The branch's value is its *end state* (the native server, vendored services, build harness), not its intermediate history. A squash-move is one conflict-resolution pass over the net diff, with 66% of files applying cleanly by construction.
4. **Wait for upstream PRs then big-sync.** Irrelevant to the core conflict — the upstream PRs touch warning/span behavior, not the files the branch diverges on.

## Recommended strategy

**Squash-move, split by concern, onto current upstream/main** — executed as a series of small, reviewable fork branches in dependency order:

1. `feature/scriptc-build-harness` — `apps/server/scripts/build-scriptc.ts`, packaging scripts, CI/release workflow. Pure additions, zero conflict risk.
2. `feature/native-vendored-platform` — the vendored @effect/platform replacements + `@cutils/sqlite` wiring. Mostly new files; the few touch-points in shared packages are small.
3. `feature/native-lean-server` — `apps/server/src/native/*` in full (leanServe, providers, auth). Zero overlap — new directory.
4. `feature/scriptc-compat-patches` — the *modifications* to orchestration-v2/provider files needed for scriptc compilation, rebased as a single net-diff commit set. This is the only conflict-prone piece, now isolated and reviewable on its own.

Sequence matters: 1→2→3 are independent of upstream churn; 4 is rebased last, once, against whatever upstream is at that point. Each branch ships behind the existing runtime detection, so fork main stays continuously deployable.

Execution notes for the follow-up agent:

- Verify each stage compiles with `SCRIPTC_CHECKER=tsgo` before moving to the next; the compile is the test.
- The protocol gotchas are load-bearing and already encoded in the native code — do not "clean up" `message.dispatch` types or `modelSelection.instanceId` routing while moving code.
- Do not attempt to preserve `cursor/*` branch history; tag the old tips (`archive/scriptc-native-server-7e1f`) before deleting so the release assets keep provenance.
- Naming: new work uses `feature/`, `fix/`, `chore/` prefixes (fork convention as of 2026-12-08), not `cursor/`.

## What this unblocks

After step 3 the native server tracks upstream within days instead of diverging for months, upstream bugfixes (including our own PRs) reach the native install without manual porting, and the squash-move cost stays paid-once rather than recurring.
