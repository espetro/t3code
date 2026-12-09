# 08 — Build and benchmark the scriptc-native-server branch

**Repo:** espectro/t3code (fork work, not upstream)
**Priority:** high — decides whether the scriptc server port pays off
**Estimated size:** large; may need multiple sessions

## Goal

Measure whether the scriptc server rewrite actually delivers the expected payoff (target: ~10-30 MB RSS vs 161 MB/300-550 MB Node SEA, sub-100 ms startup, no JIT warmup) before investing more in the port.

## Branches to evaluate

- `cursor/scriptc-native-server-7e1f` — ~86 commits ahead of fork `main`; the full server rewrite.
- `cursor/native-core-workflows-4807` — ~107 commits ahead; related native-core work. Check whether it supersedes or complements the above.
- Deployed reference: scriptc launcher built from `.worktrees/native/scriptc-assess` at `~/.local/opt/t3-native/t3` (8.3 MB, ~5 MB RSS) fronting Node SEA fallback.

## Steps

1. Fetch both branches; diff their scope (`git log --oneline fork-main..branch`, `git diff --stat`). Determine which is the best build candidate and whether one contains the other.
2. Read the branch's own docs/commits for build instructions (look for `native/`, `scriptc` build scripts, `Cargo.toml`/scriptc project files, README changes).
3. Build the server binary in a cloud environment. If the build requires macOS-specific tooling, say so and document the blocker rather than forcing it — a Linux build may still answer the RSS/startup questions.
4. Benchmark against the Node SEA 0.1.13 baseline (numbers in `00-context.md`): binary size, RSS idle and under load, startup-to-ready, cold request latency on `/` and `/api` health, and a synthetic WS connect if feasible.
5. Functional smoke: does it serve the web client and pass a basic pairing/hello flow? A build that runs but cannot serve is a failed port regardless of metrics.

## Deliverable

A report (markdown, committed on a `dispatch/` or `reports/` branch in the fork) with: build status per branch, benchmark table vs Node SEA baseline, feature-parity gaps observed, and a recommendation (continue port / pause / abandon). Include exact commands used so results are reproducible.

## Constraints

- Do not touch `~/.t3` or `~/.t3-native` userdata or the live install.
- Do not merge anything into fork `main`; this is assessment only.
- If branches are stale relative to each other, measure the newer one and note the delta.
