import assert from "node:assert/strict";
import test from "node:test";
import {
  buildContextPack,
  CONTEXT_PACK_STRUCTURAL_LIMITS,
} from "../src/context/context-pack.js";
import { syntheticContextPackCandidates } from "./fixtures/context-pack-v1.js";

function boundedSafetyCandidate(index) {
  const base = syntheticContextPackCandidates()[0];
  return {
    ...base,
    id: `safety:${String(index).padStart(3, "0")}`,
    state: {
      knowledge: "UNKNOWN",
      freshness: "STALE",
      coverage: "PARTIAL",
    },
    provenance: base.provenance.map((entry) => ({ ...entry })),
    conflicts: [{
      id: `conflict:safety:${String(index).padStart(3, "0")}`,
      kind: "synthetic",
      reviewRequired: true,
    }],
    content: { marker: `candidate-${index}` },
  };
}

test("tiny payload budget cannot make diagnostic output escape structural input bounds", () => {
  const candidates = Array.from(
    { length: CONTEXT_PACK_STRUCTURAL_LIMITS.maxCandidates },
    (_, index) => boundedSafetyCandidate(index),
  );

  const budget = { maxItems: 0, maxContextBytes: 0 };
  const forward = buildContextPack({ candidates, budget });
  const reverse = buildContextPack({ candidates: [...candidates].reverse(), budget });

  assert.equal(forward.included.length, 0);
  assert.equal(forward.excluded.length, CONTEXT_PACK_STRUCTURAL_LIMITS.maxCandidates);
  assert.equal(forward.safetyLedger.length, CONTEXT_PACK_STRUCTURAL_LIMITS.maxCandidates);

  for (const entry of forward.excluded) {
    assert.equal(entry.reason, "budget_item_limit");
    assert.equal(entry.state.knowledge, "UNKNOWN");
    assert.equal(entry.state.freshness, "STALE");
    assert.equal(entry.state.coverage, "PARTIAL");
    assert.equal(entry.conflictIds.length, 1);
  }

  for (const entry of forward.safetyLedger) {
    assert.equal(entry.included, false);
    assert.equal(entry.knowledgeState, "UNKNOWN");
    assert.equal(entry.freshnessState, "STALE");
    assert.equal(entry.coverageState, "PARTIAL");
    assert.equal(entry.conflicts.length, 1);
  }

  assert.equal(JSON.stringify(forward), JSON.stringify(reverse));
  assert.equal(forward.budget.maxItems, 0);
  assert.equal(forward.budget.maxContextBytes, 0);
  assert.equal(forward.budget.diagnosticsBudgeted, false);
});
