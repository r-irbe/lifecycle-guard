# EGM Contract: bin

Fail-closed SDLC policy, workspace stack detection, Unicode/hygiene audit, and verification gate CLI (`lifecycle-guard`).

## Interface

- `[lifecycle-guard.mjs:main]`: CLI dispatcher supporting `setup`, `policy check` (`validate`), `verify`, `--help`, and `--version` (`printHelp`, `getArgValue`).
- `[lifecycle-guard.mjs:detectStack]`: Detects workspace stack (`node`, `rust`, `python`, `lean4`, `generic`) from project marker files.
- `[lifecycle-guard.mjs:buildPolicy]`: Generates fail-closed `.pi/harness-bridge/policy.json` with `escalation.noApprover: "fail"`, `DEFAULT_RULES`, and stack-specific verification commands.
- `[lifecycle-guard.mjs:validatePolicyAgainstSchema]`: Validates resolved policy (`[lifecycle-guard.mjs:resolvePolicyPath]`) against `../schemas/policy.schema.json`.
- `[lifecycle-guard.mjs:scanUnicodeInFile]` / `[lifecycle-guard.mjs:walkSourceFiles]`: Scans `.mjs`, `.cjs`, `.js`, `.ts`, `.json`, `.md`, `.py`, `.rs`, `.lean`, `.sh`, `.yml`, `.yaml` files for invisible, bidi, BOM, and tag Unicode codepoints.

## Invariants

- **Fail-closed defaults**: `buildPolicy` sets `escalation.noApprover: "fail"`, blocks `git push --force`, `git reset --hard`, `--no-verify`, and edits to `**/.env*`.
- **Exit codes**: `0` pass, `1` policy/Unicode/verification failure, `2` unknown command or usage error.
- **Zero external dependencies**: Uses Node.js `>=22.0.0` built-in modules only.

## Side Effects

- `setup`: Writes `.pi/harness-bridge/policy.json` under `--cwd` (refuses overwrite unless `--force` is set).
- `verify`: Executes `policy.verification.runs` sequentially in `rootDir`.
- `policy check`: Read-only.

## Verification

```sh
node --test test/cli.test.mjs
node bin/lifecycle-guard.mjs --help
```
