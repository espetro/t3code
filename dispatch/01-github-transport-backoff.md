# 01 — GitHub transport errors: classify, back off, throttle logs

**Repo:** pingdotgg/t3code (push branch to `espetro/t3code` fork, open PR upstream)
**Priority:** high — biggest log-noise source observed
**Estimated size:** medium

## Problem

During a host DNS outage, 605 `ENOTFOUND api.github.com` events fired in 90 minutes. Every `PullRequestSyncReactor` sweep (~16 min cadence) retried ~105 failed lookups, and each failure emitted a full `Cause.pretty` stack trace (~1 KB). There is no distinction between transient transport failure and auth/rate-limit failure, and no backoff or log throttling.

## Where to look

- `packages/source-control-github/src/server/GitHubRequestPolicy.ts` — `GitHubApiRequestError` (tagged error around line 36), `retryAtFrom` (~line 151), rate-limit pause handling (~lines 384-442).
- `packages/source-control-github/src/server/gitHubGraphQlClient.ts` — `refused` wraps transport errors.
- `packages/source-control-github/src/server/GitHubRest.ts` — REST path, same classification needed.
- Consumers: `apps/server/src/orchestration-v2/ThreadSettlementService.ts` (`sweep`, warnings with `Cause.pretty` around lines 441, 733, 754, 899, 931) and `apps/server/src/orchestration-v2/PullRequestSyncReactor.ts` (`syncGroup`).

## Suggested approach

1. Add a transient-transport classification (DNS `ENOTFOUND`/`EAI_AGAIN`, `ECONNRESET`, `ConnectTimeoutError`, `TypeError: fetch failed` without HTTP status) distinct from `GitHubApiRequestError` auth/quota cases. Prefer extending the existing tagged-error union over a parallel mechanism.
2. On transient failure: jittered exponential backoff per host+credential key, and record `retryAt` the same way rate limits already do.
3. Throttle repeated identical failures: one warning per minute per failure signature ("GitHub unreachable (transport), next retry at …"), full `Cause.pretty` only on state transitions (recovered / first failure).
4. Sweep consumers should treat transient-transport as "skip this cycle" rather than logging a stack per lookup.

## Constraints

- Do not change behavior for auth (401/403) or rate-limit (429 + `retry-after`) paths; those already have pause machinery.
- Add tests covering: ENOTFOUND classified transient, backoff honored across sweeps, log emitted once not per-lookup.
- Check whether upstream issues #19781 (quota pauses log full stacks) and #16703 (TLS proxy) already cover part of this; read them first and reference or supersede accordingly.

## Deliverable

PR against pingdotgg/t3code titled e.g. `fix(server): github transport failures back off instead of spamming stacks`. Body: problem in 1-2 sentences, telemetry evidence (605 events/90 min), approach, test plan. End with model/harness line.
