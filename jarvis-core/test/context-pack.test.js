import assert from "node:assert/strict";
import test from "node:test";
import { canonicalJson } from "../src/canonical.js";
import {
  buildContextPack,
  CONTEXT_PACK_BUDGET_UNIT,
  CONTEXT_PACK_STRUCTURAL_LIMITS,
  CONTEXT_PACK_VERSION,
  ContextPackError,
} from "../src/context/context-pack.js";
import { syntheticContextPackCandidates } from "./fixtures/context-pack-v1.js";

function generousBudget() {
  return { maxItems: 100, maxContextBytes: 10_000_000 };
}

function baseCandidate(overrides = {}) {
  const base = syntheticContextPackCandidates()[0];
  return {
    ...base,
    state: { ...base.state },
    provenance: base.provenance.map((entry) => ({ ...entry })),
    conflicts: base.conflicts.map((entry) => ({ ...entry })),
    content: { ...base.content },
    ...overrides,
  };
}

function resourceError(resource) {
  return (error) => error instanceof ContextPackError
    && error.code === "context_pack_resource_limit"
    && error.details?.resource === resource
    && error.details?.reason === "resource_limit_exceeded";
}

function errorSnapshot(error) {
  return {
    name: error.name,
    code: error.code,
    message: error.message,
    details: error.details,
  };
}

function captureError(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  assert.fail("expected ContextPack to throw");
}

function nestedContentObject(objectCount) {
  let value = "leaf";
  for (let index = 0; index < objectCount; index += 1) value = { next: value };
  return value;
}

test("ContextPack v1 is deterministic across candidate input order", () => {
  const candidates = syntheticContextPackCandidates();
  const forward = buildContextPack({ candidates, budget: generousBudget() });
  const reverse = buildContextPack({ candidates: [...candidates].reverse(), budget: generousBudget() });

  assert.equal(canonicalJson(forward), canonicalJson(reverse));
  assert.deepEqual(
    forward.included.map((entry) => entry.candidate.id),
    ["assignment:networks-lab", "schedule:room-change", "course:unknown-materials", "exam:conflicted-date"],
  );
});

test("budget is model-agnostic canonical UTF-8 bytes and never claims an exact token budget", () => {
  const pack = buildContextPack({ candidates: syntheticContextPackCandidates(), budget: generousBudget() });

  assert.equal(pack.version, CONTEXT_PACK_VERSION);
  assert.equal(pack.budget.unit, CONTEXT_PACK_BUDGET_UNIT);
  assert.equal(pack.budget.unit, "canonical_utf8_bytes");
  assert.equal(pack.budget.scope, "included_candidate_payload_only");
  assert.equal(pack.budget.tokenizerAdapter, null);
  assert.equal(pack.budget.tokenBudgetClaimed, false);
  assert.equal(pack.budget.diagnosticsBudgeted, false);
  assert.equal(pack.usage.contextBytes <= pack.budget.maxContextBytes, true);
  assert.equal(pack.usage.includedItems <= pack.budget.maxItems, true);
});

test("UNKNOWN, STALE, PARTIAL and conflicts remain explicit even when every candidate is excluded", () => {
  const pack = buildContextPack({
    candidates: syntheticContextPackCandidates(),
    budget: { maxItems: 0, maxContextBytes: 0 },
  });

  assert.equal(pack.included.length, 0);
  assert.equal(pack.excluded.length, 4);

  const stale = pack.safetyLedger.find((entry) => entry.candidateId === "schedule:room-change");
  assert.deepEqual(
    { included: stale.included, freshness: stale.freshnessState, coverage: stale.coverageState },
    { included: false, freshness: "STALE", coverage: "PARTIAL" },
  );

  const unknown = pack.safetyLedger.find((entry) => entry.candidateId === "course:unknown-materials");
  assert.deepEqual(
    [unknown.knowledgeState, unknown.freshnessState, unknown.coverageState],
    ["UNKNOWN", "UNKNOWN", "UNKNOWN"],
  );

  const conflicted = pack.safetyLedger.find((entry) => entry.candidateId === "exam:conflicted-date");
  assert.equal(conflicted.conflicts.length, 1);
  assert.equal(conflicted.conflicts[0].id, "conflict:exam-date");
  assert.equal(conflicted.conflicts[0].reviewRequired, true);
});

test("ContextPack copies trust, authority and freshness without upgrading or rewriting them", () => {
  const candidate = syntheticContextPackCandidates()[1];
  const pack = buildContextPack({ candidates: [candidate], budget: generousBudget() });
  const packed = pack.included[0].candidate;

  assert.equal(packed.trust, candidate.trust);
  assert.equal(packed.authority, candidate.authority);
  assert.deepEqual(packed.state, candidate.state);
  assert.equal(pack.sourceOfTruth, false);
  assert.equal(pack.authorityMutationAllowed, false);
  assert.equal(pack.freshnessMutationAllowed, false);
});

test("every inclusion and exclusion decision is explainable", () => {
  const candidates = syntheticContextPackCandidates().slice(0, 2);
  const oneCandidateBytes = Buffer.byteLength(canonicalJson(candidates[0]), "utf8");
  const pack = buildContextPack({
    candidates,
    budget: { maxItems: 1, maxContextBytes: oneCandidateBytes },
  });

  assert.equal(pack.included[0].inclusion.reason, "selected_by_priority_within_budget");
  assert.equal(pack.included[0].inclusion.contextBytes, oneCandidateBytes);
  assert.equal(pack.excluded[0].candidateId, "schedule:room-change");
  assert.equal(pack.excluded[0].reason, "budget_item_limit");
  assert.equal(Number.isSafeInteger(pack.excluded[0].candidateContextBytes), true);
});

test("an oversized higher-priority candidate does not prevent a smaller valid candidate from fitting", () => {
  const huge = {
    ...syntheticContextPackCandidates()[0],
    id: "huge",
    selectionPriority: 100,
    content: { text: "x".repeat(2_000) },
  };
  const small = {
    ...syntheticContextPackCandidates()[0],
    id: "small",
    selectionPriority: 10,
    content: { text: "ok" },
  };
  const smallBytes = Buffer.byteLength(canonicalJson(small), "utf8");
  const pack = buildContextPack({
    candidates: [huge, small],
    budget: { maxItems: 2, maxContextBytes: smallBytes },
  });

  assert.deepEqual(pack.included.map((entry) => entry.candidate.id), ["small"]);
  assert.equal(pack.excluded.find((entry) => entry.candidateId === "huge").reason, "candidate_exceeds_byte_budget");
});

test("malformed and ambiguous candidates fail closed", () => {
  const valid = syntheticContextPackCandidates()[0];
  const cases = [
    [{ ...valid, state: { ...valid.state, freshness: "maybe" } }, "invalid_context_pack_state"],
    [{ ...valid, provenance: [] }, "invalid_context_pack_provenance"],
    [{ ...valid, selectionPriority: 1.5 }, "invalid_context_pack_integer"],
    [{ ...valid, content: { unsafe: undefined } }, "invalid_context_pack_json"],
  ];

  for (const [candidate, code] of cases) {
    assert.throws(
      () => buildContextPack({ candidates: [candidate], budget: generousBudget() }),
      (error) => error instanceof ContextPackError && error.code === code,
    );
  }

  assert.throws(
    () => buildContextPack({ candidates: [valid, { ...valid }], budget: generousBudget() }),
    (error) => error instanceof ContextPackError && error.code === "duplicate_context_pack_candidate_id",
  );
});

test("output is deeply frozen and input candidates remain untouched", () => {
  const candidates = syntheticContextPackCandidates();
  const before = canonicalJson(candidates);
  const pack = buildContextPack({ candidates, budget: generousBudget() });

  assert.equal(canonicalJson(candidates), before);
  assert.equal(Object.isFrozen(pack), true);
  assert.equal(Object.isFrozen(pack.included), true);
  assert.equal(Object.isFrozen(pack.included[0].candidate.content), true);
  assert.equal(Object.isFrozen(pack.safetyLedger[0]), true);
});

test("candidate count exact boundary is accepted and boundary + 1 is rejected before candidate traversal", () => {
  const limit = CONTEXT_PACK_STRUCTURAL_LIMITS.maxCandidates;
  const exact = Array.from({ length: limit }, (_, index) => baseCandidate({ id: `candidate:${index}` }));
  const pack = buildContextPack({ candidates: exact, budget: generousBudget() });
  assert.equal(pack.included.length, limit);

  let getterTouched = false;
  const poison = {};
  Object.defineProperty(poison, "content", {
    enumerable: true,
    get() {
      getterTouched = true;
      throw new Error("candidate should not be traversed");
    },
  });
  const tooMany = Array.from({ length: limit + 1 }, () => poison);
  assert.throws(
    () => buildContextPack({ candidates: tooMany, budget: generousBudget() }),
    resourceError("candidate_count"),
  );
  assert.equal(getterTouched, false);
});

test("provenance entry count exact boundary is accepted and boundary + 1 fails before entry traversal", () => {
  const limit = CONTEXT_PACK_STRUCTURAL_LIMITS.maxProvenanceEntriesPerCandidate;
  const exact = Array.from({ length: limit }, (_, index) => ({ source: "synthetic:test", reference: `p-${index}` }));
  assert.doesNotThrow(() => buildContextPack({
    candidates: [baseCandidate({ provenance: exact })],
    budget: generousBudget(),
  }));

  let getterTouched = false;
  const poison = {};
  Object.defineProperty(poison, "source", {
    enumerable: true,
    get() {
      getterTouched = true;
      throw new Error("provenance entry should not be traversed");
    },
  });
  const tooMany = Array.from({ length: limit + 1 }, () => poison);
  assert.throws(
    () => buildContextPack({ candidates: [baseCandidate({ provenance: tooMany })], budget: generousBudget() }),
    resourceError("provenance_entry_count"),
  );
  assert.equal(getterTouched, false);
});

test("conflict entry count exact boundary is accepted and boundary + 1 is rejected", () => {
  const limit = CONTEXT_PACK_STRUCTURAL_LIMITS.maxConflictEntriesPerCandidate;
  const exact = Array.from({ length: limit }, (_, index) => ({ id: `conflict:${index}`, kind: "synthetic" }));
  assert.doesNotThrow(() => buildContextPack({
    candidates: [baseCandidate({ conflicts: exact })],
    budget: generousBudget(),
  }));

  const tooMany = [...exact, { id: "conflict:overflow", kind: "synthetic" }];
  assert.throws(
    () => buildContextPack({ candidates: [baseCandidate({ conflicts: tooMany })], budget: generousBudget() }),
    resourceError("conflict_entry_count"),
  );
});

test("combined metadata collection size is independently bounded", () => {
  const exactProvenance = Array.from({ length: 24 }, (_, index) => ({ source: "synthetic:test", reference: `p-${index}` }));
  const exactConflicts = Array.from({ length: 24 }, (_, index) => ({ id: `conflict:${index}`, kind: "synthetic" }));
  assert.equal(exactProvenance.length + exactConflicts.length, CONTEXT_PACK_STRUCTURAL_LIMITS.maxMetadataEntriesPerCandidate);
  assert.doesNotThrow(() => buildContextPack({
    candidates: [baseCandidate({ provenance: exactProvenance, conflicts: exactConflicts })],
    budget: generousBudget(),
  }));

  const overflowConflicts = [...exactConflicts, { id: "conflict:metadata-overflow", kind: "synthetic" }];
  assert.throws(
    () => buildContextPack({
      candidates: [baseCandidate({ provenance: exactProvenance, conflicts: overflowConflicts })],
      budget: generousBudget(),
    }),
    resourceError("metadata_entry_count"),
  );
});

test("structural depth exact boundary is accepted and boundary + 1 is rejected without recursive validation", () => {
  const limit = CONTEXT_PACK_STRUCTURAL_LIMITS.maxDepth;
  assert.doesNotThrow(() => buildContextPack({
    candidates: [baseCandidate({ content: nestedContentObject(limit - 1) })],
    budget: generousBudget(),
  }));

  assert.throws(
    () => buildContextPack({
      candidates: [baseCandidate({ content: nestedContentObject(limit) })],
      budget: generousBudget(),
    }),
    resourceError("structural_depth"),
  );
});

test("visited node count is bounded independently from depth and array length", () => {
  const buckets = Array.from({ length: 100 }, (_, row) => Array.from({ length: 100 }, (_, column) => row + column));
  assert.throws(
    () => buildContextPack({ candidates: [baseCandidate({ content: { buckets } })], budget: generousBudget() }),
    resourceError("visited_node_count"),
  );
});

test("string UTF-8 bytes are bounded using bytes rather than JavaScript character count", () => {
  const limit = CONTEXT_PACK_STRUCTURAL_LIMITS.maxStringUtf8Bytes;
  const exact = "é".repeat(limit / 2);
  assert.equal(Buffer.byteLength(exact, "utf8"), limit);
  assert.doesNotThrow(() => buildContextPack({
    candidates: [baseCandidate({ content: { text: exact } })],
    budget: generousBudget(),
  }));

  const overflow = `${exact}x`;
  assert.equal(Buffer.byteLength(overflow, "utf8"), limit + 1);
  assert.throws(
    () => buildContextPack({ candidates: [baseCandidate({ content: { text: overflow } })], budget: generousBudget() }),
    resourceError("string_utf8_bytes"),
  );
});

test("object key UTF-8 bytes are bounded with exact boundary and boundary + 1", () => {
  const limit = CONTEXT_PACK_STRUCTURAL_LIMITS.maxKeyUtf8Bytes;
  const exactKey = "é".repeat(limit / 2);
  assert.equal(Buffer.byteLength(exactKey, "utf8"), limit);
  assert.doesNotThrow(() => buildContextPack({
    candidates: [baseCandidate({ content: { [exactKey]: true } })],
    budget: generousBudget(),
  }));

  const overflowKey = `${exactKey}x`;
  assert.equal(Buffer.byteLength(overflowKey, "utf8"), limit + 1);
  assert.throws(
    () => buildContextPack({ candidates: [baseCandidate({ content: { [overflowKey]: true } })], budget: generousBudget() }),
    resourceError("key_utf8_bytes"),
  );
});

test("array length is bounded before array element traversal", () => {
  const limit = CONTEXT_PACK_STRUCTURAL_LIMITS.maxArrayLength;
  const values = Array.from({ length: limit + 1 }, () => 0);
  assert.throws(
    () => buildContextPack({ candidates: [baseCandidate({ content: { values } })], budget: generousBudget() }),
    resourceError("array_length"),
  );
});

test("large nested object fanout is bounded by object key count", () => {
  const limit = CONTEXT_PACK_STRUCTURAL_LIMITS.maxObjectKeys;
  const hugeObject = Object.fromEntries(Array.from({ length: limit + 1 }, (_, index) => [`k${index}`, index]));
  assert.throws(
    () => buildContextPack({ candidates: [baseCandidate({ content: { nested: hugeObject } })], budget: generousBudget() }),
    resourceError("object_key_count"),
  );
});

test("total structural cost is bounded even when every individual string is within its own limit", () => {
  const values = Array.from({ length: 20 }, (_, index) => `${index}:`.padEnd(16_000, "x"));
  for (const value of values) {
    assert.equal(Buffer.byteLength(value, "utf8") <= CONTEXT_PACK_STRUCTURAL_LIMITS.maxStringUtf8Bytes, true);
  }
  assert.throws(
    () => buildContextPack({ candidates: [baseCandidate({ content: { values } })], budget: generousBudget() }),
    resourceError("total_structural_cost"),
  );
});

test("cyclic input fails closed with a deterministic cycle error", () => {
  const content = { value: "synthetic" };
  content.self = content;
  const first = captureError(() => buildContextPack({ candidates: [baseCandidate({ content })], budget: generousBudget() }));
  const second = captureError(() => buildContextPack({ candidates: [baseCandidate({ content })], budget: generousBudget() }));

  assert.equal(first.code, "context_pack_cycle_detected");
  assert.equal(first.details?.reason, "cycle_detected");
  assert.deepEqual(errorSnapshot(first), errorSnapshot(second));
});

test("accessor, custom-prototype, sparse and unsupported values fail closed without invoking accessors", () => {
  let getterTouched = false;
  const accessorContent = {};
  Object.defineProperty(accessorContent, "secret", {
    enumerable: true,
    get() {
      getterTouched = true;
      return "should-not-run";
    },
  });

  assert.throws(
    () => buildContextPack({ candidates: [baseCandidate({ content: accessorContent })], budget: generousBudget() }),
    (error) => error instanceof ContextPackError
      && error.code === "invalid_context_pack_json"
      && error.details?.reason === "accessor_or_non_enumerable_property",
  );
  assert.equal(getterTouched, false);

  const sparse = [];
  sparse.length = 2;
  sparse[1] = "present";
  const unsupported = [
    new Date(0),
    sparse,
    { value: undefined },
    { value: () => "nope" },
    { value: Symbol("nope") },
    { value: 1n },
    { value: Number.NaN },
    { value: Number.POSITIVE_INFINITY },
  ];

  for (const content of unsupported) {
    assert.throws(
      () => buildContextPack({ candidates: [baseCandidate({ content })], budget: generousBudget() }),
      (error) => error instanceof ContextPackError && error.code === "invalid_context_pack_json",
    );
  }
});

test("resource errors are deterministic and oversized safety-relevant candidates never become absence", () => {
  const candidate = baseCandidate({
    state: { knowledge: "UNKNOWN", freshness: "STALE", coverage: "PARTIAL" },
    trust: "unknown",
    authority: "none",
    conflicts: [{ id: "conflict:synthetic", kind: "synthetic" }],
    content: { text: "x".repeat(CONTEXT_PACK_STRUCTURAL_LIMITS.maxStringUtf8Bytes + 1) },
  });

  const first = captureError(() => buildContextPack({ candidates: [candidate], budget: generousBudget() }));
  const second = captureError(() => buildContextPack({ candidates: [candidate], budget: generousBudget() }));
  assert.equal(first.code, "context_pack_resource_limit");
  assert.equal(first.details?.resource, "string_utf8_bytes");
  assert.deepEqual(errorSnapshot(first), errorSnapshot(second));
});
