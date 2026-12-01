import assert from "node:assert/strict";
import test from "node:test";
import {
  compareAcademicShadowEvidence,
  decideAcademicShadowDelivery,
} from "../src/academic/shadow-delivery.js";

function evidence(overrides = {}) {
  return {
    semanticFingerprint: "semantic-a",
    evidenceFingerprint: "evidence-a",
    worldStateDigest: "world-a",
    replayMatched: true,
    ...overrides,
  };
}

function evaluation(overrides = {}) {
  return {
    hardPass: true,
    hardFailureCount: 0,
    ...overrides,
  };
}

test("first hard-pass replay-consistent shadow report becomes a delivery candidate without authorizing a write", () => {
  const decision = decideAcademicShadowDelivery({
    currentEvidence: evidence(),
    evaluation: evaluation(),
  });

  assert.equal(decision.decision, "candidate");
  assert.equal(decision.reason, "first_shadow_candidate");
  assert.equal(decision.externalWriteAuthorized, false);
});

test("same semantic report is suppressed even when audit evidence changed", () => {
  const previous = evidence({ evidenceFingerprint: "evidence-old", worldStateDigest: "world-old" });
  const current = evidence({ evidenceFingerprint: "evidence-new", worldStateDigest: "world-new" });
  const decision = decideAcademicShadowDelivery({
    currentEvidence: current,
    previousDeliveredEvidence: previous,
    evaluation: evaluation(),
  });

  assert.equal(decision.decision, "suppress_duplicate");
  assert.equal(decision.reason, "semantic_duplicate");
  assert.equal(decision.externalWriteAuthorized, false);
});

test("meaningful semantic change becomes a candidate after prior delivery", () => {
  const decision = decideAcademicShadowDelivery({
    currentEvidence: evidence({ semanticFingerprint: "semantic-b" }),
    previousDeliveredEvidence: evidence({ semanticFingerprint: "semantic-a" }),
    evaluation: evaluation(),
  });

  assert.equal(decision.decision, "candidate");
  assert.equal(decision.reason, "semantic_change");
});

test("replay mismatch suppresses delivery before evaluator success matters", () => {
  const decision = decideAcademicShadowDelivery({
    currentEvidence: evidence({ replayMatched: false }),
    evaluation: evaluation(),
  });

  assert.equal(decision.decision, "suppress");
  assert.equal(decision.reason, "replay_mismatch");
});

test("hard evaluator failure suppresses delivery", () => {
  const decision = decideAcademicShadowDelivery({
    currentEvidence: evidence(),
    evaluation: evaluation({ hardPass: false, hardFailureCount: 1 }),
  });

  assert.equal(decision.decision, "suppress");
  assert.equal(decision.reason, "shadow_evaluation_failed");
});

test("evidence comparison separates semantic, audit, World State and replay-health changes", () => {
  const previous = evidence();
  const current = evidence({
    evidenceFingerprint: "evidence-b",
    worldStateDigest: "world-b",
  });
  const comparison = compareAcademicShadowEvidence(previous, current);

  assert.equal(comparison.semanticChanged, false);
  assert.equal(comparison.evidenceChanged, true);
  assert.equal(comparison.worldStateChanged, true);
  assert.equal(comparison.replayHealthChanged, false);
});
