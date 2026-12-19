# EGM Contract: lifecycle-guard

Root agent-executable contract for `r-irbe/lifecycle-guard`, a fail-closed SDLC policy, workspace stack detection, Unicode/hygiene audit, and verification gate CLI with pinned Draft-07 JSON Schemas and golden vectors.

## Subtree Index

- [bin/EGM.md](./bin/EGM.md) -- `lifecycle-guard` CLI (`setup`, `policy check`, `verify`, stack detection, Unicode scan).
- [scripts/EGM.md](./scripts/EGM.md) -- Sparse submodule manifest verifier, cone checkout, sync, and bump utilities.

## Interface

### CLI Binary ([package.json](package.json), [bin/lifecycle-guard.mjs](bin/lifecycle-guard.mjs))

- `lifecycle-guard`:
  - `lifecycle-guard setup [--detect] [--template <name>] [--cwd <dir>] [--force]` -- detects project stack (`node`, `rust`, `python`, `lean4`, `generic`), derives verification gates and protected paths, and writes `.pi/harness-bridge/policy.json`.
  - `lifecycle-guard policy check [path]` (alias `validate`) -- validates `policy.json` (`.pi/harness-bridge/policy.json` or `.lifecycle-guard/policy.json`) against [schemas/policy.schema.json](schemas/policy.schema.json) and scans source files for banned invisible/bidi/tag Unicode codepoints.
  - `lifecycle-guard verify [--cwd <dir>]` -- executes `policy.verification.runs` sequentially in `rootDir`; exits non-zero on first gate failure.
  - `lifecycle-guard --help | --version` -- prints usage or `1.0.0`.
  - Exit codes: `0` ok, `1` policy/verification/Unicode failure, `2` unknown command/subcommand.

### Schemas and Vectors ([schemas/](schemas/), [vectors/](vectors/))

- 13 Draft-07 JSON Schemas in `schemas/`: `audit-event.v1.json`, `bench-report.v1.json`, `bench-report.v2.json`, `eval-receipt.v1.json`, `finding.v1.json`, `lease.v1.json`, `macaroon-capability.v1.json`, `policy.schema.json`, `resume-brief.v1.json`, `review-queue.v1.json`, `sdlc-policy.v1.json`, `visibility.v1.json`, `workspace-lease.v1.json`.
- Corresponding positive/negative golden vectors under `vectors/`.

## Invariants

- **Fail-closed defaults**: Generated `policy.json` sets `escalation.noApprover: "fail"`, blocks `git push --force`/`-f`, `git reset --hard`/history-rewriting, and `--no-verify`/`-n` (`DEFAULT_RULES`), and blocks edits to `**/.env*`.
- **Schema identity**: `schemas/policy.schema.json` must remain byte-identical to `schemas/sdlc-policy.v1.json`.
- **Invisible Unicode ban**: `policy check` scans `.mjs`, `.cjs`, `.js`, `.ts`, `.json`, `.md`, `.py`, `.rs`, `.lean`, `.sh`, `.yml`, `.yaml` files (excluding `.git`, `node_modules`, `dist`, `.lake`, `target`) and fails on zero-width, bidi override/isolate, BOM (`U+FEFF`), and tag (`U+E0000..U+E007F`) codepoints.
- **Cryptographic & semantic vector guarantees**: Golden vector tests verify HMAC-SHA256 macaroon signatures, SHA-256 hash chaining on `audit-event.v1`, and `bench-report` A/A contrast & PMU parity guards.
- **Node engine**: Requires Node.js `>=22.0.0`.

## Side Effects

- `lifecycle-guard setup`: creates `.pi/harness-bridge/policy.json` under `--cwd` (unless it already exists without `--force`).
- `lifecycle-guard verify`: executes configured `policy.verification.runs` shell commands in `rootDir`.
- `lifecycle-guard policy check`: read-only.

## Verification

- Test suite: `npm test` (`node --test test/*.test.mjs`)
