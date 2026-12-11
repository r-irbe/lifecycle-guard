# Contract Golden Vectors (`vectors/`)

This directory holds cross-language golden test vectors for every canonical JSON Schema in `schemas/`.

## Directory Layout

- `vectors/<schema>/valid/*.json`: Documents that MUST pass Draft-07 schema validation and semantic validation in both Node (`test/schemas.test.mjs`) and Python (`test/test_schemas.py`).
- `vectors/<schema>/invalid/*.json`: Documents that MUST fail Draft-07 JSON Schema validation directly.
- `vectors/<schema>/semantic-invalid/*.json`: Documents that are structurally valid JSON Schema instances, but violate cross-field semantic invariants (tested explicitly by semantic validators in both `test/schemas.test.mjs` and `test/test_schemas.py`).

For `bench-report.v1`, run both checks. Draft-07 validates the separate A/A and
variant shapes. Semantic validation binds the A/A shape to the key named by
`execution_policy.aa_control_arm` and requires the variant shape for other
contrasts. `benchlab-named-aa-control.json` comes from the bench-lab runner with
its synthetic test adapter and a non-default control name.

For `bench-report.v2`, the same checks apply. Report authors must declare
`evidence.origin`. An import includes its source format and the SHA-256 of
the exact source bytes. A SAIR import may also reference a capture by its
plan and raw report digests. The capture report digest must match the source
digest. The vectors use example data to exercise the wire contract.

A declared origin or matching digest pair records a claim for a reader to
check. Decisions that require verified live evidence depend on the reader's
trusted artifacts and verification policy.

## Locked Cross-Repo Decisions

1. **Dialect & Canonical `$id`**: All schemas use JSON Schema Draft-07 (`http://json-schema.org/draft-07/schema#`) and `"definitions"` (zero `$defs`). Canonical IDs use the schema filename under `https://github.com/r-irbe/lifecycle-guard/schemas/`.
2. **`audit-event.v1.json`**: Top-level `oneOf` supports both `ledgerAuditEvent` (`loomdb` `file_ledger.cjs` JSONL: `seq >= 1`, `ts`, `type`, `payload`, `prev` matching `^(GENESIS|[0-9a-f]{64})$`, `hash` lowercase 64-hex) and `guardAuditEntry` (`lifecycle-guard` / `pi-harness-bridge`: `ts`, `kind`, `decision`, `ruleIds`, `summary`, optional `context`/`policy`, 64-hex `prev`/`hash`, with `"0".repeat(64)` as genesis `prev` and hash computed directly over the entry without `hash`).
3. **`bench-report.v1.json`**: Zero-drift copy of `bench-lab/schemas/bench-report-v1.schema.json` (except canonical `$id`), defining the allowed `provenance.mode` values `"live"`, `"advisory"`, `"simulated"`, and `"failed"`, all 10 required `preflight` keys, `build_info.{source_sha256,binary_sha256}` (`minLength: 1`), `sha256_nullable` (`^[0-9a-f]{64}$` on `git_diff_sha256`/`timer_sha256`/`real_sha256`/`twin_sha256`), `aa_comparison`/`variant_comparison` (`PASS_DETERMINISTIC_DOMINANCE`, `FAIL_AA_DRIFT`, `FAIL_REGRESSION`, `FAIL_PARITY`, `FAIL_MULTIPLEXED_PMU`), `exact_permutation`, and nullable paired-differential fields (`aa_control_arm`, `intended_start_latencies`). The `validateSemantic` and `validate_semantic` validators and lakehouse ingestion enforce cross-field promotion and ingestion invariants. These include rejection of `mode != "live"` (`"simulated"`, `"failed"`, `"advisory"`) under default `requireLive = true`, blocking `PASS_*` on non-live/multiplexed-PMU/failed-parity runs, and enforcing Regime A (`reps >= 3`) / Regime B (`reps >= 5`), `raw_values.length == reps`, `net_values == raw - twin`, `cmpName in arms`, `comp_slot_set == baseline_slot_set`, and `ci[0] <= ci[1]`.
4. **`eval-receipt.v1.json`**: Unified `{ schema: "eval-receipt-v1", receipt_id, kind, status, passed, created_at, provenance, artifacts[] }` envelope (+ optional `reason`, `subject`, `axioms`, `gates`, `audit_binding`, `stages`, `replay_report`). `export-manifest` vectors include `provenance` (`git_sha`, `git_dirty`, `toolchain`, `env_fingerprint_sha256`) and `subject` (`manifest_sha256`, `provenance_sha256`) for `filab-doc-experiment` (`T13`) alignment.
5. **Digest Format**: `eval-receipt.v1.json`, `ledgerAuditEvent`, and `bench-report.v1.json` `sha256_nullable` fields (`git_diff_sha256`, `timer_sha256`, `real_sha256`, `twin_sha256`) pin raw lowercase 64-hex digests (`^[0-9a-f]{64}$`), while `bench-report.v1.json` `build_info.{source_sha256,binary_sha256}` require `minLength: 1`; all golden vectors emit lowercase 64-hex digests.
6. **Macaroon Caveat Compatibility (`ops` & `allow`)**: `macaroon-capability.v1.json` enforces `allow.value` as a JSON-encoded string of `[{op, path_prefix}]` and accepts `"ops"` as a string (comma-separated or JSON array string) for `@loomdb/contracts` and `oh-my-agents`. Producers targeting `pi-fleet` or `pi-review-kit` must avoid `"ops"` until those consumers add `"ops"` to `KNOWN_CAVEAT_TYPES`.
