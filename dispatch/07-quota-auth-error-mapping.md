# 07 — Map provider quota/auth errors to structured, actionable codes

**Repo:** pingdotgg/t3code
**Priority:** medium — recurring dead-end UX across providers
**Estimated size:** medium (contracts + adapter + UI hint)

## Problem

20 `AcpRequestError: Your daily usage quota has been exhausted` (devin provider) and 4 `Authentication required` (maki) all surfaced only as `orchestration-v2.acp-prompt-failed` log lines with no actionable hint. The user cannot tell "buy more quota" from "run `login`" from a transient failure.

## Where to look

- `apps/server/src/orchestration-v2/Adapters/AcpAdapterV2.ts` (confirm path on latest upstream) — where ACP errors become `AcpRequestError` / prompt-failed events.
- `packages/contracts` — wire contracts for turn/provider errors; any new error code must be added here so web, mobile, and desktop all follow (see AGENTS.md "Contracts" and "Hit every surface").
- Provider adapters under `apps/server/src/provider/` for existing error-mapping precedent.
- Web UI: where `acp-prompt-failed` / provider errors render; check whether a structured code can drive a hint without a redesign.

## Suggested approach

1. Define a small set of structured provider-error codes in contracts (e.g. `QUOTA_EXHAUSTED`, `AUTH_REQUIRED`, `RATE_LIMITED`, `PROVIDER_UNAVAILABLE`) — match whatever taxonomy already exists before inventing one.
2. In the ACP adapter, map known provider error strings/patterns to codes. Keep the raw message alongside; mapping is best-effort and must never misclassify unknown errors.
3. Surface the code through the existing error path so clients can render an actionable hint (e.g. "Quota exhausted" with provider-specific guidance). If full UI work is large, deliver server+contracts and a minimal web hint; note mobile/desktop follow-up in the PR.

## Constraints

- Contract changes ripple to `packages/client-runtime`, web, mobile, desktop — scope the PR to server+contracts+web hint, and explicitly list what was not done.
- Pattern-match conservatively; a false `AUTH_REQUIRED` is worse than generic.
- Check how other providers (Claude, Codex) already classify errors and reuse that mechanism if one exists.

## Deliverable

PR against pingdotgg/t3code, e.g. `feat(server): structured provider quota and auth error codes`. Body: evidence counts, taxonomy chosen, surface coverage, test plan, model/harness line.
