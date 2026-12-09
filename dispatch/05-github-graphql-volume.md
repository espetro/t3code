# 05 — Reduce GitHub GraphQL cost in PR sync paths

**Repo:** pingdotgg/t3code
**Priority:** medium — API quota burn at scale
**Estimated size:** medium

## Problem

One week of production traces: 1,525 `GitHubPullRequestApi.getPullRequestSummary` spans, 412 `GitHubGraphQlAuth.execute`, 138 `PullRequestSyncReactor.syncGroup`; ~1,500+ GraphQL points/hour while syncing. Each `ReviewThreads` query reportedly includes `reactors(first:10)` — about 70% of that query's 14-point cost — and `getPullRequestSummary` appears to run per UI pane with no caching.

## Where to look

- `packages/source-control-github/src/server/GitHubPullRequestApi.ts` — `listReviewThreadComments` (`ReviewThreads` query), `getPullRequestSummary`.
- `packages/source-control-github/src/server/gitHubGraphQlClient.ts` — query construction, cost-related helpers.
- `apps/server/src/orchestration-v2/PullRequestSyncReactor.ts` and `ThreadPullRequestService.ts` — how often sync runs per PR/branch and whether results are cached or deduplicated across panes.

## Suggested approach

1. Drop or shrink `reactors(first:10)` in `ReviewThreads` if the UI does not render review-thread reactors; if it does, fetch lazily or at lower first-N. Verify what the web client actually consumes before removing a field.
2. Cache `getPullRequestSummary` per (PR, sweep/etag) so multiple panes sharing a PR do not each issue the query. Look for an existing cache/TTL utility in `packages/source-control-github` or server services before adding one.
3. Reduce sync frequency for stale/unchanged branches if the sync reactor already has cheap change detection; only propose cadence changes if there is a clear signal (e.g. etag/`updatedAt` pre-check).

## Constraints

- GraphQL query changes can break the web UI silently — grep `apps/web` for consumers of `reactors`, review threads, and PR summary fields before editing queries.
- Keep changes inside `packages/source-control-github` + orchestration-v2; no contract changes unless unavoidable (if unavoidable, flag it in the PR).
- May overlap with brief 01 in the same package — rebase on whichever lands first.

## Deliverable

PR against pingdotgg/t3code, e.g. `fix(server): cut github graphql cost in pull request sync`. Body: points/hour evidence, per-change cost estimate, approach, test plan, model/harness line.
