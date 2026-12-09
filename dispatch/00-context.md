# Context: week-1 telemetry from the t3-native install

Everything below was measured on a production install running the upstream Node SEA runtime `0.1.13` (`~/.t3-native/runtime/versions/0.1.13/t3`, sha256 `9aa1a26f...`, byte-identical to the `~/.t3` install). Stack traces reference the SEA binary, not fork code. All findings reproduce against `upstream/main` (pingdotgg/t3code) as of `2d433c0666`.

## Environment

- Fork: `espetro/t3code` (`origin`). Upstream: `pingdotgg/t3code` (`upstream`).
- Fork `main` is ~3,453 commits behind `upstream/main`; scriptc work lives on `cursor/*` branches, not merged.
- Deployed native install: scriptc launcher (~8.3 MB binary, ~5 MB RSS) fronting a Node SEA fallback server (161 MB binary, 75-550 MB RSS depending on activity).

## Baseline metrics (for comparison in bench work)

| Component                      | Binary | RSS                                    | Startup            |
| ------------------------------ | ------ | -------------------------------------- | ------------------ |
| scriptc launcher               | 8.3 MB | ~5 MB                                  | instant (proxy)    |
| Node SEA server (fallback)     | 161 MB | 300-550 MB under load, ~80-150 MB idle | ~2.1 s readyWaitMs |
| Node SEA server (live `~/.t3`) | 161 MB | 75-260 MB                              | n/a                |

- Root path latency avg over 20 samples: live Node 0.69 ms, native stack 0.96-1.01 ms (launcher adds ~0.3 ms).
- No memory leak signature over ~4 h sampling; RSS tracks activity and GCs back down.
- Event loop: 21 stalls in 7 days, worst 12,271 ms delay at utilization 1.0 with ~10,770 major page faults.

## Finding 1: GitHub transport failures spam full warning stacks

- 605 `ENOTFOUND api.github.com` trace events in one 90-minute window (DNS outage on the host). Each `PullRequestSyncReactor` sweep (~16 min cadence) produced ~105 failed lookups, each logging a full `Cause.pretty` stack (~1 KB).
- Path: `GitHubRequestPolicy.request` in `packages/source-control-github/src/server/GitHubRequestPolicy.ts` wraps transport failures as `GitHubApiRequestError`; consumers `ThreadSettlementService.sweep` and `PullRequestSyncReactor.syncGroup` (`apps/server/src/orchestration-v2/`) treat every failure as fatal and retry next sweep with full-stack logging.
- Upstream already has `GitHubApiRequestError` (tagged error, `retryAt` support, rate-limit pause recording around lines 384-442 of `GitHubRequestPolicy.ts`). Transport errors currently land in the same bucket as auth/rate-limit failures.

## Finding 2: provider stderr dropped from user-facing errors

- 13 `seat_unavailable` exits (code 4) from a local `coordinate-seat` shim. Child stderr was a JSON payload `{"error":"seat_unavailable","key":"machine:laptop","cost":1,"label":"t3:claudeAgent"}`. User saw only: "The provider session could not be opened: the provider process exited with code 4. Check the server logs for the provider's output, then retry the turn."
- Path: `AcpProcessExitedError` raised in `ProviderTurnStartService.start`, `apps/server/src/orchestration-v2/Adapters/AcpAdapterV2.ts` (note: file list shows `ClaudeProvider.ts` at `apps/server/src/provider/`; confirm the actual adapter path on latest upstream).

## Finding 3: event loop stalls up to 12 s

- 21 stalls over 7 days; max delay 12,271 ms, utilization 1.0, `majorPageFaults: 10,770`. Occurred during concurrent turns with multiple provider processes spawning.
- Suspected: synchronous git (`git status`/`git fetch` via `executeGit`), large JSON serialization, GC pressure. No profiling data captured yet; root cause unconfirmed.

## Finding 4: background work inherits ambient client http.span

- `http.span=77,986,002 ms` (21.6 h) attached to a "Background Git fetch failed" warning (fetch timeout is 5 min). `http.span=499,127 ms` on a "Claude capability probe failed" (probe timeout 25 s). 16 `enrichSnapshot` spans > 60 s, two at ~70,792 s (19.6 h).
- Cause: long-lived HTTP/WS requests form the ambient span; background VCS fibers (`fetchRemoteForStatus.wait`) and provider probe fibers inherit it, so warning logs print the ambient span's age.
- Path: `apps/server/src/vcs/GitVcsDriverCore.ts` and provider probe code under `apps/server/src/provider/` or `apps/server/src/orchestration-v2/`.

## Finding 5: GitHub GraphQL volume

- One week of traces: 1,525 `GitHubPullRequestApi.getPullRequestSummary`, 412 `GitHubGraphQlAuth.execute`, 138 `PullRequestSyncReactor.syncGroup` spans; ~1,500+ GraphQL points/hour during active sync.
- Path: `packages/source-control-github/src/server/GitHubPullRequestApi.ts` (`listReviewThreadComments` issues a `ReviewThreads` query reportedly including `reactors(first:10)`, ~70% of the 14-point query cost), plus per-pane `getPullRequestSummary` calls with no caching.

## Finding 6: baseline capture warns on non-repo directories

- 49 warnings: `orchestration V2 repository baseline capture failed: No supported VCS repository was detected at /Users/josocjoq/Documents/prjcts/_own/grida`.
- Path: orchestration-v2 checkpoint/baseline code; `VcsDriverRegistry.resolve` returns `VcsUnsupportedOperationError` for plain directories.

## Finding 7: provider quota/auth errors surfaced generically

- 20 `AcpRequestError: Your daily usage quota has been exhausted` (devin provider), 4 `Authentication required` (maki). All logged as `orchestration-v2.acp-prompt-failed` with no actionable hint to the user.
- Path: `apps/server/src/orchestration-v2/Adapters/AcpAdapterV2.ts` (confirm on latest upstream).

## Fork-side state

- `cursor/scriptc-native-server-7e1f`: ~86 commits ahead of fork `main`; full server rewrite in scriptc, not deployed.
- `cursor/native-core-workflows-4807`: ~107 commits ahead; related native-core work.
- Launcher already built from `.worktrees/native/scriptc-assess` and deployed at `~/.local/opt/t3-native/t3`.
