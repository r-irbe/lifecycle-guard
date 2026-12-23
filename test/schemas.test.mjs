import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const schemasDir = path.join(rootDir, "schemas");
const vectorsDir = path.join(rootDir, "vectors");

const KNOWN_KEYWORDS = new Set([
  "$schema",
  "$id",
  "$comment",
  "$ref",
  "title",
  "description",
  "definitions",
  "type",
  "const",
  "enum",
  "required",
  "properties",
  "minProperties",
  "additionalProperties",
  "items",
  "minItems",
  "maxItems",
  "minimum",
  "exclusiveMinimum",
  "maximum",
  "minLength",
  "pattern",
  "format",
  "oneOf",
  "anyOf",
  "allOf",
  "not"
]);

function decodePointerSegment(seg) {
  return seg.replace(/~1/g, "/").replace(/~0/g, "~");
}

function resolveRef(rootSchema, ref) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) {
    throw new Error(`Unsupported $ref: ${ref}`);
  }
  const parts = ref.slice(2).split("/").map(decodePointerSegment);
  let cur = rootSchema;
  for (const part of parts) {
    if (cur === null || typeof cur !== "object" || !(part in cur)) {
      throw new Error(`Unresolved $ref ${ref} at segment ${part}`);
    }
    cur = cur[part];
  }
  return cur;
}

function assertValidSchemaTree(node, rootSchema, loc = "#") {
  if (typeof node === "boolean") return;
  if (node === null || typeof node !== "object" || Array.isArray(node)) {
    throw new Error(`Invalid schema node at ${loc}`);
  }
  for (const key of Object.keys(node)) {
    if (key === "$defs") {
      throw new Error(`Forbidden Draft 2020-12 keyword '$defs' at ${loc}`);
    }
    if (!KNOWN_KEYWORDS.has(key)) {
      throw new Error(`Unknown/unhandled Draft-07 keyword '${key}' at ${loc}`);
    }
  }
  if ("$ref" in node) {
    resolveRef(rootSchema, node.$ref);
  }
  if ("definitions" in node) {
    assert.equal(typeof node.definitions, "object");
    for (const [k, sub] of Object.entries(node.definitions)) {
      assertValidSchemaTree(sub, rootSchema, `${loc}/definitions/${k}`);
    }
  }
  if ("properties" in node) {
    assert.equal(typeof node.properties, "object");
    for (const [k, sub] of Object.entries(node.properties)) {
      assertValidSchemaTree(sub, rootSchema, `${loc}/properties/${k}`);
    }
  }
  if ("additionalProperties" in node) {
    if (
      node.additionalProperties !== null &&
      typeof node.additionalProperties === "object" &&
      !Array.isArray(node.additionalProperties)
    ) {
      assertValidSchemaTree(node.additionalProperties, rootSchema, `${loc}/additionalProperties`);
    } else if (typeof node.additionalProperties !== "boolean") {
      throw new Error(`Invalid additionalProperties at ${loc}`);
    }
  }
  if ("items" in node) {
    if (Array.isArray(node.items)) {
      throw new Error(`Tuple 'items' array not supported at ${loc}`);
    }
    assertValidSchemaTree(node.items, rootSchema, `${loc}/items`);
  }
  for (const comb of ["oneOf", "anyOf", "allOf"]) {
    if (comb in node) {
      assert.ok(Array.isArray(node[comb]), `${comb} must be an array at ${loc}`);
      node[comb].forEach((sub, idx) =>
        assertValidSchemaTree(sub, rootSchema, `${loc}/${comb}/${idx}`)
      );
    }
  }
  if ("not" in node) {
    assertValidSchemaTree(node.not, rootSchema, `${loc}/not`);
  }
}

function getJsonType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isFinite(value) ? "number" : "invalid";
  return typeof value;
}

function matchesType(value, expectedType) {
  const actual = getJsonType(value);
  if (expectedType === "integer") {
    return typeof value === "number" && Number.isInteger(value);
  }
  if (expectedType === "number") {
    return typeof value === "number" && Number.isFinite(value);
  }
  return actual === expectedType;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === "object") {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

function isValidRfc3339DateTime(value) {
  const re = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
  const m = re.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 60) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return false;
  return !Number.isNaN(Date.parse(value));
}

function validateNode(schema, rootSchema, value, instancePath = "$") {
  const errors = [];
  if (schema === true) return errors;
  if (schema === false) {
    errors.push(`${instancePath}: disallowed by false schema`);
    return errors;
  }

  if ("$ref" in schema) {
    const target = resolveRef(rootSchema, schema.$ref);
    errors.push(...validateNode(target, rootSchema, value, instancePath));
  }

  if ("type" in schema) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => matchesType(value, t))) {
      errors.push(`${instancePath}: expected type ${allowed.join("|")}, got ${getJsonType(value)}`);
      return errors;
    }
  }

  if ("const" in schema && !deepEqual(value, schema.const)) {
    errors.push(`${instancePath}: expected const ${JSON.stringify(schema.const)}`);
  }

  if ("enum" in schema && !schema.enum.some((item) => deepEqual(value, item))) {
    errors.push(`${instancePath}: value not in enum ${JSON.stringify(schema.enum)}`);
  }

  if (typeof value === "string") {
    if ("minLength" in schema && [...value].length < schema.minLength) {
      errors.push(`${instancePath}: length < minLength ${schema.minLength}`);
    }
    if ("pattern" in schema) {
      const re = new RegExp(schema.pattern);
      if (!re.test(value)) {
        errors.push(`${instancePath}: does not match pattern ${schema.pattern}`);
      }
    }
    if ("format" in schema) {
      if (schema.format === "date-time" && !isValidRfc3339DateTime(value)) {
        errors.push(`${instancePath}: invalid date-time '${value}'`);
      } else if (schema.format !== "date-time") {
        errors.push(`${instancePath}: unsupported format '${schema.format}'`);
      }
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if ("minimum" in schema && value < schema.minimum) {
      errors.push(`${instancePath}: ${value} < minimum ${schema.minimum}`);
    }
    if ("exclusiveMinimum" in schema && value <= schema.exclusiveMinimum) {
      errors.push(`${instancePath}: ${value} <= exclusiveMinimum ${schema.exclusiveMinimum}`);
    }
    if ("maximum" in schema && value > schema.maximum) {
      errors.push(`${instancePath}: ${value} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if ("minItems" in schema && value.length < schema.minItems) {
      errors.push(`${instancePath}: array length ${value.length} < minItems ${schema.minItems}`);
    }
    if ("maxItems" in schema && value.length > schema.maxItems) {
      errors.push(`${instancePath}: array length ${value.length} > maxItems ${schema.maxItems}`);
    }
    if ("items" in schema) {
      value.forEach((item, idx) => {
        errors.push(...validateNode(schema.items, rootSchema, item, `${instancePath}[${idx}]`));
      });
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if ("minProperties" in schema && keys.length < schema.minProperties) {
      errors.push(`${instancePath}: property count ${keys.length} < minProperties ${schema.minProperties}`);
    }
    if ("required" in schema) {
      for (const req of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, req)) {
          errors.push(`${instancePath}: missing required property '${req}'`);
        }
      }
    }
    const props = schema.properties ?? {};
    for (const [k, subSchema] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(value, k)) {
        errors.push(...validateNode(subSchema, rootSchema, value[k], `${instancePath}.${k}`));
      }
    }
    if ("additionalProperties" in schema) {
      for (const k of keys) {
        if (!Object.prototype.hasOwnProperty.call(props, k)) {
          if (schema.additionalProperties === false) {
            errors.push(`${instancePath}: additional property '${k}' is not allowed`);
          } else if (
            schema.additionalProperties !== null &&
            typeof schema.additionalProperties === "object" &&
            !Array.isArray(schema.additionalProperties)
          ) {
            errors.push(
              ...validateNode(schema.additionalProperties, rootSchema, value[k], `${instancePath}.${k}`)
            );
          }
        }
      }
    }
  }

  if ("allOf" in schema) {
    for (const sub of schema.allOf) {
      errors.push(...validateNode(sub, rootSchema, value, instancePath));
    }
  }
  if ("anyOf" in schema) {
    const anyPassed = schema.anyOf.some(
      (sub) => validateNode(sub, rootSchema, value, instancePath).length === 0
    );
    if (!anyPassed) {
      errors.push(`${instancePath}: matched none of anyOf branches`);
    }
  }
  if ("oneOf" in schema) {
    const matches = schema.oneOf.filter(
      (sub) => validateNode(sub, rootSchema, value, instancePath).length === 0
    ).length;
    if (matches !== 1) {
      errors.push(`${instancePath}: expected exactly 1 oneOf match, got ${matches}`);
    }
  }
  if ("not" in schema) {
    const subErrors = validateNode(schema.not, rootSchema, value, instancePath);
    if (subErrors.length === 0) {
      errors.push(`${instancePath}: matched forbidden 'not' subschema`);
    }
  }

  return errors;
}

function validateSchema(schema, doc) {
  return validateNode(schema, schema, doc, "$");
}

function setsEqual(a, b) {
  return a.size === b.size && [...a].every((item) => b.has(item));
}

function validateSemantic(schemaName, doc, { requireLive = true } = {}) {
  const errors = [];
  if (schemaName === "workspace-lease.v1") {
    if (
      doc.expiresAtMs !== undefined &&
      doc.expiresAtMs !== doc.acquiredAtMs + doc.durationMs
    ) {
      errors.push("expiresAtMs must equal acquiredAtMs + durationMs");
    }
  } else if (schemaName === "host-resource-lease.v1") {
    if (
      doc.expiresAtMs !== undefined &&
      doc.expiresAtMs !== doc.acquiredAtMs + doc.durationMs
    ) {
      errors.push("expiresAtMs must equal acquiredAtMs + durationMs");
    }
    if (
      doc.gate &&
      doc.gate.memFloorGb !== undefined &&
      doc.gate.memResumeGb !== undefined &&
      doc.gate.memResumeGb < doc.gate.memFloorGb
    ) {
      errors.push("gate.memResumeGb must be >= gate.memFloorGb");
    }
  } else if (schemaName === "macaroon-capability.v1") {
    const traversalRe = /(^|[\\/])\.\.([\\/]|$)|[\x00-\x1f\x7f]/;
    for (const caveat of doc.caveats) {
      if (caveat.type === "allow") {
        let parsed;
        try {
          parsed = JSON.parse(caveat.value);
        } catch {
          errors.push("allow caveat value must be valid JSON");
          continue;
        }
        if (!Array.isArray(parsed) || parsed.length === 0) {
          errors.push("allow caveat JSON must be a non-empty array");
          continue;
        }
        for (const entry of parsed) {
          if (
            !entry ||
            typeof entry !== "object" ||
            typeof entry.op !== "string" ||
            entry.op.length === 0 ||
            typeof entry.path_prefix !== "string" ||
            entry.path_prefix.length === 0
          ) {
            errors.push("allow caveat entries must have non-empty op and path_prefix");
          } else if (traversalRe.test(entry.path_prefix)) {
            errors.push(`allow caveat path_prefix contains '..' traversal: ${entry.path_prefix}`);
          }
        }
      }
    }
  } else if (schemaName === "bench-report.v1" || schemaName === "bench-report.v2") {
    if (schemaName === "bench-report.v2" && doc.evidence.sair_capture &&
        doc.evidence.source.sha256 !== doc.evidence.sair_capture.report_sha256) {
      errors.push("evidence.sair_capture.report_sha256 must equal evidence.source.sha256");
    }
    const mode = doc.provenance.mode;
    if (requireLive && mode !== "live") {
      errors.push(`provenance.mode must be 'live' when requireLive=true (got '${mode}')`);
    }
    const policy = doc.execution_policy;
    if (policy.regime === "deterministic_pmu_r3" && policy.reps < 3) {
      errors.push(`deterministic_pmu_r3 requires reps >= 3 (got ${policy.reps})`);
    }
    if (policy.regime === "stochastic_wall_r5" && policy.reps < 5) {
      errors.push(`stochastic_wall_r5 requires reps >= 5 (got ${policy.reps})`);
    }
    const hasComparisons = Object.keys(doc.comparisons_vs_baseline).length > 0;
    const hasArm = (name) =>
      typeof name === "string" && Object.prototype.hasOwnProperty.call(doc.arms, name);
    if (
      (policy.aa_control_arm !== null && !hasArm(policy.aa_control_arm)) ||
      ((mode === "live" || hasComparisons) && !hasArm(policy.aa_control_arm))
    ) {
      errors.push(`aa_control_arm '${policy.aa_control_arm}' not present in arms`);
    }
    if ((mode === "live" || hasComparisons) && !hasArm("baseline")) {
      errors.push("bench-report with live mode or comparisons must include 'baseline' arm");
    }
    const armSlotIds = new Map();
    const armMuxSlots = new Map();
    const armParityFailed = new Map();
    for (const [armName, arm] of Object.entries(doc.arms)) {
      armParityFailed.set(armName, arm.parity.passed === false);
      const muxSlots = new Set();
      const seenSlots = new Set();
      for (const slot of arm.slots) {
        const sid = slot.slot_id;
        if (seenSlots.has(sid)) {
          errors.push(`arm '${armName}' duplicate slot_id '${sid}'`);
        }
        seenSlots.add(sid);
        const raw = slot.samples.raw_values;
        const twin = slot.samples.twin_values;
        const net = slot.samples.net_values;
        if (raw.length !== policy.reps) {
          errors.push(`arm '${armName}' slot '${sid}' raw_values length ${raw.length} != reps ${policy.reps}`);
        }
        if (net.length !== policy.reps) {
          errors.push(`arm '${armName}' slot '${sid}' net_values length ${net.length} != reps ${policy.reps}`);
        }
        if (net.length !== raw.length) {
          errors.push(`arm '${armName}' slot '${sid}' net_values length mismatch`);
        }
        if (policy.paired_differential) {
          if (twin.length !== raw.length) {
            errors.push(`arm '${armName}' slot '${sid}' paired_differential twin_values length mismatch`);
          } else if (net.length === raw.length) {
            for (let i = 0; i < raw.length; i += 1) {
              if (!Number.isFinite(raw[i]) || !Number.isFinite(twin[i]) || !Number.isFinite(net[i])) {
                errors.push(`arm '${armName}' slot '${sid}' non-finite sample at index ${i}`);
                break;
              }
              const expected = raw[i] - twin[i];
              const tol = 1e-9 * Math.max(1.0, Math.abs(raw[i]), Math.abs(twin[i]));
              if (Math.abs(net[i] - expected) > tol) {
                errors.push(`arm '${armName}' slot '${sid}' net_values[${i}]=${net[i]} != raw - twin (${expected})`);
                break;
              }
            }
          }
          if (slot.stats.min_real === null || slot.stats.min_twin === null || slot.stats.paired_min_net === null) {
            errors.push(`arm '${armName}' slot '${sid}' paired_differential stats min_real/min_twin/paired_min_net must be non-null`);
          }
        } else {
          if (twin.length !== 0) {
            errors.push(`arm '${armName}' slot '${sid}' non-paired twin_values must be empty`);
          }
          if (net.length === raw.length) {
            for (let i = 0; i < raw.length; i += 1) {
              if (!Number.isFinite(raw[i]) || !Number.isFinite(net[i])) {
                errors.push(`arm '${armName}' slot '${sid}' non-finite sample at index ${i}`);
                break;
              }
              const tol = 1e-9 * Math.max(1.0, Math.abs(raw[i]));
              if (Math.abs(net[i] - raw[i]) > tol) {
                errors.push(`arm '${armName}' slot '${sid}' net_values[${i}]=${net[i]} != raw_values[${i}] (${raw[i]})`);
                break;
              }
            }
          }
          if (slot.stats.min_real !== null || slot.stats.min_twin !== null || slot.stats.paired_min_net !== null) {
            errors.push(`arm '${armName}' slot '${sid}' non-paired min_real/min_twin/paired_min_net must be null`);
          }
        }
        if (slot.stats.ci95_median !== null && slot.stats.ci95_median[0] > slot.stats.ci95_median[1]) {
          errors.push(`arm '${armName}' slot '${sid}' stats.ci95_median lower > upper`);
        }
        const pmu = slot.pmu;
        let slotMux = pmu.multiplexed === true;
        if (pmu.perf_available === true) {
          const te = pmu.time_enabled_ns;
          const tr = pmu.time_running_ns;
          if (typeof te === "number" && (te === 0 || (typeof tr === "number" && tr < te))) {
            slotMux = true;
            if (pmu.multiplexed === false) {
              errors.push(
                `arm '${armName}' slot '${sid}' pmu.multiplexed must be true when perf_available and time_running_ns < time_enabled_ns or time_enabled_ns == 0`
              );
            }
          }
        }
        if (slotMux) {
          muxSlots.add(sid);
        }
      }
      armSlotIds.set(armName, seenSlots);
      armMuxSlots.set(armName, muxSlots);
    }
    const passVerdicts = new Set([
      "PASS_SIGNIFICANT_IMPROVEMENT",
      "PASS_DETERMINISTIC_DOMINANCE",
      "PASS_AA_ANCHOR"
    ]);
    const baselineSlots = armSlotIds.get("baseline") ?? new Set();
    const baselineMux = armMuxSlots.get("baseline") ?? new Set();
    const baselineParityFailed = armParityFailed.get("baseline") === true;
    for (const [cmpName, cmp] of Object.entries(doc.comparisons_vs_baseline)) {
      const expectsAa = cmpName === policy.aa_control_arm;
      if (Object.hasOwn(cmp, "aa_noise_floor_pct") !== expectsAa) {
        errors.push(`comparison '${cmpName}' must be ${expectsAa ? "A/A" : "a variant"} for aa_control_arm '${policy.aa_control_arm}'`);
      }
      if (!hasArm(cmpName)) {
        errors.push(`comparison '${cmpName}' not present in arms`);
      } else if (baselineSlots.size > 0 && !setsEqual(armSlotIds.get(cmpName), baselineSlots)) {
        errors.push(`comparison arm '${cmpName}' slot_ids do not match baseline`);
      }
      if (cmp.ci95_diff_pct != null && cmp.ci95_diff_pct[0] > cmp.ci95_diff_pct[1]) {
        errors.push(`comparison '${cmpName}' ci95_diff_pct lower > upper`);
      }
      const cmpMux = armMuxSlots.get(cmpName) ?? new Set();
      const combinedMux = new Set([...baselineMux, ...cmpMux]);
      const parityFailed = baselineParityFailed || armParityFailed.get(cmpName) === true;
      if (mode !== "live" && passVerdicts.has(cmp.verdict)) {
        errors.push(`non-live comparison '${cmpName}' cannot hold passing verdict '${cmp.verdict}'`);
      }
      if (combinedMux.size > 0 && passVerdicts.has(cmp.verdict)) {
        errors.push(`multiplexed PMU on comparison '${cmpName}' blocks passing verdict '${cmp.verdict}'`);
      }
      if (parityFailed && passVerdicts.has(cmp.verdict)) {
        errors.push(`failed parity on comparison '${cmpName}' blocks passing verdict '${cmp.verdict}'`);
      }
      if (Array.isArray(cmp.per_slot)) {
        const perSlotIds = new Set();
        for (const ps of cmp.per_slot) {
          if (!ps) continue;
          if (typeof ps.slot_id === "string") {
            perSlotIds.add(ps.slot_id);
          }
          if (ps.ci95_diff_pct != null && ps.ci95_diff_pct[0] > ps.ci95_diff_pct[1]) {
            errors.push(`comparison '${cmpName}' slot '${ps.slot_id}' ci95_diff_pct lower > upper`);
          }
          if (typeof ps.verdict === "string" && passVerdicts.has(ps.verdict)) {
            if (mode !== "live") {
              errors.push(
                `non-live comparison '${cmpName}' slot '${ps.slot_id}' cannot hold passing verdict '${ps.verdict}'`
              );
            }
            if (combinedMux.has(ps.slot_id)) {
              errors.push(
                `multiplexed PMU on comparison '${cmpName}' slot '${ps.slot_id}' blocks passing verdict '${ps.verdict}'`
              );
            }
            if (parityFailed) {
              errors.push(
                `failed parity on comparison '${cmpName}' slot '${ps.slot_id}' blocks passing verdict '${ps.verdict}'`
              );
            }
          }
        }
        if (baselineSlots.size > 0 && !setsEqual(perSlotIds, baselineSlots)) {
          errors.push(`comparison '${cmpName}' per_slot slot_ids do not match baseline`);
        }
      }
    }
  } else if (schemaName === "eval-receipt.v1") {
    const passingStatuses = new Set(["passed", "accepted", "verified", "unsealed"]);
    if (doc.passed && !passingStatuses.has(doc.status)) {
      errors.push(`passed=true incompatible with status='${doc.status}'`);
    }
    if (!doc.passed && passingStatuses.has(doc.status)) {
      errors.push(`passed=false incompatible with status='${doc.status}'`);
    }
    if (doc.passed && doc.stages) {
      for (const [stageName, stage] of Object.entries(doc.stages)) {
        if (stage && stage.passed === false) {
          errors.push(`passed=true incompatible with failed stage '${stageName}'`);
        }
      }
    }
    if (doc.passed && doc.replay_report && doc.replay_report.passed === false) {
      errors.push("passed=true incompatible with replay_report.passed=false");
    }
    if (doc.axioms) {
      const allowed = new Set(doc.axioms.allowed);
      const disallowedObserved = doc.axioms.observed.filter((a) => !allowed.has(a));
      if (doc.axioms.disallowed_count < disallowedObserved.length) {
        errors.push("disallowed_count smaller than observed disallowed axioms");
      }
      if (doc.passed && (doc.axioms.sorry_count > 0 || doc.axioms.disallowed_count > 0)) {
        errors.push("passed=true incompatible with non-zero sorry_count or disallowed_count");
      }
    }
  }
  return errors;
}

function loadJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function listJsonFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => path.join(dir, name));
}

describe("Draft-07 JSON Schemas & Golden Vectors", () => {
  const schemaFiles = fs.readdirSync(schemasDir).filter((f) => f.endsWith(".json")).sort();

  it("loads all 14 schemas as valid Draft-07 schemas without unknown keywords or $defs", () => {
    assert.equal(schemaFiles.length, 14);
    for (const file of schemaFiles) {
      const schema = loadJson(path.join(schemasDir, file));
      assert.equal(schema.$schema, "http://json-schema.org/draft-07/schema#", `${file} $schema`);
      assert.ok(
        typeof schema.$id === "string" &&
          schema.$id.startsWith("https://github.com/r-irbe/lifecycle-guard/schemas/"),
        `${file} $id`
      );
      assertValidSchemaTree(schema, schema, file);
    }
  });

  it("keeps policy.schema.json byte-identical to sdlc-policy.v1.json", () => {
    const a = fs.readFileSync(path.join(schemasDir, "policy.schema.json"));
    const b = fs.readFileSync(path.join(schemasDir, "sdlc-policy.v1.json"));
    assert.equal(Buffer.compare(a, b), 0);
  });

  for (const file of schemaFiles) {
    const schemaName = file.replace(/\.json$/, "");
    const schemaPath = path.join(schemasDir, file);
    const vectorRoot = path.join(vectorsDir, schemaName);

    it(`validates all golden vectors for ${file}`, () => {
      const schema = loadJson(schemaPath);
      const validFiles = listJsonFiles(path.join(vectorRoot, "valid"));
      assert.ok(validFiles.length >= 1, `expected >= 1 valid vector for ${schemaName}`);
      for (const vf of validFiles) {
        const doc = loadJson(vf);
        const schemaErrors = validateSchema(schema, doc);
        assert.deepEqual(schemaErrors, [], `${path.relative(rootDir, vf)} schema errors`);
        const requireLive = !(
          (schemaName === "bench-report.v1" || schemaName === "bench-report.v2") &&
          (doc.provenance?.mode === "advisory" || doc.provenance?.mode === "failed")
        );
        const semanticErrors = validateSemantic(schemaName, doc, { requireLive });
        assert.deepEqual(semanticErrors, [], `${path.relative(rootDir, vf)} semantic errors`);
      }

      const invalidFiles = listJsonFiles(path.join(vectorRoot, "invalid"));
      for (const inf of invalidFiles) {
        const doc = loadJson(inf);
        const schemaErrors = validateSchema(schema, doc);
        assert.ok(
          schemaErrors.length > 0,
          `${path.relative(rootDir, inf)} expected to fail schema validation`
        );
      }

      const semInvalidFiles = listJsonFiles(path.join(vectorRoot, "semantic-invalid"));
      for (const sf of semInvalidFiles) {
        const doc = loadJson(sf);
        const schemaErrors = validateSchema(schema, doc);
        assert.deepEqual(
          schemaErrors,
          [],
          `${path.relative(rootDir, sf)} expected to pass schema validation before failing semantics`
        );
        const semanticErrors = validateSemantic(schemaName, doc);
        assert.ok(
          semanticErrors.length > 0,
          `${path.relative(rootDir, sf)} expected to fail semantic validation`
        );
      }
    });
  }

  it("keeps v2 compatible with v1 report fields and rejects invalid evidence", () => {
    const v1 = loadJson(path.join(schemasDir, "bench-report.v1.json"));
    const v2 = loadJson(path.join(schemasDir, "bench-report.v2.json"));
    const { evidence, schema, ...sharedProperties } = v2.properties;
    const { benchmark_evidence, evidence_sha256, ...sharedDefinitions } = v2.definitions;
    const { schema: oldTag, ...oldProperties } = v1.properties;
    assert.deepEqual(sharedProperties, oldProperties);
    assert.deepEqual(sharedDefinitions, v1.definitions);
    assert.deepEqual(v2.required, [...v1.required, "evidence"]);
    const imported = loadJson(path.join(vectorsDir, "bench-report.v2", "valid", "sair-import.json"));
    const runner = loadJson(path.join(vectorsDir, "bench-report.v2", "valid", "benchlab-runner.json"));
    const { evidence: unused, ...withoutEvidence } = imported;
    const { sair_capture: ignored, ...bareImport } = imported.evidence;
    assert.deepEqual(validateSchema(v2, { ...imported, evidence: bareImport }), []);
    for (const invalid of [
      withoutEvidence,
      { ...imported, schema: "bench-report-v1" },
      { ...imported, evidence: { origin: "import" } },
      { ...imported, evidence: { ...imported.evidence, promotion_eligible: true } },
      { ...imported, evidence: { ...imported.evidence, source: { ...imported.evidence.source, format: "other" } } },
      { ...imported, evidence: { ...bareImport, source: { ...bareImport.source, sha256: "a".repeat(64) + "\n" } } },
      { ...runner, evidence: { ...runner.evidence, source: imported.evidence.source } },
      { ...runner, evidence: { ...runner.evidence, sair_capture: imported.evidence.sair_capture } },
    ]) {
      assert.ok(validateSchema(v2, invalid).length > 0);
    }
    const tampered = structuredClone(imported);
    tampered.evidence.sair_capture.report_sha256 = "c".repeat(64);
    assert.deepEqual(validateSchema(v2, tampered), []);
    assert.match(validateSemantic("bench-report.v2", tampered, { requireLive: false }).join("\n"),
      /evidence\.sair_capture\.report_sha256 must equal evidence\.source\.sha256/);
  });

  it("confirms workspace-lease minimal parity vector also validates against lease.v1.json", () => {
    const leaseSchema = loadJson(path.join(schemasDir, "lease.v1.json"));
    const minimal = loadJson(
      path.join(vectorsDir, "workspace-lease.v1", "valid", "minimal-lease-parity.json")
    );
    assert.deepEqual(validateSchema(leaseSchema, minimal), []);
  });

  it("verifies cryptographic HMAC-SHA256 signature on pi-fleet macaroon golden vector", () => {
    const token = loadJson(
      path.join(vectorsDir, "macaroon-capability.v1", "valid", "pi-fleet-criteria-token.json")
    );
    const key = Buffer.from(
      "99ad87418f01f079a1f799afcee0af91efbaee29e71811e839230c5a2985a142",
      "hex"
    );
    let sig = crypto
      .createHmac("sha256", key)
      .update(`${token.token_id}:${token.location}`)
      .digest();
    for (const c of token.caveats) {
      sig = crypto.createHmac("sha256", sig).update(`${c.type}=${c.value}`).digest();
    }
    assert.equal(sig.toString("hex"), token.signature);
  });

  it("verifies SHA-256 hash chaining on audit-event.v1 valid vectors", () => {
    const e1 = loadJson(
      path.join(vectorsDir, "audit-event.v1", "valid", "ledger-genesis-guard-decision.json")
    );
    const e2 = loadJson(
      path.join(vectorsDir, "audit-event.v1", "valid", "ledger-coi-access.json")
    );
    const h1 = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          seq: e1.seq,
          ts: e1.ts,
          type: e1.type,
          payload: e1.payload,
          prev: e1.prev
        })
      )
      .digest("hex");
    assert.equal(h1, e1.hash);
    assert.equal(e2.prev, e1.hash);
    const h2 = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          seq: e2.seq,
          ts: e2.ts,
          type: e2.type,
          payload: e2.payload,
          prev: e2.prev
        })
      )
      .digest("hex");
    assert.equal(h2, e2.hash);

    const g0 = loadJson(
      path.join(vectorsDir, "audit-event.v1", "valid", "guard-audit-entry-genesis.json")
    );
    assert.equal(g0.prev, "0".repeat(64));
    assert.ok(!("schema" in g0));
    const { hash: gHash, ...gBody } = g0;
    const computedGuardHash = crypto
      .createHash("sha256")
      .update(JSON.stringify(gBody))
      .digest("hex");
    assert.equal(computedGuardHash, gHash);
  });

  it("binds the bench-report A/A contrast to the configured control arm", () => {
    const schema = loadJson(path.join(schemasDir, "bench-report.v1.json"));
    const report = loadJson(
      path.join(vectorsDir, "bench-report.v1", "valid", "benchlab-named-aa-control.json")
    );
    const contrast = report.comparisons_vs_baseline;
    assert.deepEqual(validateSchema(schema, report), []);
    assert.deepEqual(validateSemantic("bench-report.v1", report), []);

    for (const [arm, wrongType] of [
      ["variant_1", contrast.control_replay],
      ["control_replay", contrast.variant_1],
    ]) {
      const wrongRole = structuredClone(report);
      wrongRole.comparisons_vs_baseline[arm] = wrongType;
      assert.deepEqual(validateSchema(schema, wrongRole), []);
      assert.ok(validateSemantic("bench-report.v1", wrongRole).some(
        (error) => error.includes(arm) && error.includes("aa_control_arm")
      ));
    }

    const incompleteVariant = structuredClone(report);
    delete incompleteVariant.comparisons_vs_baseline.variant_1.ci95_diff_pct;
    assert.notDeepEqual(validateSchema(schema, incompleteVariant), []);
    const mixedControl = structuredClone(report);
    mixedControl.comparisons_vs_baseline.control_replay.ci95_diff_pct = [0, 0];
    assert.notDeepEqual(validateSchema(schema, mixedControl), []);
  });

  it("enforces bench-report.v1 semantic guards for requireLive, regime reps, sample math, slot parity, CI order, PMU, and parity", () => {
    const schema = loadJson(path.join(schemasDir, "bench-report.v1.json"));
    const base = loadJson(
      path.join(vectorsDir, "bench-report.v1", "valid", "benchlab-paired-pmu-r3.json")
    );
    const advisory = loadJson(
      path.join(vectorsDir, "bench-report.v1", "valid", "advisory-mode-no-comparisons.json")
    );
    const stochastic = loadJson(
      path.join(vectorsDir, "bench-report.v1", "valid", "regime-b-stochastic-wall-r5.json")
    );

    assert.deepEqual(validateSchema(schema, advisory), []);
    assert.deepEqual(validateSemantic("bench-report.v1", advisory, { requireLive: false }), []);
    assert.ok(validateSemantic("bench-report.v1", advisory).length > 0);

    for (const mode of ["advisory", "failed", "simulated"]) {
      const nonLiveOk = structuredClone(advisory);
      nonLiveOk.provenance.mode = mode;
      assert.deepEqual(validateSemantic("bench-report.v1", nonLiveOk, { requireLive: false }), []);
      assert.ok(validateSemantic("bench-report.v1", nonLiveOk, { requireLive: true }).length > 0);

      const nonLivePass = structuredClone(base);
      nonLivePass.provenance.mode = mode;
      assert.deepEqual(validateSchema(schema, nonLivePass), []);
      assert.ok(validateSemantic("bench-report.v1", nonLivePass, { requireLive: false }).length > 0);
    }

    const nullAaLive = structuredClone(base);
    nullAaLive.execution_policy.aa_control_arm = null;
    assert.deepEqual(validateSchema(schema, nullAaLive), []);
    assert.ok(validateSemantic("bench-report.v1", nullAaLive).length > 0);

    const muxFalseConsistency = structuredClone(base);
    muxFalseConsistency.arms.variant_1.slots[0].pmu.time_running_ns = 14000;
    assert.deepEqual(validateSchema(schema, muxFalseConsistency), []);
    assert.ok(validateSemantic("bench-report.v1", muxFalseConsistency).length > 0);

    const muxTrueBlocksPass = structuredClone(base);
    muxTrueBlocksPass.arms.variant_1.slots[0].pmu.multiplexed = true;
    assert.deepEqual(validateSchema(schema, muxTrueBlocksPass), []);
    assert.ok(validateSemantic("bench-report.v1", muxTrueBlocksPass).length > 0);

    const failedParityBlocksPass = structuredClone(base);
    failedParityBlocksPass.arms.variant_1.parity.passed = false;
    assert.deepEqual(validateSchema(schema, failedParityBlocksPass), []);
    assert.ok(validateSemantic("bench-report.v1", failedParityBlocksPass).length > 0);

    const badRegA = structuredClone(advisory);
    badRegA.execution_policy.regime = "deterministic_pmu_r3";
    badRegA.execution_policy.reps = 2;
    badRegA.arms.baseline.slots[0].samples.raw_values = [100.0, 102.0];
    badRegA.arms.baseline.slots[0].samples.net_values = [100.0, 102.0];
    assert.ok(validateSemantic("bench-report.v1", badRegA, { requireLive: false }).length > 0);

    const badRegB = structuredClone(advisory);
    badRegB.execution_policy.reps = 4;
    badRegB.arms.baseline.slots[0].samples.raw_values = [100.0, 102.0, 101.0, 103.0];
    badRegB.arms.baseline.slots[0].samples.net_values = [100.0, 102.0, 101.0, 103.0];
    assert.ok(validateSemantic("bench-report.v1", badRegB, { requireLive: false }).length > 0);

    const extraRaw = structuredClone(base);
    extraRaw.arms.baseline.slots[0].samples.raw_values.push(150000);
    extraRaw.arms.baseline.slots[0].samples.twin_values.push(50000);
    extraRaw.arms.baseline.slots[0].samples.net_values.push(100000);
    assert.deepEqual(validateSchema(schema, extraRaw), []);
    assert.ok(validateSemantic("bench-report.v1", extraRaw).length > 0);

    const badNetPaired = structuredClone(base);
    badNetPaired.arms.variant_1.slots[0].samples.net_values[0] += 1;
    assert.deepEqual(validateSchema(schema, badNetPaired), []);
    assert.ok(validateSemantic("bench-report.v1", badNetPaired).length > 0);

    const badNetUnpaired = structuredClone(advisory);
    badNetUnpaired.arms.baseline.slots[0].samples.net_values[0] += 1.0;
    assert.ok(validateSemantic("bench-report.v1", badNetUnpaired, { requireLive: false }).length > 0);

    const missingCmpArm = structuredClone(base);
    missingCmpArm.comparisons_vs_baseline.ghost_arm = structuredClone(
      missingCmpArm.comparisons_vs_baseline.variant_1
    );
    assert.deepEqual(validateSchema(schema, missingCmpArm), []);
    assert.ok(validateSemantic("bench-report.v1", missingCmpArm).length > 0);

    const armSlotMismatch = structuredClone(base);
    armSlotMismatch.arms.variant_1.slots[0].slot_id = "n2048";
    assert.ok(validateSemantic("bench-report.v1", armSlotMismatch).length > 0);

    const perSlotMismatch = structuredClone(base);
    perSlotMismatch.comparisons_vs_baseline.variant_1.per_slot[0].slot_id = "n2048";
    assert.ok(validateSemantic("bench-report.v1", perSlotMismatch).length > 0);

    const aaPerSlotMismatch = structuredClone(base);
    aaPerSlotMismatch.comparisons_vs_baseline.baseline_aa.per_slot[0].slot_id = "n2048";
    assert.ok(validateSemantic("bench-report.v1", aaPerSlotMismatch).length > 0);

    const dupSlot = structuredClone(base);
    dupSlot.arms.baseline.slots.push(structuredClone(dupSlot.arms.baseline.slots[0]));
    assert.deepEqual(validateSchema(schema, dupSlot), []);
    assert.ok(validateSemantic("bench-report.v1", dupSlot).length > 0);

    const badCiStats = structuredClone(stochastic);
    badCiStats.arms.baseline.slots[0].stats.ci95_median = [2600.0, 2500.0];
    assert.deepEqual(validateSchema(schema, badCiStats), []);
    assert.ok(validateSemantic("bench-report.v1", badCiStats).length > 0);

    const badCiCmp = structuredClone(stochastic);
    badCiCmp.comparisons_vs_baseline.variant_1.ci95_diff_pct = [5.0, 1.0];
    assert.deepEqual(validateSchema(schema, badCiCmp), []);
    assert.ok(validateSemantic("bench-report.v1", badCiCmp).length > 0);

    const badCiPs = structuredClone(stochastic);
    badCiPs.comparisons_vs_baseline.variant_1.per_slot[0].ci95_diff_pct = [7.0, 6.0];
    assert.deepEqual(validateSchema(schema, badCiPs), []);
    assert.ok(validateSemantic("bench-report.v1", badCiPs).length > 0);
  });
});
