# 02 — Surface provider stderr in session-open errors

**Repo:** pingdotgg/t3code
**Priority:** high — user-facing dead end today
**Estimated size:** small-medium

## Problem

When a provider process exits during session open, the user sees a generic message: "The provider session could not be opened: the provider process exited with code 4. Check the server logs for the provider's output, then retry the turn." The child's stderr — which contained the actual reason (`{"error":"seat_unavailable","key":"machine:laptop","cost":1,"label":"t3:claudeAgent"}` in our case) — is captured but never surfaced.

Observed 13 times in one evening from a `coordinate-seat` shim; any wrapper script or crashing CLI hits the same wall.

## Where to look

- `apps/server/src/orchestration-v2/Adapters/AcpAdapterV2.ts` — `ProviderTurnStartService.start` raises `AcpProcessExitedError`. (On latest upstream the adapter layout may differ; `apps/server/src/provider/ClaudeProvider.ts` also exists — find where `AcpProcessExitedError` is defined and where session-open errors are composed.)
- Search for `AcpProcessExitedError`, `ProviderSessionOpenError`, and the user-facing string "the provider process exited with code".

## Suggested approach

1. Capture the last ~200-500 chars of child stderr (bounded, single-line sanitized) when the process exits during session open.
2. Include it in the structured error and the user-facing message, e.g. `the provider process exited with code 4: {"error":"seat_unavailable",...}` — truncated, whitespace-collapsed, secrets-aware (never include env or tokens; stderr of provider CLIs should be safe but strip anything matching common token patterns if cheap).
3. Keep the full stderr in server logs as today.
4. Consider a structured `cause` field so clients can render provider-specific hints later (pairs with brief 07).

## Constraints

- Message length must stay bounded — this string renders in the UI.
- Check related upstream issues first: #22873 (Claude version probe drops stderr), #26382 (systemd-run cause discarded), #28653 (Pi provider discards stderr). If any is open and overlapping, comment there or subsume.
- Multi-provider: the fix belongs in the shared ACP/session-open path, not per-provider.

## Deliverable

PR against pingdotgg/t3code, e.g. `fix(server): provider session-open errors include stderr tail`. Body: problem, example of lost diagnostic, approach, test plan, model/harness line.
