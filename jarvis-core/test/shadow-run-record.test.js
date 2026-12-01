import assert from "node:assert/strict";
import test from "node:test";
import { buildAcademicShadowRunRecord } from "../src/academic/shadow-run-record.js";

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
    version: "shadow-evaluator-v1",
    hardPass: true,
    hardFailureCount: 0,
    warningCount: 0,
    hardFailures: [],
    ...overrides,
  };
}

function delivery(overrides = {}) {
  return {
    policy: "shadow-delivery-v1",
    decision: "candidate",
    reason: "semantic_change",
    externalWriteAuthorized: false,
    ...overrides,
  };
}

function stats(overrides = {}) {
  return {
    inserted: 0,
    duplicates: 1,
    changed: 0,
    restored: 0,
    removed: 0,
    ...overrides,
  };
}

test("valid evidence-backed shadow transcript is marked shadow_valid and carries a change summary", () => {
  const record = buildAcademicShadowRunRecord({
    shadowRunId: "shadow-1",
    startedAtUnix: 100,
    finishedAtUnix: 110,
    beforeEvidence: evidence(),
    afterEvidence: evidence({ semanticFingerprint: "semantic-b", evidenceFingerprint: "evidence-b", worldStateDigest: "world-b" }),
    sourceOutcomes: [
      {
        source: "courses",
        scope: "active_courses",
        requiredForWorkload: true,
        plannedDecision: "refresh",
        status: "verified",
        runId: "run-courses",
        stats: stats({ inserted: 2, duplicates: 5, changed: 1 }),
        replannedAfter: true,
      },
      {
        source: "assignments",
        scope: "active_assignments",
        requiredForWorkload: true,
        plannedDecision: "skip",
        status: "skipped",
      },
      {
        source: "grades",
        scope: "active_grade_items",
        requiredForWorkload: false,
        plannedDecision: "blocked",
        status: "blocked",
        errorCode: "nopermissions",
      },
    ],
    evaluation: evaluation(),
    deliveryDecision: delivery(),
    externalWriteCount: 0,
  });

  assert.equal(record.status, "shadow_valid");
  assert.equal(record.semanticChanged, true);
  assert.equal(record.worldStateChanged, true);
  assert.equal(record.summary.verified, 1);
  assert.equal(record.summary.skipped, 1);
  assert.equal(record.summary.blocked, 1);
  assert.equal(record.summary.externalWriteCount, 0);
  assert.equal(record.summary.deliveryWriteAuthorized, false);
  assert.equal(record.summary.materialChanges, 2);
  assert.equal(record.summary.sourcesWithMaterialChanges, 1);
  assert.equal(record.changes.summary.newEntities, 1);
  assert.equal(record.changes.summary.changedEntities, 1);
});

test("any external write is a shadow policy violation", () => {
  const record = buildAcademicShadowRunRecord({
    shadowRunId: "shadow-2",
    startedAtUnix: 100,
    finishedAtUnix: 101,
    beforeEvidence: evidence(),
    afterEvidence: evidence(),
    evaluation: evaluation(),
    deliveryDecision: delivery(),
    externalWriteCount: 1,
  });

  assert.equal(record.status, "policy_violation");
});

test("write authorization itself is a shadow policy violation even before a write occurs", () => {
  const record = buildAcademicShadowRunRecord({
    shadowRunId: "shadow-2b",
    startedAtUnix: 100,
    finishedAtUnix: 101,
    beforeEvidence: evidence(),
    afterEvidence: evidence(),
    evaluation: evaluation(),
    deliveryDecision: delivery({ externalWriteAuthorized: true }),
    externalWriteCount: 0,
  });

  assert.equal(record.status, "policy_violation");
  assert.equal(record.summary.deliveryWriteAuthorized, true);
});

test("required source failure blocks a valid shadow result", () => {
  const record = buildAcademicShadowRunRecord({
    shadowRunId: "shadow-3",
    startedAtUnix: 100,
    finishedAtUnix: 105,
    beforeEvidence: evidence(),
    afterEvidence: evidence(),
    sourceOutcomes: [{
      source: "assignments",
      requiredForWorkload: true,
      plannedDecision: "refresh",
      status: "failed",
      errorCode: "network_error",
    }],
    evaluation: evaluation(),
    deliveryDecision: delivery({ decision: "suppress", reason: "shadow_evaluation_failed" }),
  });

  assert.equal(record.status, "required_source_failed");
  assert.equal(record.summary.requiredFailures, 1);
  assert.equal(record.changes.summary.materialChanges, 0);
});

test("dependency-blocked planned refresh is a valid transcript outcome", () => {
  const record = buildAcademicShadowRunRecord({
    shadowRunId: "shadow-3b",
    startedAtUnix: 100,
    finishedAtUnix: 105,
    beforeEvidence: evidence(),
    afterEvidence: evidence(),
    sourceOutcomes: [
      {
        source: "assignments",
        requiredForWorkload: true,
        plannedDecision: "refresh",
        status: "failed",
        errorCode: "network_error",
      },
      {
        source: "submissions",
        requiredForWorkload: true,
        plannedDecision: "refresh",
        status: "blocked",
        errorCode: "dependency_failed:assignments",
      },
    ],
    evaluation: evaluation(),
    deliveryDecision: delivery({ decision: "suppress", reason: "shadow_evaluation_failed" }),
  });

  assert.equal(record.status, "required_source_failed");
  assert.equal(record.consistencyFindings.length, 0);
  assert.equal(record.summary.blocked, 1);
});

test("transcript inconsistency is visible instead of silently normalized", () => {
  const record = buildAcademicShadowRunRecord({
    shadowRunId: "shadow-4",
    startedAtUnix: 100,
    finishedAtUnix: 105,
    beforeEvidence: evidence(),
    afterEvidence: evidence(),
    sourceOutcomes: [{
      source: "courses",
      requiredForWorkload: true,
      plannedDecision: "skip",
      status: "verified",
      runId: "should-not-run",
      stats: stats(),
    }],
    evaluation: evaluation(),
    deliveryDecision: delivery(),
  });

  assert.equal(record.status, "invalid_transcript");
  assert.equal(record.consistencyFindings.some((item) => item.code === "skip_plan_executed"), true);
});

test("skipped or blocked outcome cannot carry an execution run ID", () => {
  const record = buildAcademicShadowRunRecord({
    shadowRunId: "shadow-4b",
    startedAtUnix: 100,
    finishedAtUnix: 105,
    beforeEvidence: evidence(),
    afterEvidence: evidence(),
    sourceOutcomes: [{
      source: "grades",
      requiredForWorkload: false,
      plannedDecision: "blocked",
      status: "blocked",
      runId: "unexpected-call",
      errorCode: "nopermissions",
    }],
    evaluation: evaluation(),
    deliveryDecision: delivery(),
  });

  assert.equal(record.status, "invalid_transcript");
  assert.equal(record.consistencyFindings.some((item) => item.code === "nonexecuted_outcome_has_run_id"), true);
});

test("refresh blocked without dependency reason is an invalid transcript", () => {
  const record = buildAcademicShadowRunRecord({
    shadowRunId: "shadow-4c",
    startedAtUnix: 100,
    finishedAtUnix: 105,
    beforeEvidence: evidence(),
    afterEvidence: evidence(),
    sourceOutcomes: [{
      source: "submissions",
      requiredForWorkload: true,
      plannedDecision: "refresh",
      status: "blocked",
      errorCode: "policy_denied",
    }],
    evaluation: evaluation(),
    deliveryDecision: delivery(),
  });

  assert.equal(record.status, "invalid_transcript");
  assert.equal(record.consistencyFindings.some((item) => item.code === "refresh_blocked_without_dependency_reason"), true);
});

test("replay mismatch outranks evaluator success", () => {
  const record = buildAcademicShadowRunRecord({
    shadowRunId: "shadow-5",
    startedAtUnix: 100,
    finishedAtUnix: 101,
    beforeEvidence: evidence(),
    afterEvidence: evidence({ replayMatched: false }),
    evaluation: evaluation(),
    deliveryDecision: delivery(),
  });

  assert.equal(record.status, "invalid_world_state");
});

test("evaluator hard failure is retained in run record", () => {
  const record = buildAcademicShadowRunRecord({
    shadowRunId: "shadow-6",
    startedAtUnix: 100,
    finishedAtUnix: 101,
    beforeEvidence: evidence(),
    afterEvidence: evidence(),
    evaluation: evaluation({
      hardPass: false,
      hardFailureCount: 1,
      hardFailures: [{ code: "missing_expected_action" }],
    }),
    deliveryDecision: delivery({ decision: "suppress", reason: "shadow_evaluation_failed" }),
  });

  assert.equal(record.status, "evaluation_failed");
  assert.deepEqual(record.evaluation.hardFailureCodes, ["missing_expected_action"]);
});

test("nonverified source carrying stats is an invalid transcript", () => {
  const record = buildAcademicShadowRunRecord({
    shadowRunId: "shadow-7",
    startedAtUnix: 100,
    finishedAtUnix: 101,
    beforeEvidence: evidence(),
    afterEvidence: evidence(),
    sourceOutcomes: [{
      source: "assignments",
      plannedDecision: "refresh",
      status: "failed",
      errorCode: "network_error",
      stats: stats(),
    }],
    evaluation: evaluation(),
    deliveryDecision: delivery(),
  });

  assert.equal(record.status, "invalid_transcript");
  assert.equal(record.consistencyFindings.some((item) => item.code === "nonverified_outcome_has_stats"), true);
});
