# Relay crypto cost measurements (2026-12-09)

Measured on Node 24 (same V8 family as workerd isolates), 1000-2000 iterations after warmup.

## Per-operation costs

| operation | cost |
|---|---:|
| `@noble/curves` p256 verify (pure JS — what `verifyDpopProof` uses today) | **2.88 ms** |
| WebCrypto ECDSA P-256 verify, pre-imported key | 0.032 ms |
| WebCrypto import JWK + verify (the realistic per-request path) | 0.095 ms |
| sha256 of a typical proof payload | 0.008 ms |

WebCrypto is **30x faster** even including per-request key import, ~90x without.

## What runs where in the relay today

- **Hot publish path** (agent-activity publishes, ~2/3 of relay traffic during the outage): environment JWTs are EdDSA verified through effect's `Signature` service, which already runs on `crypto.subtle` — native speed, nothing to win here.
- **Client-authenticated endpoints** (`/v1/client/*` — link challenges, environment links, device registration): every request verifies a DPoP proof through `verifyDpopProof` in `packages/shared/src/dpop.ts`, which uses pure-JS `@noble/curves` — **~2.9 ms of pure CPU per request** that could be ~0.1 ms.
- **APNs push signing** (`apnsJwt.ts`): ES256 signing per push delivery — also noble, lower frequency, same fix applies if the shared helper moves.

## PR scope (small, measurable, zero new dependencies)

Rewrite `verifyDpopProof`'s signature check to `crypto.subtle` (ECDSA P-256, SHA-256). Isomorphic caveat: WebCrypto exists in browsers, Node, and workerd, but ECDSA signature encoding differs by runtime (raw P1363 r‖s per spec vs Node's historical DER) — verify empirically per runtime and convert if needed. JWS ES256 signatures are raw r‖s, so spec-compliant runtimes need no conversion.

Expected effect: every DPoP-authenticated relay request drops ~2.8 ms of isolate CPU. At worker scale this is both a latency improvement on user-facing linking flows and a CPU-cost reduction; it also removes the crypto-CPU argument for anything heavier (no WASM needed — native API already exists). Honest framing: this does not help the publish path, which was already native.

## Status

Not yet implemented. Measurements verified; sig-format compatibility matrix is the first implementation step.

## Update 2026-12-09 — apnsJwt migration rejected after implementation attempt

WebCrypto ECDSA signing is randomized; the relay's APNs design depends on RFC 6979 determinism: `ApnsProviderTokens` quantizes `iat` to reuse windows and a test enforces byte-identical tokens across isolates within a window. Noble's deterministic sign is load-bearing, not incidental. A randomized signer causes token churn toward APNs whenever an isolate's cache evicts mid-window. Not shippable without overriding deliberate upstream design — dropped. WebCrypto sign measured at 0.12 ms/op for reference, but the win cannot be collected.
