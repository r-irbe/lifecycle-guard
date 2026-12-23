import copy
import hashlib
import hmac
import json
import math
import re
from datetime import datetime
from pathlib import Path

import pytest
from jsonschema import Draft7Validator, FormatChecker, ValidationError, validators

ROOT_DIR = Path(__file__).resolve().parent.parent
SCHEMAS_DIR = ROOT_DIR / "schemas"
VECTORS_DIR = ROOT_DIR / "vectors"

TRAVERSAL_RE = re.compile(r"(^|[\\/])\.\.([\\/]|$)|[\x00-\x1f\x7f]")
RFC3339_RE = re.compile(
    r"^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)\Z"
)

FORMAT_CHECKER = FormatChecker()


def _ecma_to_python_regex(pattern: str) -> str:
    out: list[str] = []
    escaped = False
    in_char_class = False
    just_opened_class = 0
    for ch in pattern:
        if escaped:
            out.append(ch)
            escaped = False
            just_opened_class = 0
        elif ch == "\\":
            out.append(ch)
            escaped = True
            just_opened_class = 0
        elif in_char_class:
            out.append(ch)
            if ch == "^" and just_opened_class == 1:
                just_opened_class = 2
            elif ch == "]" and just_opened_class > 0:
                just_opened_class = 0
            elif ch == "]":
                in_char_class = False
                just_opened_class = 0
            else:
                just_opened_class = 0
        else:
            if ch == "[":
                in_char_class = True
                just_opened_class = 1
                out.append(ch)
            elif ch == "$":
                out.append(r"\Z")
            else:
                out.append(ch)
    return "".join(out)


def ecma_pattern(validator, patrn, instance, schema):
    if validator.is_type(instance, "string") and not re.search(
        _ecma_to_python_regex(patrn), instance
    ):
        yield ValidationError(f"{instance!r} does not match {patrn!r}")


EcmaDraft7Validator = validators.extend(
    Draft7Validator,
    validators={"pattern": ecma_pattern},
)


@FORMAT_CHECKER.checks("date-time")
def check_rfc3339_datetime(value: object) -> bool:
    if not isinstance(value, str):
        return True
    if not RFC3339_RE.match(value):
        return False
    normalized = value[:-1] + "+00:00" if value.endswith(("Z", "z")) else value
    try:
        datetime.fromisoformat(normalized)
        return True
    except ValueError:
        return False


def contains_defs(node: object) -> bool:
    if isinstance(node, dict):
        if "$defs" in node:
            return True
        return any(contains_defs(v) for v in node.values())
    if isinstance(node, list):
        return any(contains_defs(item) for item in node)
    return False


def load_json(path: Path) -> object:
    return json.loads(path.read_text(encoding="utf-8"))


def validate_semantic(schema_name: str, doc: dict, *, require_live: bool = True) -> list[str]:
    errors: list[str] = []
    if schema_name == "workspace-lease.v1":
        if "expiresAtMs" in doc and doc["expiresAtMs"] != doc["acquiredAtMs"] + doc["durationMs"]:
            errors.append("expiresAtMs must equal acquiredAtMs + durationMs")
    elif schema_name == "host-resource-lease.v1":
        if "expiresAtMs" in doc and doc["expiresAtMs"] != doc["acquiredAtMs"] + doc["durationMs"]:
            errors.append("expiresAtMs must equal acquiredAtMs + durationMs")
        gate = doc.get("gate")
        if (
            isinstance(gate, dict)
            and "memFloorGb" in gate
            and "memResumeGb" in gate
            and gate["memResumeGb"] < gate["memFloorGb"]
        ):
            errors.append("gate.memResumeGb must be >= gate.memFloorGb")
    elif schema_name == "macaroon-capability.v1":
        for caveat in doc["caveats"]:
            if caveat["type"] == "allow":
                try:
                    parsed = json.loads(caveat["value"])
                except json.JSONDecodeError:
                    errors.append("allow caveat value must be valid JSON")
                    continue
                if not isinstance(parsed, list) or len(parsed) == 0:
                    errors.append("allow caveat JSON must be a non-empty array")
                    continue
                for entry in parsed:
                    if (
                        not isinstance(entry, dict)
                        or not isinstance(entry.get("op"), str)
                        or not entry["op"]
                        or not isinstance(entry.get("path_prefix"), str)
                        or not entry["path_prefix"]
                    ):
                        errors.append("allow caveat entries must have non-empty op and path_prefix")
                    elif TRAVERSAL_RE.search(entry["path_prefix"]):
                        errors.append(
                            f"allow caveat path_prefix contains '..' traversal: {entry['path_prefix']}"
                        )
    elif schema_name in ("bench-report.v1", "bench-report.v2"):
        if schema_name == "bench-report.v2":
            evidence = doc["evidence"]
            capture = evidence.get("sair_capture")
            if capture is not None and evidence["source"]["sha256"] != capture["report_sha256"]:
                errors.append("evidence.sair_capture.report_sha256 must equal evidence.source.sha256")
        mode = doc["provenance"]["mode"]
        if require_live and mode != "live":
            errors.append(f"provenance.mode must be 'live' when require_live=True (got {mode!r})")
        policy = doc["execution_policy"]
        if policy["regime"] == "deterministic_pmu_r3" and policy["reps"] < 3:
            errors.append(
                f"deterministic_pmu_r3 requires reps >= 3 (got {policy['reps']})"
            )
        if policy["regime"] == "stochastic_wall_r5" and policy["reps"] < 5:
            errors.append(
                f"stochastic_wall_r5 requires reps >= 5 (got {policy['reps']})"
            )
        has_comparisons = len(doc["comparisons_vs_baseline"]) > 0
        aa_arm = policy["aa_control_arm"]
        if (aa_arm is not None and aa_arm not in doc["arms"]) or (
            (mode == "live" or has_comparisons)
            and (not isinstance(aa_arm, str) or aa_arm not in doc["arms"])
        ):
            errors.append(f"aa_control_arm '{aa_arm}' not present in arms")
        if (mode == "live" or has_comparisons) and "baseline" not in doc["arms"]:
            errors.append("bench-report with live mode or comparisons must include 'baseline' arm")
        arm_slot_ids: dict[str, set[str]] = {}
        arm_mux_slots: dict[str, set[str]] = {}
        arm_parity_failed: dict[str, bool] = {}
        for arm_name, arm in doc["arms"].items():
            arm_parity_failed[arm_name] = arm["parity"]["passed"] is False
            mux_slots: set[str] = set()
            seen_slots: set[str] = set()
            for slot in arm["slots"]:
                sid = slot["slot_id"]
                if sid in seen_slots:
                    errors.append(f"arm '{arm_name}' duplicate slot_id '{sid}'")
                seen_slots.add(sid)
                samples = slot["samples"]
                stats = slot["stats"]
                raw = samples["raw_values"]
                twin = samples["twin_values"]
                net = samples["net_values"]
                if len(raw) != policy["reps"]:
                    errors.append(
                        f"arm '{arm_name}' slot '{sid}' raw_values length {len(raw)} != reps {policy['reps']}"
                    )
                if len(net) != policy["reps"]:
                    errors.append(
                        f"arm '{arm_name}' slot '{sid}' net_values length {len(net)} != reps {policy['reps']}"
                    )
                if len(net) != len(raw):
                    errors.append(f"arm '{arm_name}' slot '{sid}' net_values length mismatch")
                if policy["paired_differential"]:
                    if len(twin) != len(raw):
                        errors.append(
                            f"arm '{arm_name}' slot '{sid}' paired twin_values length mismatch"
                        )
                    elif len(net) == len(raw):
                        for idx, (r_val, t_val, n_val) in enumerate(zip(raw, twin, net)):
                            if not (
                                math.isfinite(r_val)
                                and math.isfinite(t_val)
                                and math.isfinite(n_val)
                            ):
                                errors.append(
                                    f"arm '{arm_name}' slot '{sid}' non-finite sample at index {idx}"
                                )
                                break
                            expected = float(r_val) - float(t_val)
                            tol = 1e-9 * max(1.0, abs(float(r_val)), abs(float(t_val)))
                            if abs(float(n_val) - expected) > tol:
                                errors.append(
                                    f"arm '{arm_name}' slot '{sid}' net_values[{idx}]={n_val} != raw - twin ({expected})"
                                )
                                break
                    if (
                        stats["min_real"] is None
                        or stats["min_twin"] is None
                        or stats["paired_min_net"] is None
                    ):
                        errors.append(
                            f"arm '{arm_name}' slot '{sid}' paired min_real/min_twin/paired_min_net required"
                        )
                else:
                    if len(twin) != 0:
                        errors.append(
                            f"arm '{arm_name}' slot '{sid}' non-paired twin_values must be empty"
                        )
                    if len(net) == len(raw):
                        for idx, (r_val, n_val) in enumerate(zip(raw, net)):
                            if not (math.isfinite(r_val) and math.isfinite(n_val)):
                                errors.append(
                                    f"arm '{arm_name}' slot '{sid}' non-finite sample at index {idx}"
                                )
                                break
                            tol = 1e-9 * max(1.0, abs(float(r_val)))
                            if abs(float(n_val) - float(r_val)) > tol:
                                errors.append(
                                    f"arm '{arm_name}' slot '{sid}' net_values[{idx}]={n_val} != raw_values[{idx}] ({r_val})"
                                )
                                break
                    if (
                        stats["min_real"] is not None
                        or stats["min_twin"] is not None
                        or stats["paired_min_net"] is not None
                    ):
                        errors.append(
                            f"arm '{arm_name}' slot '{sid}' non-paired min_real/min_twin/paired_min_net must be null"
                        )
                ci_med = stats.get("ci95_median")
                if ci_med is not None and ci_med[0] > ci_med[1]:
                    errors.append(
                        f"arm '{arm_name}' slot '{sid}' stats.ci95_median lower > upper"
                    )
                pmu = slot["pmu"]
                slot_mux = pmu["multiplexed"] is True
                if pmu["perf_available"] is True:
                    te = pmu.get("time_enabled_ns")
                    tr = pmu.get("time_running_ns")
                    if isinstance(te, int) and not isinstance(te, bool) and (
                        te == 0 or (isinstance(tr, int) and not isinstance(tr, bool) and tr < te)
                    ):
                        slot_mux = True
                        if pmu["multiplexed"] is False:
                            errors.append(
                                f"arm '{arm_name}' slot '{sid}' pmu.multiplexed must be true when perf_available and time_running_ns < time_enabled_ns or time_enabled_ns == 0"
                            )
                if slot_mux:
                    mux_slots.add(sid)
            arm_slot_ids[arm_name] = seen_slots
            arm_mux_slots[arm_name] = mux_slots
        pass_verdicts = {
            "PASS_SIGNIFICANT_IMPROVEMENT",
            "PASS_DETERMINISTIC_DOMINANCE",
            "PASS_AA_ANCHOR",
        }
        baseline_slots = arm_slot_ids.get("baseline", set())
        baseline_mux = arm_mux_slots.get("baseline", set())
        baseline_parity_failed = arm_parity_failed.get("baseline", False)
        for cmp_name, cmp in doc["comparisons_vs_baseline"].items():
            expects_aa = cmp_name == aa_arm
            if ("aa_noise_floor_pct" in cmp) != expects_aa:
                role = "A/A" if expects_aa else "a variant"
                errors.append(
                    f"comparison '{cmp_name}' must be {role} for aa_control_arm '{aa_arm}'"
                )
            if cmp_name not in doc["arms"]:
                errors.append(f"comparison '{cmp_name}' not present in arms")
            elif baseline_slots and arm_slot_ids[cmp_name] != baseline_slots:
                errors.append(
                    f"comparison arm '{cmp_name}' slot_ids {sorted(arm_slot_ids[cmp_name])} != baseline {sorted(baseline_slots)}"
                )
            ci_diff = cmp.get("ci95_diff_pct")
            if ci_diff is not None and ci_diff[0] > ci_diff[1]:
                errors.append(f"comparison '{cmp_name}' ci95_diff_pct lower > upper")
            combined_mux = baseline_mux | arm_mux_slots.get(cmp_name, set())
            parity_failed = baseline_parity_failed or arm_parity_failed.get(cmp_name, False)
            if mode != "live" and cmp["verdict"] in pass_verdicts:
                errors.append(
                    f"non-live comparison '{cmp_name}' cannot hold passing verdict '{cmp['verdict']}'"
                )
            if combined_mux and cmp["verdict"] in pass_verdicts:
                errors.append(
                    f"multiplexed PMU on comparison '{cmp_name}' blocks passing verdict '{cmp['verdict']}'"
                )
            if parity_failed and cmp["verdict"] in pass_verdicts:
                errors.append(
                    f"failed parity on comparison '{cmp_name}' blocks passing verdict '{cmp['verdict']}'"
                )
            per_slot = cmp.get("per_slot")
            if isinstance(per_slot, list):
                per_slot_ids: set[str] = set()
                for ps in per_slot:
                    if not isinstance(ps, dict):
                        continue
                    ps_sid = ps.get("slot_id")
                    if isinstance(ps_sid, str):
                        per_slot_ids.add(ps_sid)
                    ps_ci = ps.get("ci95_diff_pct")
                    if ps_ci is not None and ps_ci[0] > ps_ci[1]:
                        errors.append(
                            f"comparison '{cmp_name}' slot '{ps_sid}' ci95_diff_pct lower > upper"
                        )
                    if isinstance(ps.get("verdict"), str) and ps["verdict"] in pass_verdicts:
                        if mode != "live":
                            errors.append(
                                f"non-live comparison '{cmp_name}' slot '{ps_sid}' cannot hold passing verdict '{ps['verdict']}'"
                            )
                        if ps_sid in combined_mux:
                            errors.append(
                                f"multiplexed PMU on comparison '{cmp_name}' slot '{ps_sid}' blocks passing verdict '{ps['verdict']}'"
                            )
                        if parity_failed:
                            errors.append(
                                f"failed parity on comparison '{cmp_name}' slot '{ps_sid}' blocks passing verdict '{ps['verdict']}'"
                            )
                if baseline_slots and per_slot_ids != baseline_slots:
                    errors.append(
                        f"comparison '{cmp_name}' per_slot slot_ids {sorted(per_slot_ids)} != baseline {sorted(baseline_slots)}"
                    )
    elif schema_name == "eval-receipt.v1":
        passing_statuses = ("passed", "accepted", "verified", "unsealed")
        if doc["passed"] and doc["status"] not in passing_statuses:
            errors.append(f"passed=True incompatible with status='{doc['status']}'")
        if not doc["passed"] and doc["status"] in passing_statuses:
            errors.append(f"passed=False incompatible with status='{doc['status']}'")
        if doc["passed"] and isinstance(doc.get("stages"), dict):
            for stage_name, stage in doc["stages"].items():
                if isinstance(stage, dict) and stage.get("passed") is False:
                    errors.append(f"passed=True incompatible with failed stage '{stage_name}'")
        replay_report = doc.get("replay_report")
        if doc["passed"] and isinstance(replay_report, dict) and replay_report.get("passed") is False:
            errors.append("passed=True incompatible with replay_report.passed=False")
        axioms = doc.get("axioms")
        if axioms is not None:
            allowed = set(axioms["allowed"])
            disallowed_observed = [a for a in axioms["observed"] if a not in allowed]
            if axioms["disallowed_count"] < len(disallowed_observed):
                errors.append("disallowed_count smaller than observed disallowed axioms")
            if doc["passed"] and (axioms["sorry_count"] > 0 or axioms["disallowed_count"] > 0):
                errors.append("passed=True incompatible with non-zero sorry_count or disallowed_count")
    return errors


SCHEMA_PATHS = sorted(SCHEMAS_DIR.glob("*.json"))


def test_all_schemas_valid_draft7():
    assert len(SCHEMA_PATHS) == 14
    for schema_path in SCHEMA_PATHS:
        schema = load_json(schema_path)
        assert schema["$schema"] == "http://json-schema.org/draft-07/schema#"
        assert schema["$id"].startswith("https://github.com/r-irbe/lifecycle-guard/schemas/")
        assert not contains_defs(schema), f"$defs found in {schema_path.name}"
        EcmaDraft7Validator.check_schema(schema)


def test_policy_schema_matches_sdlc_policy():
    policy_bytes = (SCHEMAS_DIR / "policy.schema.json").read_bytes()
    sdlc_bytes = (SCHEMAS_DIR / "sdlc-policy.v1.json").read_bytes()
    assert policy_bytes == sdlc_bytes


@pytest.mark.parametrize("schema_path", SCHEMA_PATHS, ids=lambda p: p.name)
def test_schema_vectors(schema_path: Path):
    schema_name = schema_path.stem
    schema = load_json(schema_path)
    validator = EcmaDraft7Validator(schema, format_checker=FORMAT_CHECKER)
    vector_root = VECTORS_DIR / schema_name

    valid_files = sorted((vector_root / "valid").glob("*.json"))
    assert len(valid_files) >= 1, f"missing valid vectors for {schema_name}"
    for vf in valid_files:
        doc = load_json(vf)
        schema_errors = list(validator.iter_errors(doc))
        assert schema_errors == [], f"{vf}: {schema_errors}"
        req_live = not (
            schema_name in ("bench-report.v1", "bench-report.v2")
            and isinstance(doc.get("provenance"), dict)
            and doc["provenance"].get("mode") in ("advisory", "failed")
        )
        sem_errors = validate_semantic(schema_name, doc, require_live=req_live)
        assert sem_errors == [], f"{vf} semantic errors: {sem_errors}"

    invalid_dir = vector_root / "invalid"
    if invalid_dir.exists():
        for inf in sorted(invalid_dir.glob("*.json")):
            doc = load_json(inf)
            schema_errors = list(validator.iter_errors(doc))
            assert len(schema_errors) > 0, f"{inf} unexpectedly passed schema validation"

    sem_invalid_dir = vector_root / "semantic-invalid"
    if sem_invalid_dir.exists():
        for sf in sorted(sem_invalid_dir.glob("*.json")):
            doc = load_json(sf)
            schema_errors = list(validator.iter_errors(doc))
            assert schema_errors == [], f"{sf} expected to pass schema validation: {schema_errors}"
            sem_errors = validate_semantic(schema_name, doc)
            assert len(sem_errors) > 0, f"{sf} unexpectedly passed semantic validation"


def test_bench_report_v2_preserves_v1_fields_and_rejects_invalid_evidence():
    v1 = load_json(SCHEMAS_DIR / "bench-report.v1.json")
    v2 = load_json(SCHEMAS_DIR / "bench-report.v2.json")
    assert {k: v for k, v in v2["properties"].items() if k != "evidence" and k != "schema"} == {
        k: v for k, v in v1["properties"].items() if k != "schema"
    }
    assert {k: v for k, v in v2["definitions"].items() if k not in {"benchmark_evidence", "evidence_sha256"}} == v1["definitions"]
    assert v2["required"] == [*v1["required"], "evidence"]
    validate = EcmaDraft7Validator(v2, format_checker=FORMAT_CHECKER)
    imported = load_json(VECTORS_DIR / "bench-report.v2" / "valid" / "sair-import.json")
    runner = load_json(VECTORS_DIR / "bench-report.v2" / "valid" / "benchlab-runner.json")
    without_evidence = {k: v for k, v in imported.items() if k != "evidence"}
    evidence = imported["evidence"]
    bare_import = {"origin": "import", "source": evidence["source"]}
    assert validate.is_valid({**imported, "evidence": bare_import})
    for invalid in (
        without_evidence,
        {**imported, "schema": "bench-report-v1"},
        {**imported, "evidence": {"origin": "import"}},
        {**imported, "evidence": {**evidence, "promotion_eligible": True}},
        {**imported, "evidence": {**evidence, "source": {**evidence["source"], "format": "other"}}},
        {**imported, "evidence": {**bare_import, "source": {**evidence["source"], "sha256": "a" * 64 + "\n"}}},
        {**runner, "evidence": {**runner["evidence"], "source": evidence["source"]}},
        {**runner, "evidence": {**runner["evidence"], "sair_capture": evidence["sair_capture"]}},
    ):
        assert not validate.is_valid(invalid)
    tampered = copy.deepcopy(imported)
    tampered["evidence"]["sair_capture"]["report_sha256"] = "c" * 64
    assert validate.is_valid(tampered)
    assert validate_semantic("bench-report.v2", tampered, require_live=False) == [
        "evidence.sair_capture.report_sha256 must equal evidence.source.sha256"
    ]


def test_bench_report_binds_aa_contrast_to_configured_control_arm():
    schema = load_json(SCHEMAS_DIR / "bench-report.v1.json")
    validator = EcmaDraft7Validator(schema, format_checker=FORMAT_CHECKER)
    report = load_json(VECTORS_DIR / "bench-report.v1" / "valid" / "benchlab-named-aa-control.json")
    contrasts = report["comparisons_vs_baseline"]
    validator.validate(report)
    assert validate_semantic("bench-report.v1", report) == []

    for arm, wrong_type in (
        ("variant_1", contrasts["control_replay"]),
        ("control_replay", contrasts["variant_1"]),
    ):
        wrong_role = copy.deepcopy(report)
        wrong_role["comparisons_vs_baseline"][arm] = wrong_type
        validator.validate(wrong_role)
        errors = validate_semantic("bench-report.v1", wrong_role)
        assert any(arm in error and "aa_control_arm" in error for error in errors)

    incomplete_variant = copy.deepcopy(report)
    del incomplete_variant["comparisons_vs_baseline"]["variant_1"]["ci95_diff_pct"]
    assert not validator.is_valid(incomplete_variant)
    mixed_control = copy.deepcopy(report)
    mixed_control["comparisons_vs_baseline"]["control_replay"]["ci95_diff_pct"] = [0, 0]
    assert not validator.is_valid(mixed_control)


def test_workspace_lease_minimal_parity_with_lease_v1():
    lease_schema = load_json(SCHEMAS_DIR / "lease.v1.json")
    minimal = load_json(VECTORS_DIR / "workspace-lease.v1" / "valid" / "minimal-lease-parity.json")
    EcmaDraft7Validator(lease_schema, format_checker=FORMAT_CHECKER).validate(minimal)


def test_macaroon_hmac_vector_cryptography():
    token = load_json(
        VECTORS_DIR / "macaroon-capability.v1" / "valid" / "pi-fleet-criteria-token.json"
    )
    key = bytes.fromhex("99ad87418f01f079a1f799afcee0af91efbaee29e71811e839230c5a2985a142")
    sig = hmac.new(
        key, f"{token['token_id']}:{token['location']}".encode("utf-8"), hashlib.sha256
    ).digest()
    for caveat in token["caveats"]:
        sig = hmac.new(
            sig, f"{caveat['type']}={caveat['value']}".encode("utf-8"), hashlib.sha256
        ).digest()
    assert sig.hex() == token["signature"]


def test_audit_event_hash_chaining():
    audit_dir = VECTORS_DIR / "audit-event.v1" / "valid"
    e1 = load_json(audit_dir / "ledger-genesis-guard-decision.json")
    e2 = load_json(audit_dir / "ledger-coi-access.json")
    assert e1["prev"] == "GENESIS"
    e1_body = {k: e1[k] for k in ("seq", "ts", "type", "payload", "prev")}
    h1 = hashlib.sha256(
        json.dumps(e1_body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    ).hexdigest()
    assert h1 == e1["hash"]
    assert e2["prev"] == e1["hash"]
    e2_body = {k: e2[k] for k in ("seq", "ts", "type", "payload", "prev")}
    h2 = hashlib.sha256(
        json.dumps(e2_body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    ).hexdigest()
    assert h2 == e2["hash"]

    g0 = load_json(audit_dir / "guard-audit-entry-genesis.json")
    assert g0["prev"] == "0" * 64
    assert "schema" not in g0
    g_body = {k: v for k, v in g0.items() if k != "hash"}
    g_hash = hashlib.sha256(
        json.dumps(g_body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    ).hexdigest()
    assert g_hash == g0["hash"]


def test_ecma_pattern_trailing_newline_parity():
    assert _ecma_to_python_regex(r"^[0-9a-f]{64}$") == r"^[0-9a-f]{64}\Z"
    assert _ecma_to_python_regex(r"^[$]$") == r"^[$]\Z"
    assert _ecma_to_python_regex(r"^\$$") == r"^\$\Z"
    assert _ecma_to_python_regex(r"^[^]$]$") == r"^[^]$]\Z"
    assert _ecma_to_python_regex(r"^[]$]$") == r"^[]$]\Z"

    schema = load_json(SCHEMAS_DIR / "bench-report.v1.json")
    validator = EcmaDraft7Validator(schema, format_checker=FORMAT_CHECKER)
    base = load_json(VECTORS_DIR / "bench-report.v1" / "valid" / "benchlab-paired-pmu-r3.json")

    trailing_nl = copy.deepcopy(base)
    trailing_nl["arms"]["baseline"]["slots"][0]["samples"]["real_sha256"] = ("6" * 64) + "\n"
    assert len(list(validator.iter_errors(trailing_nl))) > 0


def test_bench_report_semantic_guards():
    schema = load_json(SCHEMAS_DIR / "bench-report.v1.json")
    validator = EcmaDraft7Validator(schema, format_checker=FORMAT_CHECKER)
    base = load_json(VECTORS_DIR / "bench-report.v1" / "valid" / "benchlab-paired-pmu-r3.json")
    advisory = load_json(
        VECTORS_DIR / "bench-report.v1" / "valid" / "advisory-mode-no-comparisons.json"
    )
    stochastic = load_json(
        VECTORS_DIR / "bench-report.v1" / "valid" / "regime-b-stochastic-wall-r5.json"
    )

    # advisory-mode-no-comparisons passes require_live=False and fails default require_live=True
    assert list(validator.iter_errors(advisory)) == []
    assert validate_semantic("bench-report.v1", advisory, require_live=False) == []
    assert len(validate_semantic("bench-report.v1", advisory)) > 0

    # Non-live modes without PASS_* pass require_live=False and fail require_live=True
    for mode in ("advisory", "failed", "simulated"):
        non_live_ok = copy.deepcopy(advisory)
        non_live_ok["provenance"]["mode"] = mode
        assert validate_semantic("bench-report.v1", non_live_ok, require_live=False) == []
        assert len(validate_semantic("bench-report.v1", non_live_ok, require_live=True)) > 0

        non_live_pass = copy.deepcopy(base)
        non_live_pass["provenance"]["mode"] = mode
        assert list(validator.iter_errors(non_live_pass)) == []
        assert len(validate_semantic("bench-report.v1", non_live_pass, require_live=False)) > 0

    null_aa_live = copy.deepcopy(base)
    null_aa_live["execution_policy"]["aa_control_arm"] = None
    assert list(validator.iter_errors(null_aa_live)) == []
    assert len(validate_semantic("bench-report.v1", null_aa_live)) > 0

    mux_false = copy.deepcopy(base)
    mux_false["arms"]["variant_1"]["slots"][0]["pmu"]["time_running_ns"] = 14000
    assert list(validator.iter_errors(mux_false)) == []
    assert len(validate_semantic("bench-report.v1", mux_false)) > 0

    mux_true = copy.deepcopy(base)
    mux_true["arms"]["variant_1"]["slots"][0]["pmu"]["multiplexed"] = True
    assert list(validator.iter_errors(mux_true)) == []
    assert len(validate_semantic("bench-report.v1", mux_true)) > 0

    failed_parity = copy.deepcopy(base)
    failed_parity["arms"]["variant_1"]["parity"]["passed"] = False
    assert list(validator.iter_errors(failed_parity)) == []
    assert len(validate_semantic("bench-report.v1", failed_parity)) > 0

    # Regime A/B reps enforced regardless of require_live
    bad_reg_a = copy.deepcopy(advisory)
    bad_reg_a["execution_policy"]["regime"] = "deterministic_pmu_r3"
    bad_reg_a["execution_policy"]["reps"] = 2
    bad_reg_a["arms"]["baseline"]["slots"][0]["samples"]["raw_values"] = [100.0, 102.0]
    bad_reg_a["arms"]["baseline"]["slots"][0]["samples"]["net_values"] = [100.0, 102.0]
    assert len(validate_semantic("bench-report.v1", bad_reg_a, require_live=False)) > 0

    bad_reg_b = copy.deepcopy(advisory)
    bad_reg_b["execution_policy"]["reps"] = 4
    bad_reg_b["arms"]["baseline"]["slots"][0]["samples"]["raw_values"] = [100.0, 102.0, 101.0, 103.0]
    bad_reg_b["arms"]["baseline"]["slots"][0]["samples"]["net_values"] = [100.0, 102.0, 101.0, 103.0]
    assert len(validate_semantic("bench-report.v1", bad_reg_b, require_live=False)) > 0

    # raw_values.length > reps
    extra_raw = copy.deepcopy(base)
    extra_raw["arms"]["baseline"]["slots"][0]["samples"]["raw_values"].append(150000)
    extra_raw["arms"]["baseline"]["slots"][0]["samples"]["twin_values"].append(50000)
    extra_raw["arms"]["baseline"]["slots"][0]["samples"]["net_values"].append(100000)
    assert list(validator.iter_errors(extra_raw)) == []
    assert len(validate_semantic("bench-report.v1", extra_raw)) > 0

    # net_values != raw - twin (paired) and net_values != raw (unpaired)
    bad_net_paired = copy.deepcopy(base)
    bad_net_paired["arms"]["variant_1"]["slots"][0]["samples"]["net_values"][0] += 1
    assert list(validator.iter_errors(bad_net_paired)) == []
    assert len(validate_semantic("bench-report.v1", bad_net_paired)) > 0

    bad_net_unpaired = copy.deepcopy(advisory)
    bad_net_unpaired["arms"]["baseline"]["slots"][0]["samples"]["net_values"][0] += 1.0
    assert len(validate_semantic("bench-report.v1", bad_net_unpaired, require_live=False)) > 0

    # cmpName not in arms
    missing_cmp_arm = copy.deepcopy(base)
    missing_cmp_arm["comparisons_vs_baseline"]["ghost_arm"] = copy.deepcopy(
        missing_cmp_arm["comparisons_vs_baseline"]["variant_1"]
    )
    assert list(validator.iter_errors(missing_cmp_arm)) == []
    assert len(validate_semantic("bench-report.v1", missing_cmp_arm)) > 0

    # comp_slot_set != baseline_slot_set and per_slot slot mismatch
    arm_slot_mismatch = copy.deepcopy(base)
    arm_slot_mismatch["arms"]["variant_1"]["slots"][0]["slot_id"] = "n2048"
    assert len(validate_semantic("bench-report.v1", arm_slot_mismatch)) > 0

    per_slot_mismatch = copy.deepcopy(base)
    per_slot_mismatch["comparisons_vs_baseline"]["variant_1"]["per_slot"][0]["slot_id"] = "n2048"
    assert len(validate_semantic("bench-report.v1", per_slot_mismatch)) > 0

    aa_per_slot_mismatch = copy.deepcopy(base)
    aa_per_slot_mismatch["comparisons_vs_baseline"]["baseline_aa"]["per_slot"][0]["slot_id"] = "n2048"
    assert len(validate_semantic("bench-report.v1", aa_per_slot_mismatch)) > 0

    # duplicate slot_id within arm
    dup_slot = copy.deepcopy(base)
    dup_slot["arms"]["baseline"]["slots"].append(copy.deepcopy(dup_slot["arms"]["baseline"]["slots"][0]))
    assert list(validator.iter_errors(dup_slot)) == []
    assert len(validate_semantic("bench-report.v1", dup_slot)) > 0

    # ci95[0] > ci95[1] on stats, comparison, and per_slot
    bad_ci_stats = copy.deepcopy(stochastic)
    bad_ci_stats["arms"]["baseline"]["slots"][0]["stats"]["ci95_median"] = [2600.0, 2500.0]
    assert list(validator.iter_errors(bad_ci_stats)) == []
    assert len(validate_semantic("bench-report.v1", bad_ci_stats)) > 0

    bad_ci_cmp = copy.deepcopy(stochastic)
    bad_ci_cmp["comparisons_vs_baseline"]["variant_1"]["ci95_diff_pct"] = [5.0, 1.0]
    assert list(validator.iter_errors(bad_ci_cmp)) == []
    assert len(validate_semantic("bench-report.v1", bad_ci_cmp)) > 0

    bad_ci_ps = copy.deepcopy(stochastic)
    bad_ci_ps["comparisons_vs_baseline"]["variant_1"]["per_slot"][0]["ci95_diff_pct"] = [7.0, 6.0]
    assert list(validator.iter_errors(bad_ci_ps)) == []
    assert len(validate_semantic("bench-report.v1", bad_ci_ps)) > 0
