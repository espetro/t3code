# 04 — Background fibers must not inherit ambient http.span

**Repo:** pingdotgg/t3code
**Priority:** medium — corrupts telemetry, makes warnings unreadable
**Estimated size:** small-medium

## Problem

Background work logs warnings annotated with the ambient client request's span age. Observed: a "Background Git fetch failed" warning carried `http.span=77,986,002 ms` (21.6 h) — the age of an unrelated long-lived websocket/SSE request. A "Claude capability probe failed" warning carried `http.span=499,127 ms` against a 25 s probe timeout. 16 `enrichSnapshot` spans exceeded 60 s, two ~19.6 h.

Any operator reading these logs cannot tell how long the failing operation actually took.

## Where to look

- `apps/server/src/vcs/GitVcsDriverCore.ts` — `fetchRemoteForStatus.wait` and related background VCS fibers.
- Provider capability/version probes — search for "capability probe", "Claude capability probe", probe timeouts (~25 s).
- `enrichSnapshot` spans — find the producer.
- Effect v4(?) span/annotation APIs used in this repo: search for `Effect.withSpan`, `Effect.annotateSpans`, `Effect.withParentSpan` usage to match conventions.

## Suggested approach

1. For genuinely background work (VCS fetch/status refresh, capability probes, enrichment), start a fresh detached span or explicitly annotate so logs report the operation's own duration, not the ambient request's.
2. Where the operation is legitimately part of a request, keep inheritance but ensure warning logs print operation-local timing.
3. Check `enrichSnapshot`: if it is meant to be background, detach it; if request-scoped, the 19.6 h spans indicate a leak (span never ended) — investigate which.

## Constraints

- This is observability correctness, not a behavior change; do not alter retry/timeout semantics.
- Verify against `docs/internals/08_product-analytics.md` and `09_connection-runtime.md` if span conventions are documented there.
- Add/adjust a test asserting a background fiber's log/span does not carry the ambient request span.

## Deliverable

PR against pingdotgg/t3code, e.g. `fix(server): background vcs and probe work no longer inherit ambient http span`. Body: the 21.6 h example, root cause, approach, test plan, model/harness line.
