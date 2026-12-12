# lifecycle-guard User Guide

`lifecycle-guard` is a fail-closed SDLC policy engine, schema contract suite, and CLI for governing coding-agent tool calls, protected paths, unicode hygiene, and verification gates.

## 1. Installation

Requires Node.js >= 22.0.0. Zero external runtime dependencies.

```bash
git clone https://github.com/r-irbe/lifecycle-guard.git
cd lifecycle-guard
npm test
```

## 2. CLI Commands

### `lifecycle-guard setup`

Detects the repository technology stack (`package.json`, `Cargo.toml`, `pyproject.toml`, `lakefile.lean`) and writes a tailored `.pi/harness-bridge/policy.json`:

```bash
lifecycle-guard setup --detect
lifecycle-guard setup --detect --template agent-fleet
lifecycle-guard setup --force
```

### `lifecycle-guard policy check`

Validates `.pi/harness-bridge/policy.json` (or `.lifecycle-guard/policy.json`) against `schemas/policy.schema.json` and audits workspace source files for banned invisible/bidi/tag Unicode codepoints:

```bash
lifecycle-guard policy check
lifecycle-guard policy check /path/to/repo
```

### `lifecycle-guard verify`

Executes all verification gate commands declared under `verification.runs` in `policy.json`:

```bash
lifecycle-guard verify
```

### `lifecycle-guard --help` / `--version`

Prints CLI usage or version information and exits 0.

## 3. Schemas

Canonical JSON Schemas live under `schemas/` (all Draft-07, `$id: https://github.com/r-irbe/lifecycle-guard/schemas/<name>.json`, using `definitions` with zero `$defs`):
- `schemas/policy.schema.json` / `schemas/sdlc-policy.v1.json`: SDLC policy rules, protected paths, escalation mode, and commit hygiene (kept byte-identical).
- `schemas/finding.v1.json`: Escalation judge finding contract.
- `schemas/lease.v1.json`: Minimal multi-writer workspace lease contract.
- `schemas/workspace-lease.v1.json`: Non-breaking superset of `lease.v1.json` adding `schema`, `expiresAtMs`, `branch`, `laneId`, `workClass`, `writablePaths`, `readablePaths`, `hostWeight`, `host`, and `pid`.
- `schemas/macaroon-capability.v1.json`: HMAC-SHA256 chained capability token (`maxItems: 16`, `..`-free `path_prefix`, `allow` constrained to a JSON-encoded string of `[{op, path_prefix}]`). **Compatibility note**: `@loomdb/contracts` and `oh-my-agents` accept the `"ops"` caveat (string), while `pi-fleet` and `pi-review-kit` currently fail closed on `"ops"`; producers targeting `pi-fleet`/`pi-review-kit` should use `"op"` or `"allow"` until `"ops"` is added to their `KNOWN_CAVEAT_TYPES`.
- `schemas/audit-event.v1.json`: Top-level `oneOf` union supporting both sequenced `loomdb` JSONL ledger events (`ledgerAuditEvent`: `seq >= 1`, `ts`, `type`, `payload`, `prev` matching `^(GENESIS|[0-9a-f]{64})$`, lowercase 64-hex `hash`, plus optional `op_id`/`session_id`/`actor`/`subject`/`subject_sha256`/`verdict`/`coi`) and flat `lifecycle-guard` / `pi-harness-bridge` entries (`guardAuditEntry`: `ts`, `kind`, `decision`, `ruleIds`, `summary`, optional `context`/`policy`, 64-hex `prev`/`hash`, with `"0".repeat(64)` as genesis `prev`).
- `schemas/bench-report.v1.json`: Zero-drift copy of `bench-lab/schemas/bench-report-v1.schema.json` (except canonical `$id`) aligned to `BENCHMARK_TOOLKIT_DESIGN.md` (sections 4.2-4.5 and 5.1-5.3). The JSON Schema itself allows `provenance.mode` values of `"live"`, `"advisory"`, `"simulated"`, and `"failed"` and validates all 10 `preflight` fields, `build_info.{source_sha256,binary_sha256}` (`minLength: 1`), `sha256_nullable` (`^[0-9a-f]{64}$`), nullable paired-differential fields (`aa_control_arm`, `intended_start_latencies`), PMU/disturbance/provenance fields (`timer_binary`, `timer_sha256`, `control_kind`, `boundary_label`, `time_enabled_ns`/`time_running_ns`), `exact_permutation`, and harmonized `aa_comparison`/`variant_comparison` verdicts (`PASS_DETERMINISTIC_DOMINANCE`, `FAIL_AA_DRIFT`, `FAIL_PARITY`, `FAIL_MULTIPLEXED_PMU`, etc.). The semantic / `require_live` / lakehouse layer handles rejection of `mode != "live"` (`"simulated"`, `"failed"`, `"advisory"`) under default `requireLive = true`, blocks `PASS_*` verdicts on non-live/multiplexed-PMU/failed-parity runs, and enforces Regime A (`deterministic_pmu_r3`, `reps >= 3`) vs Regime B (`stochastic_wall_r5`, `reps >= 5`), sample-count/arithmetic parity, and arm slot-set parity.
- `schemas/eval-receipt.v1.json`: Unified SHA-256 provenance-bound receipt (`schema: "eval-receipt-v1"`, `receipt_id`, `kind`, `status`, `passed`, `created_at`, `provenance`, `artifacts[]`, plus optional `reason`, `subject`, `axioms`, `gates`, `audit_binding`, `stages`, `replay_report`) shared across SAIR, `pi-review-kit`, `filab-doc-experiment` (`T13` `export-manifest`), and `loomdb`.
- `schemas/resume-brief.v1.json`: Session continuation brief contract.
- `schemas/review-queue.v1.json`: Automated review finding queue contract.
- `schemas/visibility.v1.json`: TLP-derived repository visibility contract.

### Golden Vectors & Polyglot Validation

- **Digest format**: `eval-receipt.v1.json`, `ledgerAuditEvent`, and `bench-report.v1.json` `sha256_nullable` fields pin raw lowercase 64-hex SHA-256 digests (`^[0-9a-f]{64}$`, matching JS/ECMA `$` end-of-string semantics in both Node and Python `EcmaDraft7Validator`); `bench-report.v1.json` `build_info.{source_sha256,binary_sha256}` require non-empty strings (`minLength: 1`), and all golden vectors emit lowercase 64-hex digests.
- **Golden vectors** live under `vectors/<schema>/{valid,invalid,semantic-invalid}/` (see `vectors/README.md`).
- **Node (zero dependencies)**: `npm test` runs `test/cli.test.mjs` and `test/schemas.test.mjs`.
- **Python (`jsonschema` Draft-07)**: `pytest -q test/test_schemas.py` independently validates all 12 schemas and golden vectors without requiring Node.
