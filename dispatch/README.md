# Dispatch briefs: upstream fixes + scriptc server assessment

Self-contained work orders for cloud agents. Each file is one dispatchable task.
Read `00-context.md` first; every brief assumes it.

## Work orders

| #   | File                                | Target repo      | Deliverable                                                              |
| --- | ----------------------------------- | ---------------- | ------------------------------------------------------------------------ |
| 1   | `01-github-transport-backoff.md`    | pingdotgg/t3code | PR: classify transient GitHub transport errors, backoff + log throttle   |
| 2   | `02-provider-stderr-surfacing.md`   | pingdotgg/t3code | PR: include provider stderr tail in session-open errors                  |
| 3   | `03-event-loop-stall-profiling.md`  | pingdotgg/t3code | PR or issue: stall diagnostics + chunked VCS work                        |
| 4   | `04-background-span-attribution.md` | pingdotgg/t3code | PR: detach background fibers from ambient http.span                      |
| 5   | `05-github-graphql-volume.md`       | pingdotgg/t3code | PR: cut GraphQL cost in review-thread + summary paths                    |
| 6   | `06-non-repo-baseline-noise.md`     | pingdotgg/t3code | PR: skip baseline capture silently for non-VCS dirs                      |
| 7   | `07-quota-auth-error-mapping.md`    | pingdotgg/t3code | PR: map ACP quota/auth errors to structured codes                        |
| 8   | `08-scriptc-native-server-bench.md` | espectro/t3code  | Report: build + benchmark scriptc-native-server branch vs Node SEA       |
| 9   | `09-fork-rebase-strategy.md`        | espectro/t3code  | Report: rebase/cherry-pick plan for cursor/* branches onto upstream main |

## Dispatch order

- 1, 2, 4, 6, 7 are independent small PRs. Dispatch in parallel.
- 5 depends on 1 only loosely (same package, different files); can run in parallel but rebase after 1 merges.
- 3 is investigation-heavy; dispatch alone, expect a written root-cause before any code change.
- 8 and 9 are fork-side work, independent of the upstream PRs.

## Ground rules for every agent

- Upstream PRs go to `pingdotgg/t3code`. Push branches to the fork (`origin`, `espetro/t3code`) and open the PR from there.
- All cited file paths were verified on `upstream/main` @ `2d433c0666` (2026-12-08). Re-verify on latest `upstream/main` before editing; paths drift.
- Upstream issue numbers cited in briefs come from the fork's tracker context. Verify each exists on `pingdotgg/t3code` before referencing it in a PR body; drop it if not.
- Follow the repo's AGENTS.md: Effect-TS conventions, `vp` tooling (`vp i`, `vp run check:changed`, `vp test run <files>`), conventional commit titles like `fix(server): ...`, and the model/harness line at the end of the PR body.
- One problem per PR. If a brief reveals two problems, split.
- Do not modify `~/.t3` or `~/.t3-native` userdata. Evidence in `00-context.md` is a snapshot; do not try to re-collect it.
