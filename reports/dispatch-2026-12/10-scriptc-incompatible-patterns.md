# scriptc incompatibility patterns found in t3code

Running list of TypeScript shapes and dependencies in t3code that scriptc 0.5.2 cannot
compile natively today, with the workaround applied in the fork series and the fix that
would belong in scriptc, chttp, or cutils upstream. Candidates for contribution back.

## Compiler gaps (scriptc upstream)

### SC1090 — module-scope statics assignment

`QrCode.Ecc = QrCodeEcc` after the class body: `assignment to non-variables are not supported`.
Common in ported reference implementations (the QR pairing code is a port of Nayuki's qrcodegen).

- **Workaround**: initialize statics inside the class body (behavior-identical, merged shape in fork PR #6).
- **scriptc-side fix**: lower module-scope assignments to static class members into the class
  initializer when the assignment target is a class in the same module.

### Chained static access

`QrCode.Ecc.MEDIUM` fails even after the class-body restructure when `Ecc` is itself a class
with statics; reading a static-of-a-static needs the class bound first.

- **Workaround**: bind-first (`const Ecc = QrCode.Ecc` at use site) or restructure.
- **scriptc-side fix**: resolve chained static member access through the class object graph.

### SC3004 — TypeScript protocol server crash

Compiling `binCli.ts` shapes crashes scriptc's own TS protocol server rather than emitting a
diagnostic. No minimal repro isolated yet — the file mixes lazy CLI chunk loading, Node SEA
detection, and process argv parsing.

- **Workaround**: none needed in the fork lane (binScriptc is a separate lean entry).
- **scriptc-side fix**: the crash itself is the bug; needs a minimal repro report.

## Dependency-graph shapes (island economics)

Measured cost of forcing the libnode island, per module scope (Linux x64, scriptc 0.5.2):

| scope | binary | RSS | startup |
|---|---:|---:|---:|
| pure TS + node:fs | 481KB | 2.2MB | ~0ms |
| + effect/Schema | 80MB | 76MB | 120ms |
| + @anthropic-ai/claude-agent-sdk | 112MB | 100MB | 227ms |

### @effect/platform-node does not lower

The effect platform implementations use module shapes whole-program compilation rejects.
Any server-side effect code transitively depending on platform-node is excluded from native
compilation unless the services are re-implemented over plain `node:` builtins.

- **Workaround**: native platform layer port (fork PR #7) — FileSystem, Path, Stream, Sink,
  Stdio, Terminal, ChildProcessSpawner, Runtime.
- **cutils/chttp-side fix candidate**: a compilable effect platform implementation could live
  in a shared library rather than per-project. This is the strongest contribution candidate —
  every effect-based TypeScript server faces the same wall.

### @anthropic-ai/claude-agent-sdk forces the island

The SDK's session machinery (sessionStore backends, remote storage hooks, bundled path
encoding with hash truncation) is deep enough that using it at runtime pulls the island in.
`forkSession` is deep format logic (uuid remapping, parent-chain rewriting, content
replacements); reimplementing it is a fidelity risk.

- **Workaround**: `import type` erases at runtime — keep SDK types, implement reads
  (`getSessionMessages` is plain JSONL file reading) in compilable TS, keep fork on a
  fallback. Not yet implemented in the series.
- **Contribution candidate**: none realistic for the SDK itself (bundled, proprietary-ish).

## Tooling friction

### Triple-slash reference for ffi shims

`@cutils/sqlite` ffi shims are ambient declarations with no runtime module; consumers must use
`/// <reference path>` which repo lint rules (reasonably) reject.

- **cutils-side fix candidate**: ship the shim declarations in a form importable as types
  (`declare module` or a types-only package entry) so consumers can use import syntax.

### Generated-file lint collisions

Vendored generated files (ffi shim `.d.ts`) carry comment shapes repo linters reject; each
consumer patches them locally.

- **cutils-side fix candidate**: emit lint-neutral comment style from the generator.
