# GraphQL cost reduction — implementation spec (brief 05)

**Status:** measured, scoped, not yet implemented. Evidence verified against upstream `6edf38b7fd`.

## Staleness findings (verify before implementing — upstream moves fast)

Brief item 2 (cache/dedupe `getPullRequestSummary` per pane) is **mostly stale**: upstream now batches summary reads through `GraphQLResolver.aliased` with `SUMMARY_BATCH_WINDOW` + `batchN(STAT_ALIASES_PER_REQUEST)` — see `GitHubPullRequestApi.ts:1875-1945`. Concurrent panes already merge into aliased batch queries. Do not re-propose naive caching.

Brief item 1 (reactors cost) is **live and precisely measured**:
- `ReviewThreads` with the `Reactions` fragment nested per thread: 101 points on a 100-thread PR.
- Same query without reactors: 1 point.
- `first: 0` vs `first: 10` makes no difference — GitHub charges for the connection's existence, not its page size. Shrinking first-N is not a win; only removing or deferring the connection is.

## What the UI actually consumes (verified)

- `apps/web/src/components/pullRequest/PullRequestCodeTab.tsx` — renders reaction data on inline review annotations.
- `apps/web/src/components/pullRequest/PullRequestReactions.tsx` — reaction picker/display; hover lists who reacted (login names — the reason `reactors` nodes exist at all; see the fragment comment in `pullRequestReviews.graphql`).
- Thread comment reactions DO render in the UI. This is not dead weight — the win is deferral, not deletion.

## Implementation plan

1. **Server**: split `pullRequestReviews.graphql` — the sync hot path (`PullRequestSyncReactor` sweep) uses a reactors-free `ReviewThreads` variant. Thread comment `reactionGroups` move to a separate lazily-issued query keyed by thread id, triggered only when the code tab / timeline renders annotations.
2. **Contract**: the lazy reactions fetch needs a wire shape. Check whether an existing query already covers single-thread reactions before adding one — flag in the PR if a contract change is unavoidable (CONTRIBUTING one-problem rule).
3. **Web**: annotations render reactions optimistically empty, fill in when the lazy query resolves. Keep the hover correct — logins are needed, so the lazy query keeps `reactors(first: 10)` nodes (cost is fine when issued per-viewed-thread rather than per-sweep-every-thread).
4. **Measurement for the PR body**: sync sweep cost before/after on a 100-thread fixture PR — expect ~100 points → ~1 point per sweep per watched PR; the deferred cost only accrues when a human opens the annotations.

## Risks

- Multi-surface (server + contract + web) — high review burden for a non-vouched contributor. Consider splitting: PR 1 server query split behind the existing sync path with lazy endpoint, PR 2 web lazy rendering. Or reconsider whether upstream wants this at all — the file comments show they already cost-optimized deliberately; open an issue first with the measurement table and let maintainers pick the design.
- Generated GraphQL types regenerate via `vp run generate` in the package; lint gates are strict.

## Recommendation

Open an **issue** with the measurement table first (cheap, no review burden, tests maintainer appetite), then implement whichever design they bless. The measurement is the strong card: 101 → 1 points per sweep is a 99% cost reduction on the sync hot path.

## Update 2026-12-09 — staleness recheck against upstream `6edf38b7fd`

- **Finding 2 (activity re-reads): already fixed upstream.** `PullRequestService.ts` now has `activityCache` (`Cache.makeWith`, keyed by PR ref, TTL by `detailTimeToLive(state)`), plus detail/preview/diff caches. Do not implement.
- **Finding 3 (per-branch sync): still live** — `ThreadPullRequestServiceV2.synchronize` calls `git.branchPullRequest` once per (project, cwd, branch) group per sweep, and only no-PR branches are throttled. But note `GitManager.branchPullRequest` already has deep local caching layers (`rememberPrLookupGitState`, settled fingerprints); a batching rewrite is high-review-burden in heavily optimized code. Assess carefully before attempting; may be better as an issue discussion than a PR.
- **Finding 1 (reactors): still live and the biggest win** — `pullRequestReviews.graphql` unchanged. Multi-surface but additive/deferral rather than rewrite. Recommended implementation order: (a) cheap server-only variant first: skip `ReviewThreads` entirely when `reviewThreads.totalCount` is 0 — saves ~10 of 14 points on threadless PRs; (b) then the lazy-reactors split.

## Update 2 — decisive cost measurements (2026-12-09, live API)

- `reactors` nested in threads×comments costs ~10 points at **any** first:N (1, 10, 100 identical). Even bare `reactors{totalCount}` costs the full connection — no cheap counts inside the hot query, deferral is the only win.
- Lazy path measured: `nodes(ids:[...20])` batch with full reaction groups + reactor names = **1 point flat**, independent of batch size. Design validated.
- `reviewThreads{totalCount}` without pagination args adds nothing to a query's cost (1pt baseline either way).

## Status

- PR #52022 **closed unmerged 2026-12-12** (contributor quota, not maintainer rejection — the pipeline's only failure was an unrelated flaky Test job). The skip-when-totalCount=0 patch exists in the fork if quota frees up.
- PR #52044 (DPoP WebCrypto) also closed unmerged the same day, same reason.
- Design proposal for the full lazy-reactors split posted on #48450 (comment 7562534918) — still no maintainer signal as of 2026-12-13 (day 4). Do not build the multi-surface change before that signal; if silence persists >1 week (i.e. after 2026-12-16), implement the render-trigger variant as the sensible default.
