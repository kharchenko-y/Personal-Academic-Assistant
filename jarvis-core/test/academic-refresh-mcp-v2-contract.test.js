import test from "node:test";
import assert from "node:assert/strict";
import {
  ACADEMIC_REFRESH_MCP_WIRE_V2_VERSION,
  AcademicRefreshMcpContractError,
  buildAcademicWireObject,
  buildAcademicWireObjectV2,
  buildAdapterFailureWireObjectV2,
  buildRuntimeBoundary,
  toolResultFromPublicObjectV2,
  validatePublicWireObject,
  validatePublicWireObjectV2,
} from "../src/mcp/academic-refresh-contract.js";

function runtimeBoundary() {
  return buildRuntimeBoundary({
    storeRole: "test",
    calendarMode: "disabled",
    gmailMode: "disabled",
  }, {
    representations: { moodle: "represented", calendar: "disabled", gmail: "disabled" },
  });
}

function emptyCollection() {
  return { available: true, total: 0, retained: 0, truncated: false, items: [] };
}

function reviewCollection() {
  return {
    available: true,
    version: "academic-deadline-review-v1",
    policyId: "academic-deadline-review-policy-v1",
    generatedAtUnix: 10_000,
    scope: "existing_detector_evidence_among_outstanding_assignments_current_local_snapshot",
    academicTimeZone: "Europe/Vilnius",
    total: 1,
    retained: 1,
    omitted: 0,
    truncated: false,
    absenceClaimAllowed: false,
    rawTemporalActionRequired: { overdue: 1, dueWithin24Hours: 0 },
    planningApplicableReview: { overdue: 1, dueWithin24Hours: 0 },
    remainderNotPlanningApplicable: { overdue: 0, dueWithin24Hours: 0 },
    items: [{
      assignmentId: 1,
      courseId: 10,
      courseName: "Arqus",
      name: "Practice Reflection until 21st of December",
      actionState: "action_required",
      rawTiming: "overdue_open",
      effectiveDeadlineUnix: 9_000,
      deadlineKind: "due",
      sourceConflictKind: "title_structured_deadline_conflict",
      detectionConfidence: "high",
      planningApplicability: "applicable_current_effective_deadline",
      reviewRequired: true,
      winnerSelected: false,
      urgencyAdjustmentAuthorized: false,
    }],
  };
}

function actionItem({
  kind = "assignment",
  id = 1,
  courseId = 10,
  actionState = "action_required",
  timing = "overdue_open",
  effectiveDeadlineUnix = 9_000,
  deadlineKind = "due",
  sourceQueue = "dated",
  sourceConflictPresent = false,
} = {}) {
  return {
    kind,
    id,
    courseId,
    courseName: "Arqus",
    name: kind === "assignment" ? "Practice Reflection until 21st of December" : "Quiz collision",
    actionState: kind === "assignment" ? actionState : null,
    timing,
    timestampUnix: effectiveDeadlineUnix,
    opensUnix: null,
    effectiveDeadlineUnix: kind === "assignment" ? effectiveDeadlineUnix : null,
    deadlineKind: kind === "assignment" ? deadlineKind : null,
    completionState: kind === "assignment" ? "not_submitted" : null,
    providerStatus: kind === "assignment" ? "new" : null,
    sourceQueue,
    sourceConflictPresent,
  };
}

function actionCollection(items) {
  return {
    available: true,
    total: items.length,
    retained: items.length,
    truncated: false,
    items,
  };
}

function source(sourceId, coverageClaim) {
  return {
    sourceId,
    status: "fresh_verified",
    refreshAttempted: false,
    refreshSucceeded: false,
    lastVerifiedAtUnix: 9_900,
    ageSeconds: 100,
    freshnessState: "fresh",
    coverageClaim,
    absenceClaimAllowed: false,
    limitations: [],
  };
}

function coreV2() {
  const compatible = { state: "compatible", reasonCodes: [] };
  return {
    version: "academic-refresh-v2",
    outcome: "success",
    generatedAtUnix: 10_000,
    readSemantics: {
      mode: "read_current_admitted_state",
      providerAcquisitionPerformed: false,
      checkpointComparisonPerformed: false,
      temporalDeltaComputed: false,
      noChangesClaimAllowed: false,
      generatedAtUnixMeaning: "evaluation_materialization_time",
      sourceLastVerifiedAtUnixMeaning: "provider_verification_time_when_available",
    },
    sourceSnapshot: {
      readModelVersion: "morning-shadow-read-model-v5",
      briefVersion: "morning-shadow-v5",
      sourceHealthVersion: "morning-source-health-v1",
    },
    coverage: {
      dimension: "admitted_read_health_view",
      state: "complete",
      semanticAcademicCoverage: "not_proven",
      gmailSemanticCoverage: "not_proven",
      gmailForwardingTeamsCoverage: "not_proven",
      globalAbsenceClaimAllowed: false,
      sourceOrder: ["moodle", "calendar", "gmail"],
      freshVerifiedSources: ["moodle", "calendar", "gmail"],
      limitedSources: [],
    },
    sourceHealthCompatibility: {
      version: "academic-refresh-source-health-compatibility-v1",
      producerVersion: "morning-source-health-v1",
      olderConsumerDomainsWidened: false,
      sources: ["moodle", "calendar", "gmail"].map((sourceId) => ({
        sourceId,
        academicRefreshV1: compatible,
        morningBriefSourceHealthAdapterV1: compatible,
        morningBriefReasoningProjectionV1: compatible,
      })),
    },
    sources: [
      source("moodle", "moodle_world_state_bounded_scopes"),
      source("calendar", "calendar_world_state_bounded_scopes"),
      source("gmail", "gmail_query_scope_only"),
    ],
    currentAdmittedState: {
      moodle: {
        urgentItems: emptyCollection(),
        nextActions: emptyCollection(),
        announcements: emptyCollection(),
        signals: { available: true, activityCompletion: null, courseUpdates: null },
        deadlineConflictReviews: reviewCollection(),
      },
      calendar: {
        schedule: { available: false },
        referenceSchedule: { available: false },
      },
      gmail: {
        mode: "health_only",
        semanticContentAvailable: false,
        semanticRecognitionAuthorized: false,
        semanticItems: [],
      },
    },
    safetyContext: {
      viewClass: "scoped_read_current_admitted_state",
      rds3ReasoningProjectionEquivalent: false,
      selectedCandidateEnvelope: "content_only",
      contextPackSelectionPerformed: false,
      contextPackAuthorityWidened: false,
      contextPackWithheldPayloadReintroduced: false,
      omittedEvidence: [
        { family: "morning.conflicts", state: "not_included_not_absent" },
        { family: "morning.limitations", state: "not_included_not_absent" },
        { family: "morning.cross_source_academic", state: "not_included_not_absent" },
        { family: "morning.manual_commitments", state: "not_included_not_absent" },
      ],
    },
    warnings: [{ sourceId: "gmail", code: "gmail_semantic_content_not_authorized" }],
  };
}

test("v2 wire explicitly carries review inventory and retains conflict noncoverage marker", () => {
  const wire = buildAcademicWireObjectV2({ academicRefresh: coreV2(), runtimeBoundary: runtimeBoundary() });
  assert.equal(wire.version, ACADEMIC_REFRESH_MCP_WIRE_V2_VERSION);
  assert.equal(wire.academicRefresh.version, "academic-refresh-v2");
  assert.equal(wire.academicRefresh.currentAdmittedState.moodle.deadlineConflictReviews.total, 1);
  assert.deepEqual(
    wire.academicRefresh.safetyContext.omittedEvidence[0],
    { family: "morning.conflicts", state: "not_included_not_absent" },
  );
  assert.deepEqual(validatePublicWireObjectV2(wire), wire);
});

test("v2 structured/text result validates one explicit v2 object", () => {
  const wire = buildAcademicWireObjectV2({ academicRefresh: coreV2(), runtimeBoundary: runtimeBoundary() });
  const result = toolResultFromPublicObjectV2(wire);
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.version, "academic-refresh-mcp-wire-v2");
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
});

test("legacy v1 validator rejects v2 wire and v2 validator rejects v1 wire", () => {
  const v2 = buildAcademicWireObjectV2({ academicRefresh: coreV2(), runtimeBoundary: runtimeBoundary() });
  assert.throws(() => validatePublicWireObject(v2), AcademicRefreshMcpContractError);

  const v1core = structuredClone(coreV2());
  v1core.version = "academic-refresh-v1";
  delete v1core.currentAdmittedState.moodle.deadlineConflictReviews;
  const v1 = buildAcademicWireObject({ academicRefresh: v1core, runtimeBoundary: runtimeBoundary() });
  assert.throws(() => validatePublicWireObjectV2(v1), AcademicRefreshMcpContractError);
});

test("v2 wire rejects silent removal or authority widening of review contract", () => {
  const missing = coreV2();
  delete missing.currentAdmittedState.moodle.deadlineConflictReviews;
  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: missing, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );

  const widened = coreV2();
  widened.currentAdmittedState.moodle.deadlineConflictReviews.absenceClaimAllowed = true;
  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: widened, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );

  const winner = coreV2();
  winner.currentAdmittedState.moodle.deadlineConflictReviews.items[0].winnerSelected = true;
  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: winner, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );
});

test("v2 wire validates review arithmetic and exact retained/omitted semantics", () => {
  const badArithmetic = coreV2();
  badArithmetic.currentAdmittedState.moodle.deadlineConflictReviews.remainderNotPlanningApplicable.overdue = 1;
  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: badArithmetic, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );

  const badOmission = coreV2();
  badOmission.currentAdmittedState.moodle.deadlineConflictReviews.omitted = 1;
  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: badOmission, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );
});

test("v2 wire rejects review snapshot drift, duplicate identities and impossible applicable relations", () => {
  const drift = coreV2();
  drift.currentAdmittedState.moodle.deadlineConflictReviews.generatedAtUnix += 1;
  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: drift, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );

  const duplicate = coreV2();
  const original = duplicate.currentAdmittedState.moodle.deadlineConflictReviews.items[0];
  duplicate.currentAdmittedState.moodle.deadlineConflictReviews.total = 2;
  duplicate.currentAdmittedState.moodle.deadlineConflictReviews.retained = 2;
  duplicate.currentAdmittedState.moodle.deadlineConflictReviews.items = [
    original,
    { ...original },
  ];
  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: duplicate, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );

  const impossible = coreV2();
  impossible.currentAdmittedState.moodle.deadlineConflictReviews.items[0].deadlineKind = "extension";
  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: impossible, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );
});

test("v2 wire enforces the producer total ceiling even when retained rows remain bounded", () => {
  const oversized = coreV2();
  oversized.currentAdmittedState.moodle.deadlineConflictReviews.total = 513;
  oversized.currentAdmittedState.moodle.deadlineConflictReviews.omitted = 512;
  oversized.currentAdmittedState.moodle.deadlineConflictReviews.truncated = true;
  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: oversized, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );
});

test("v2 wire rejects coherently dropped retained rows below the review cap", () => {
  const one = coreV2();
  one.currentAdmittedState.moodle.deadlineConflictReviews.items = [];
  one.currentAdmittedState.moodle.deadlineConflictReviews.retained = 0;
  one.currentAdmittedState.moodle.deadlineConflictReviews.omitted = 1;
  one.currentAdmittedState.moodle.deadlineConflictReviews.truncated = true;
  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: one, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );

  const twentyFour = coreV2();
  const template = twentyFour.currentAdmittedState.moodle.deadlineConflictReviews.items[0];
  const items = Array.from({ length: 23 }, (_, index) => ({
    ...template,
    assignmentId: index + 1,
    courseId: 100 + index,
    planningApplicability: "not_applicable_invalid_hint",
  }));
  twentyFour.currentAdmittedState.moodle.deadlineConflictReviews.total = 24;
  twentyFour.currentAdmittedState.moodle.deadlineConflictReviews.retained = 23;
  twentyFour.currentAdmittedState.moodle.deadlineConflictReviews.omitted = 1;
  twentyFour.currentAdmittedState.moodle.deadlineConflictReviews.truncated = true;
  twentyFour.currentAdmittedState.moodle.deadlineConflictReviews.items = items;
  twentyFour.currentAdmittedState.moodle.deadlineConflictReviews.planningApplicableReview.overdue = 0;
  twentyFour.currentAdmittedState.moodle.deadlineConflictReviews.remainderNotPlanningApplicable.overdue = 1;
  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: twentyFour, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );
});

test("v2 wire binds applicable counts to available review rows and enforces resource ceilings", () => {
  const zeroed = coreV2();
  zeroed.currentAdmittedState.moodle.deadlineConflictReviews.rawTemporalActionRequired.overdue = 0;
  zeroed.currentAdmittedState.moodle.deadlineConflictReviews.planningApplicableReview.overdue = 0;
  zeroed.currentAdmittedState.moodle.deadlineConflictReviews.remainderNotPlanningApplicable.overdue = 0;
  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: zeroed, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );

  const oversized = coreV2();
  oversized.currentAdmittedState.moodle.deadlineConflictReviews.rawTemporalActionRequired.overdue = 999;
  oversized.currentAdmittedState.moodle.deadlineConflictReviews.planningApplicableReview.overdue = 1;
  oversized.currentAdmittedState.moodle.deadlineConflictReviews.remainderNotPlanningApplicable.overdue = 998;
  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: oversized, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );
});

test("v2 wire rejects count permutation and decision-state drift visible in retained review rows", () => {
  const swapped = coreV2();
  swapped.currentAdmittedState.moodle.deadlineConflictReviews.rawTemporalActionRequired = {
    overdue: 0,
    dueWithin24Hours: 1,
  };
  swapped.currentAdmittedState.moodle.deadlineConflictReviews.planningApplicableReview = {
    overdue: 0,
    dueWithin24Hours: 1,
  };
  swapped.currentAdmittedState.moodle.deadlineConflictReviews.remainderNotPlanningApplicable = {
    overdue: 0,
    dueWithin24Hours: 0,
  };
  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: swapped, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );

  const stateDrift = coreV2();
  stateDrift.currentAdmittedState.moodle.deadlineConflictReviews.items[0].actionState = "manual_check";
  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: stateDrift, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );
});

test("v2 wire rejects conflict_review on a quiz sharing assignment ids", () => {
  const value = coreV2();
  const quiz = actionItem({
    kind: "quiz",
    sourceQueue: "conflict_review",
    sourceConflictPresent: false,
  });
  value.currentAdmittedState.moodle.urgentItems = actionCollection([quiz]);
  value.currentAdmittedState.moodle.nextActions = actionCollection([quiz]);
  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: value, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );
});

test("v2 wire rejects visible assignment fields that contradict a retained review item", () => {
  const value = coreV2();
  const action = actionItem({
    sourceQueue: "conflict_review",
    sourceConflictPresent: true,
    actionState: "manual_check",
    timing: "upcoming",
  });
  value.currentAdmittedState.moodle.urgentItems = actionCollection([action]);
  value.currentAdmittedState.moodle.nextActions = actionCollection([action]);
  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: value, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );
});

test("v2 wire rejects non-representable base-extension review timestamps", () => {
  const value = coreV2();
  const item = value.currentAdmittedState.moodle.deadlineConflictReviews.items[0];
  item.planningApplicability = "base_conflict_under_extension";
  item.deadlineKind = "extension";
  item.effectiveDeadlineUnix = 9_000_000_000_000;
  value.currentAdmittedState.moodle.deadlineConflictReviews.planningApplicableReview.overdue = 0;
  value.currentAdmittedState.moodle.deadlineConflictReviews.remainderNotPlanningApplicable.overdue = 1;
  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: value, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );
});

test("v2 adapter failures carry v2 wire version with no v1 downgrade", () => {
  const wire = buildAdapterFailureWireObjectV2({
    runtimeBoundary: runtimeBoundary(),
    stage: "core",
    code: "internal_transport_error",
    domainCode: null,
  });
  assert.equal(wire.version, "academic-refresh-mcp-wire-v2");
  assert.equal(wire.kind, "adapter_failure");
  assert.deepEqual(validatePublicWireObjectV2(wire), wire);
});


test("v2 wire rejects computed zero when an untruncated visible assignment still carries warning evidence", () => {
  const value = coreV2();
  value.currentAdmittedState.moodle.deadlineConflictReviews = {
    ...value.currentAdmittedState.moodle.deadlineConflictReviews,
    total: 0,
    retained: 0,
    omitted: 0,
    truncated: false,
    rawTemporalActionRequired: { overdue: 0, dueWithin24Hours: 0 },
    planningApplicableReview: { overdue: 0, dueWithin24Hours: 0 },
    remainderNotPlanningApplicable: { overdue: 0, dueWithin24Hours: 0 },
    items: [],
  };
  const visible = actionItem({
    sourceQueue: "dated",
    sourceConflictPresent: true,
  });
  value.currentAdmittedState.moodle.urgentItems = actionCollection([visible]);
  value.currentAdmittedState.moodle.nextActions = actionCollection([visible]);

  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: value, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );
});

test("v2 wire permits zero review when no visible assignment carries warning evidence", () => {
  const value = coreV2();
  value.currentAdmittedState.moodle.deadlineConflictReviews = {
    ...value.currentAdmittedState.moodle.deadlineConflictReviews,
    total: 0,
    retained: 0,
    omitted: 0,
    truncated: false,
    rawTemporalActionRequired: { overdue: 0, dueWithin24Hours: 0 },
    planningApplicableReview: { overdue: 0, dueWithin24Hours: 0 },
    remainderNotPlanningApplicable: { overdue: 0, dueWithin24Hours: 0 },
    items: [],
  };
  value.currentAdmittedState.moodle.urgentItems = actionCollection([
    actionItem({ sourceQueue: "dated", sourceConflictPresent: false }),
  ]);
  value.currentAdmittedState.moodle.nextActions = emptyCollection();

  const wire = buildAcademicWireObjectV2({ academicRefresh: value, runtimeBoundary: runtimeBoundary() });
  assert.equal(wire.academicRefresh.currentAdmittedState.moodle.deadlineConflictReviews.total, 0);
});

test("v2 wire rejects zero raw/remainder counts for retained action-required non-applicable rows", () => {
  const value = coreV2();
  const review = value.currentAdmittedState.moodle.deadlineConflictReviews;
  review.items[0].planningApplicability = "not_applicable_invalid_hint";
  review.rawTemporalActionRequired = { overdue: 0, dueWithin24Hours: 0 };
  review.planningApplicableReview = { overdue: 0, dueWithin24Hours: 0 };
  review.remainderNotPlanningApplicable = { overdue: 0, dueWithin24Hours: 0 };

  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: value, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );
});

test("v2 wire rejects truncated applicable residual larger than omitted rows", () => {
  const value = coreV2();
  const review = value.currentAdmittedState.moodle.deadlineConflictReviews;
  const template = review.items[0];
  review.total = 25;
  review.retained = 24;
  review.omitted = 1;
  review.truncated = true;
  review.items = Array.from({ length: 24 }, (_, index) => ({
    ...template,
    assignmentId: index + 1,
    courseId: 100 + index,
    actionState: "manual_check",
    rawTiming: "upcoming",
    planningApplicability: "not_applicable_invalid_hint",
  }));
  review.rawTemporalActionRequired = { overdue: 25, dueWithin24Hours: 0 };
  review.planningApplicableReview = { overdue: 25, dueWithin24Hours: 0 };
  review.remainderNotPlanningApplicable = { overdue: 0, dueWithin24Hours: 0 };

  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: value, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );
});

test("v2 wire permits at most one hidden applicable row when exactly one row is omitted", () => {
  const value = coreV2();
  const review = value.currentAdmittedState.moodle.deadlineConflictReviews;
  const template = review.items[0];
  review.total = 25;
  review.retained = 24;
  review.omitted = 1;
  review.truncated = true;
  review.items = Array.from({ length: 24 }, (_, index) => ({
    ...template,
    assignmentId: index + 1,
    courseId: 100 + index,
    actionState: "manual_check",
    rawTiming: "upcoming",
    planningApplicability: "not_applicable_invalid_hint",
  }));
  review.rawTemporalActionRequired = { overdue: 1, dueWithin24Hours: 0 };
  review.planningApplicableReview = { overdue: 1, dueWithin24Hours: 0 };
  review.remainderNotPlanningApplicable = { overdue: 0, dueWithin24Hours: 0 };

  const wire = buildAcademicWireObjectV2({ academicRefresh: value, runtimeBoundary: runtimeBoundary() });
  assert.equal(wire.academicRefresh.currentAdmittedState.moodle.deadlineConflictReviews.omitted, 1);
});

test("v2 wire rejects displayed timestamp drift for retained applicable review", () => {
  const value = coreV2();
  const visible = actionItem({
    sourceQueue: "conflict_review",
    sourceConflictPresent: true,
  });
  visible.timestampUnix = 999_999;
  value.currentAdmittedState.moodle.urgentItems = actionCollection([visible]);
  value.currentAdmittedState.moodle.nextActions = actionCollection([visible]);

  assert.throws(
    () => buildAcademicWireObjectV2({ academicRefresh: value, runtimeBoundary: runtimeBoundary() }),
    AcademicRefreshMcpContractError,
  );
});

test("v2 wire rejects displayed timestamp drift for retained base-extension and non-applicable rows", () => {
  for (const planningApplicability of ["base_conflict_under_extension", "not_applicable_invalid_hint"]) {
    const value = coreV2();
    const review = value.currentAdmittedState.moodle.deadlineConflictReviews;
    review.items[0].planningApplicability = planningApplicability;
    review.planningApplicableReview.overdue = 0;
    review.remainderNotPlanningApplicable.overdue = 1;
    if (planningApplicability === "base_conflict_under_extension") {
      review.items[0].deadlineKind = "extension";
    }

    const visible = actionItem({
      sourceQueue: "dated",
      sourceConflictPresent: true,
      deadlineKind: planningApplicability === "base_conflict_under_extension" ? "extension" : "due",
    });
    visible.timestampUnix = 999_999;
    value.currentAdmittedState.moodle.urgentItems = actionCollection([visible]);
    value.currentAdmittedState.moodle.nextActions = actionCollection([visible]);

    assert.throws(
      () => buildAcademicWireObjectV2({ academicRefresh: value, runtimeBoundary: runtimeBoundary() }),
      AcademicRefreshMcpContractError,
      planningApplicability,
    );
  }
});
