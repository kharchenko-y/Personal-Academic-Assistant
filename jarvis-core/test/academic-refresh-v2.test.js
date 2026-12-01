import assert from "node:assert/strict";
import test from "node:test";
import {
  ACADEMIC_REFRESH_V2_VERSION,
  buildAcademicRefreshV1,
  buildAcademicRefreshV2,
} from "../src/academic/academic-refresh.js";

const GENERATED_AT = 20_000;
const SOURCE_KEYS = ["moodle", "gmail", "calendar", "manual"];
const COVERAGE = {
  moodle: "moodle_world_state_bounded_scopes",
  calendar: "calendar_world_state_bounded_scopes",
  gmail: "gmail_query_scope_only",
  manual: "manual_commitments_world_state",
};

function record(sourceId) {
  return {
    sourceId,
    status: sourceId === "manual" ? "not_connected" : "fresh_verified",
    refreshAttempted: false,
    refreshSucceeded: false,
    lastVerifiedAtUnix: sourceId === "manual" ? null : 19_900,
    ageSeconds: sourceId === "manual" ? null : 100,
    freshnessState: sourceId === "manual" ? "unknown" : "fresh",
    coverageClaim: sourceId === "manual" ? null : COVERAGE[sourceId],
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
    limitations: sourceId === "manual" ? ["source_not_connected"] : [],
  };
}

function sourceHealth() {
  const sources = Object.fromEntries(SOURCE_KEYS.map((sourceId) => [sourceId, record(sourceId)]));
  return {
    version: "morning-source-health-v1",
    generatedAtUnix: GENERATED_AT,
    overallHealth: "healthy",
    sources,
  };
}

function zeroReview() {
  return {
    version: "academic-deadline-review-v1",
    policyId: "academic-deadline-review-policy-v1",
    generatedAtUnix: GENERATED_AT,
    scope: "existing_detector_evidence_among_outstanding_assignments_current_local_snapshot",
    academicTimeZone: "Europe/Vilnius",
    maxRetainedItems: 24,
    absenceClaimAllowed: false,
    total: 0,
    retained: 0,
    omitted: 0,
    truncated: false,
    rawTemporalActionRequired: { overdue: 0, dueWithin24Hours: 0 },
    planningApplicableReview: { overdue: 0, dueWithin24Hours: 0 },
    remainderNotPlanningApplicable: { overdue: 0, dueWithin24Hours: 0 },
    decisions: [],
    items: [],
  };
}

function conflictEvidence() {
  return {
    kind: "title_structured_deadline_conflict",
    confidence: "high",
    providerFactPreserved: true,
    titleHint: { day: 21, month: 12, text: "until 21st of December" },
    structured: { field: "due", unix: 20_500, iso: new Date(20_500 * 1000).toISOString() },
  };
}

function oneReview() {
  const item = {
    assignmentId: "a1",
    courseId: "c1",
    courseName: "Synthetic Course",
    name: "Assignment until 21st of December",
    actionState: "action_required",
    rawTiming: "due_within_24h",
    effectiveDeadlineUnix: 20_500,
    deadlineKind: "due",
    sourceConflictKind: "title_structured_deadline_conflict",
    detectionConfidence: "high",
    planningApplicability: "applicable_current_effective_deadline",
    reviewRequired: true,
    winnerSelected: false,
    urgencyAdjustmentAuthorized: false,
  };
  return {
    version: "academic-deadline-review-v1",
    policyId: "academic-deadline-review-policy-v1",
    generatedAtUnix: GENERATED_AT,
    scope: "existing_detector_evidence_among_outstanding_assignments_current_local_snapshot",
    academicTimeZone: "Europe/Vilnius",
    maxRetainedItems: 24,
    absenceClaimAllowed: false,
    total: 1,
    retained: 1,
    omitted: 0,
    truncated: false,
    rawTemporalActionRequired: { overdue: 0, dueWithin24Hours: 1 },
    planningApplicableReview: { overdue: 0, dueWithin24Hours: 1 },
    remainderNotPlanningApplicable: { overdue: 0, dueWithin24Hours: 0 },
    decisions: [{ identity: "c1::a1", ...item }],
    items: [item],
  };
}

function action({
  id = "a1",
  sourceQueue = "dated",
  sourceConflict = null,
} = {}) {
  return {
    kind: "assignment",
    id,
    courseId: "c1",
    courseName: "Synthetic Course",
    name: id === "a1" ? "Assignment until 21st of December" : "Other assignment",
    actionState: "action_required",
    timing: "due_within_24h",
    timestampUnix: 20_500,
    opensUnix: null,
    effectiveDeadlineUnix: 20_500,
    deadlineKind: "due",
    completionState: "not_submitted",
    providerStatus: "new",
    sourceQueue,
    sourceConflict,
  };
}

function emptySchedule() {
  return {
    timed: [],
    allDay: [],
    conflicts: [],
    totalTimed: 0,
    totalAllDay: 0,
    totalConflicts: 0,
  };
}

function makeModel({
  review = zeroReview(),
  morningReview = undefined,
  sourceConflicts = [],
  urgentItems = [],
  nextActions = [],
} = {}) {
  const health = sourceHealth();
  const mirroredReview = morningReview === undefined ? structuredClone(review) : morningReview;
  return {
    version: "morning-shadow-read-model-v5",
    generatedAtUnix: GENERATED_AT,
    academic: {
      brief: {
        deadlineReview: review,
        summary: {
          actionRequired: Math.max(
            review.rawTemporalActionRequired.overdue + review.rawTemporalActionRequired.dueWithin24Hours,
            review.decisions.filter((item) => item.actionState === "action_required").length,
          ),
          overdueActionRequired: review.rawTemporalActionRequired.overdue,
          dueWithin24HoursActionRequired: review.rawTemporalActionRequired.dueWithin24Hours,
        },
      },
    },
    sourceHealth: health,
    morning: {
      version: "morning-shadow-v5",
      generatedAtUnix: GENERATED_AT,
      freshness: "fresh",
      sourceHealthVersion: "morning-source-health-v1",
      sourceHealth: structuredClone(health.sources),
      calendarFreshness: null,
      sourceConflicts,
      deadlineReview: mirroredReview,
      limitations: [],
      urgentItems,
      nextActions,
      crossSourceAcademic: null,
      schedule: null,
      referenceSchedule: null,
      manualCommitments: null,
      announcements: [],
      summary: {
        activeCourses: 1,
        actionRequired: Math.max(
          review.rawTemporalActionRequired.overdue + review.rawTemporalActionRequired.dueWithin24Hours,
          review.decisions.filter((item) => item.actionState === "action_required").length,
        ),
        studentComplete: 0,
        overdue: review.rawTemporalActionRequired.overdue,
        dueWithin24Hours: review.rawTemporalActionRequired.dueWithin24Hours,
        quizClosingWithin24Hours: 0,
        undatedActions: 0,
        sourceConflicts: sourceConflicts.length,
        announcementsWithin24Hours: 0,
        calendarTimedVisible: null,
        calendarAllDayVisible: null,
        calendarTimedConflicts: null,
        calendarReferenceTimedVisible: null,
        calendarReferenceAllDayVisible: null,
        manualRequired: null,
        manualOptional: null,
        manualUnknownObligation: null,
        crossSourceLinkedOccurrences: null,
        crossSourceConflicts: null,
        crossSourceCritical: null,
        crossSourceHigh: null,
        crossSourceUnresolved: null,
      },
      signals: { activityCompletion: null, courseUpdates: null },
    },
    gmail: {
      version: "gmail-readonly-read-model-v1",
      semanticContentAvailable: false,
      semanticRecognitionAuthorized: false,
      instructionAuthority: "none",
      externalWriteAuthorized: false,
    },
  };
}

test("v2 permits a validated computed zero without claiming absence", () => {
  const output = buildAcademicRefreshV2({ morningShadowReadModel: makeModel() });
  assert.equal(output.version, ACADEMIC_REFRESH_V2_VERSION);
  assert.equal(output.outcome, "success");
  assert.deepEqual(output.currentAdmittedState.moodle.deadlineConflictReviews, {
    available: true,
    version: "academic-deadline-review-v1",
    policyId: "academic-deadline-review-policy-v1",
    generatedAtUnix: GENERATED_AT,
    scope: "existing_detector_evidence_among_outstanding_assignments_current_local_snapshot",
    academicTimeZone: "Europe/Vilnius",
    total: 0,
    retained: 0,
    omitted: 0,
    truncated: false,
    absenceClaimAllowed: false,
    rawTemporalActionRequired: { overdue: 0, dueWithin24Hours: 0 },
    planningApplicableReview: { overdue: 0, dueWithin24Hours: 0 },
    remainderNotPlanningApplicable: { overdue: 0, dueWithin24Hours: 0 },
    items: [],
  });
});

test("v2 exposes applicable review independently of action-list capacity", () => {
  const conflict = conflictEvidence();
  const review = oneReview();
  review.rawTemporalActionRequired.dueWithin24Hours = 2;
  review.remainderNotPlanningApplicable.dueWithin24Hours = 1;
  const other = action({ id: "a2" });
  const model = makeModel({
    review,
    sourceConflicts: [{
      assignmentId: "a1",
      courseId: "c1",
      courseName: "Synthetic Course",
      name: "Assignment until 21st of December",
      conflict,
    }],
    urgentItems: [
      action({ id: "a1", sourceQueue: "conflict_review", sourceConflict: conflict }),
      other,
    ],
    nextActions: [other],
  });

  const output = buildAcademicRefreshV2({ morningShadowReadModel: model });
  assert.equal(output.outcome, "success");
  assert.equal(output.currentAdmittedState.moodle.nextActions.items.some((item) => item.id === "a1"), false);
  assert.equal(output.currentAdmittedState.moodle.deadlineConflictReviews.total, 1);
  assert.equal(output.currentAdmittedState.moodle.deadlineConflictReviews.items[0].assignmentId, "a1");
  assert.equal(output.currentAdmittedState.moodle.urgentItems.items[0].sourceQueue, "conflict_review");
});

test("v2 missing deadlineReview capability is bounded failure, never empty success", () => {
  const model = makeModel();
  delete model.academic.brief.deadlineReview;
  delete model.morning.deadlineReview;
  const output = buildAcademicRefreshV2({ morningShadowReadModel: model });
  assert.deepEqual(output, {
    version: "academic-refresh-v2",
    outcome: "failed",
    failure: { code: "invalid_input" },
  });
});

test("v2 rejects divergent Academic Brief and Morning review copies", () => {
  const review = zeroReview();
  const morningReview = structuredClone(review);
  morningReview.rawTemporalActionRequired.overdue = 1;
  const output = buildAcademicRefreshV2({ morningShadowReadModel: makeModel({ review, morningReview }) });
  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "inconsistent_snapshot");
});

test("v2 rejects tampered review arithmetic", () => {
  const review = zeroReview();
  review.rawTemporalActionRequired.overdue = 1;
  const output = buildAcademicRefreshV2({ morningShadowReadModel: makeModel({ review }) });
  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "inconsistent_snapshot");
});

test("v2 rejects a producer decision without canonical conflict correspondence", () => {
  const output = buildAcademicRefreshV2({
    morningShadowReadModel: makeModel({
      review: oneReview(),
      sourceConflicts: [],
      urgentItems: [],
      nextActions: [],
    }),
  });
  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "inconsistent_snapshot");
});

test("v2 rejects conflict_review queue when full producer decision is not applicable", () => {
  const conflict = conflictEvidence();
  const review = oneReview();
  review.decisions[0].planningApplicability = "not_applicable_invalid_hint";
  review.items[0].planningApplicability = "not_applicable_invalid_hint";
  review.planningApplicableReview.dueWithin24Hours = 0;
  review.remainderNotPlanningApplicable.dueWithin24Hours = 1;
  const output = buildAcademicRefreshV2({
    morningShadowReadModel: makeModel({
      review,
      sourceConflicts: [{
        assignmentId: "a1",
        courseId: "c1",
        courseName: "Synthetic Course",
        name: "Assignment until 21st of December",
        conflict,
      }],
      urgentItems: [action({ sourceQueue: "conflict_review", sourceConflict: conflict })],
      nextActions: [action({ sourceQueue: "conflict_review", sourceConflict: conflict })],
    }),
  });
  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "inconsistent_snapshot");
});

test("canonical conflict safety overflow remains a bounded v2 failure", () => {
  const sourceConflicts = Array.from({ length: 25 }, (_, index) => ({
    assignmentId: `item-${index}`,
    courseId: `course-${index}`,
    courseName: `Course ${index}`,
    name: `Assignment ${index}`,
    conflict: {
      kind: "title_structured_deadline_conflict",
      confidence: "high",
      providerFactPreserved: true,
      titleHint: { day: 21, month: 12, text: "until 21st December" },
      structured: { field: "due", unix: 20_500 + index, iso: new Date((20_500 + index) * 1000).toISOString() },
    },
  }));
  const output = buildAcademicRefreshV2({
    morningShadowReadModel: makeModel({ review: zeroReview(), sourceConflicts }),
  });
  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "resource_limit_exceeded");
});

test("stale retained source health stays stale while deadline review remains visible", () => {
  const conflict = conflictEvidence();
  const review = oneReview();
  const model = makeModel({
    review,
    sourceConflicts: [{
      assignmentId: "a1",
      courseId: "c1",
      courseName: "Synthetic Course",
      name: "Assignment until 21st of December",
      conflict,
    }],
    urgentItems: [action({ sourceQueue: "conflict_review", sourceConflict: conflict })],
    nextActions: [action({ sourceQueue: "conflict_review", sourceConflict: conflict })],
  });
  for (const target of [model.sourceHealth.sources.moodle, model.morning.sourceHealth.moodle]) {
    target.status = "stale_verified";
    target.freshnessState = "expired";
    target.limitations = ["verified_state_stale"];
  }
  model.sourceHealth.overallHealth = "degraded";

  const output = buildAcademicRefreshV2({ morningShadowReadModel: model });
  assert.equal(output.outcome, "success");
  assert.equal(output.sources.find((item) => item.sourceId === "moodle").status, "stale_verified");
  assert.equal(output.currentAdmittedState.moodle.deadlineConflictReviews.total, 1);
  assert.equal(output.currentAdmittedState.moodle.deadlineConflictReviews.absenceClaimAllowed, false);
});

test("v2 rejects a coherently dropped retained review row below the cap", () => {
  const review = oneReview();
  review.items = [];
  review.retained = 0;
  review.omitted = 1;
  review.truncated = true;
  const output = buildAcademicRefreshV2({ morningShadowReadModel: makeModel({ review }) });
  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "inconsistent_snapshot");
});

test("v2 rejects a dropped retained row when total exactly fills the 24-item cap", () => {
  const base = oneReview();
  const templateDecision = base.decisions[0];
  const templateItem = base.items[0];
  const decisions = Array.from({ length: 24 }, (_, index) => ({
    ...templateDecision,
    identity: `c${index}::a${index}`,
    assignmentId: `a${index}`,
    courseId: `c${index}`,
    planningApplicability: "not_applicable_invalid_hint",
  }));
  const items = decisions.slice(0, 23).map(({ identity, ...item }) => ({ ...item }));
  const review = {
    ...base,
    total: 24,
    retained: 23,
    omitted: 1,
    truncated: true,
    rawTemporalActionRequired: { overdue: 0, dueWithin24Hours: 0 },
    planningApplicableReview: { overdue: 0, dueWithin24Hours: 0 },
    remainderNotPlanningApplicable: { overdue: 0, dueWithin24Hours: 0 },
    decisions,
    items,
  };
  const output = buildAcademicRefreshV2({ morningShadowReadModel: makeModel({ review }) });
  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "inconsistent_snapshot");
});

test("v2 rejects review counts that are arithmetically balanced but disagree with producer decisions", () => {
  const review = oneReview();
  review.rawTemporalActionRequired.dueWithin24Hours = 0;
  review.planningApplicableReview.dueWithin24Hours = 0;
  review.remainderNotPlanningApplicable.dueWithin24Hours = 0;
  const model = makeModel({ review });
  model.academic.brief.summary.dueWithin24HoursActionRequired = 0;
  model.academic.brief.summary.actionRequired = 1;
  const output = buildAcademicRefreshV2({ morningShadowReadModel: model });
  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "inconsistent_snapshot");
});

test("v2 rejects overdue/due-within-24h count permutation against decision timing", () => {
  const review = oneReview();
  review.rawTemporalActionRequired = { overdue: 1, dueWithin24Hours: 0 };
  review.planningApplicableReview = { overdue: 1, dueWithin24Hours: 0 };
  review.remainderNotPlanningApplicable = { overdue: 0, dueWithin24Hours: 0 };
  const output = buildAcademicRefreshV2({ morningShadowReadModel: makeModel({ review }) });
  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "inconsistent_snapshot");
});

test("v2 rejects applicable counts when the classified decision is no longer action_required", () => {
  const review = oneReview();
  review.decisions[0].actionState = "manual_check";
  review.items[0].actionState = "manual_check";
  const output = buildAcademicRefreshV2({ morningShadowReadModel: makeModel({ review }) });
  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "inconsistent_snapshot");
});

test("v2 rejects raw temporal counts that disagree with the full Academic Brief work snapshot", () => {
  const review = oneReview();
  review.rawTemporalActionRequired.dueWithin24Hours = 2;
  review.remainderNotPlanningApplicable.dueWithin24Hours = 1;
  const model = makeModel({ review });
  model.academic.brief.summary.dueWithin24HoursActionRequired = 1;
  model.academic.brief.summary.actionRequired = 2;
  const output = buildAcademicRefreshV2({ morningShadowReadModel: model });
  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "inconsistent_snapshot");
});

test("v2 rejects quiz conflict_review qualifier even when quiz ids collide with an applicable assignment", () => {
  const conflict = conflictEvidence();
  const review = oneReview();
  const quiz = {
    ...action({ sourceQueue: "conflict_review", sourceConflict: null }),
    kind: "quiz",
  };
  delete quiz.actionState;
  delete quiz.effectiveDeadlineUnix;
  delete quiz.deadlineKind;
  delete quiz.completionState;
  delete quiz.providerStatus;
  quiz.closesUnix = 20_500;
  quiz.timeLimitSeconds = null;
  quiz.attemptsAllowed = null;

  const output = buildAcademicRefreshV2({
    morningShadowReadModel: makeModel({
      review,
      sourceConflicts: [{
        assignmentId: "a1",
        courseId: "c1",
        courseName: "Synthetic Course",
        name: "Assignment until 21st of December",
        conflict,
      }],
      urgentItems: [quiz],
      nextActions: [quiz],
    }),
  });
  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "inconsistent_snapshot");
});

test("v2 rejects visible assignment action fields that contradict the retained review decision", () => {
  const conflict = conflictEvidence();
  const review = oneReview();
  const mismatched = action({ sourceQueue: "conflict_review", sourceConflict: conflict });
  mismatched.actionState = "manual_check";
  mismatched.timing = "upcoming";

  const output = buildAcademicRefreshV2({
    morningShadowReadModel: makeModel({
      review,
      sourceConflicts: [{
        assignmentId: "a1",
        courseId: "c1",
        courseName: "Synthetic Course",
        name: "Assignment until 21st of December",
        conflict,
      }],
      urgentItems: [mismatched],
      nextActions: [mismatched],
    }),
  });
  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "inconsistent_snapshot");
});

test("v2 rejects base-extension review without preserved high-confidence representable base evidence", () => {
  const conflict = conflictEvidence();
  conflict.providerFactPreserved = false;
  const review = oneReview();
  review.decisions[0].planningApplicability = "base_conflict_under_extension";
  review.items[0].planningApplicability = "base_conflict_under_extension";
  review.decisions[0].deadlineKind = "extension";
  review.items[0].deadlineKind = "extension";
  review.decisions[0].effectiveDeadlineUnix = 9_000_000_000_000;
  review.items[0].effectiveDeadlineUnix = 9_000_000_000_000;
  review.planningApplicableReview.dueWithin24Hours = 0;
  review.remainderNotPlanningApplicable.dueWithin24Hours = 1;

  const output = buildAcademicRefreshV2({
    morningShadowReadModel: makeModel({
      review,
      sourceConflicts: [{
        assignmentId: "a1",
        courseId: "c1",
        courseName: "Synthetic Course",
        name: "Assignment until 21st of December",
        conflict,
      }],
    }),
  });
  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "inconsistent_snapshot");
});

test("legacy v1 ignores the additive nested review capability and does not expose v2 field", () => {
  const output = buildAcademicRefreshV1({ morningShadowReadModel: makeModel() });
  assert.equal(output.version, "academic-refresh-v1");
  assert.equal(output.outcome, "success");
  assert.equal(Object.hasOwn(output.currentAdmittedState.moodle, "deadlineConflictReviews"), false);
});


test("v2 rejects computed zero when a visible outstanding assignment has canonical warning evidence", () => {
  const conflict = conflictEvidence();
  const visible = action({ sourceQueue: "dated", sourceConflict: conflict });
  const output = buildAcademicRefreshV2({
    morningShadowReadModel: makeModel({
      review: zeroReview(),
      sourceConflicts: [{
        assignmentId: "a1",
        courseId: "c1",
        courseName: "Synthetic Course",
        name: "Assignment until 21st of December",
        conflict,
      }],
      urgentItems: [visible],
      nextActions: [visible],
    }),
  });
  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "inconsistent_snapshot");
});

test("v2 rejects missing decisions for visible manual_check and unknown warning assignments", () => {
  const conflict = conflictEvidence();
  for (const actionState of ["manual_check", "unknown"]) {
    const visible = action({ sourceQueue: "dated", sourceConflict: conflict });
    visible.actionState = actionState;
    visible.timing = "upcoming";
    const model = makeModel({
      review: zeroReview(),
      sourceConflicts: [{
        assignmentId: "a1",
        courseId: "c1",
        courseName: "Synthetic Course",
        name: "Assignment until 21st of December",
        conflict,
      }],
      urgentItems: [visible],
      nextActions: [visible],
    });
    const output = buildAcademicRefreshV2({ morningShadowReadModel: model });
    assert.equal(output.outcome, "failed", actionState);
    assert.equal(output.failure.code, "inconsistent_snapshot", actionState);
  }
});

test("v2 still permits computed zero when canonical conflicts have no visible outstanding assignment", () => {
  const output = buildAcademicRefreshV2({
    morningShadowReadModel: makeModel({
      review: zeroReview(),
      sourceConflicts: [{
        assignmentId: "completed-a1",
        courseId: "c9",
        courseName: "Completed Course",
        name: "Completed warning",
        conflict: conflictEvidence(),
      }],
      urgentItems: [],
      nextActions: [],
    }),
  });
  assert.equal(output.outcome, "success");
  assert.equal(output.currentAdmittedState.moodle.deadlineConflictReviews.total, 0);
});

test("v2 rejects zero raw/remainder counts for a known action-required non-applicable decision", () => {
  const review = oneReview();
  for (const record of [review.decisions[0], review.items[0]]) {
    record.planningApplicability = "not_applicable_invalid_hint";
  }
  review.rawTemporalActionRequired = { overdue: 0, dueWithin24Hours: 0 };
  review.planningApplicableReview = { overdue: 0, dueWithin24Hours: 0 };
  review.remainderNotPlanningApplicable = { overdue: 0, dueWithin24Hours: 0 };

  const model = makeModel({ review });
  model.academic.brief.summary.actionRequired = 1;
  model.academic.brief.summary.dueWithin24HoursActionRequired = 0;
  model.morning.summary.actionRequired = 1;
  model.morning.summary.dueWithin24Hours = 0;

  const output = buildAcademicRefreshV2({ morningShadowReadModel: model });
  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "inconsistent_snapshot");
});

test("v2 rejects summary actionRequired below the known action-required review subset", () => {
  const review = oneReview();
  for (const record of [review.decisions[0], review.items[0]]) {
    record.planningApplicability = "not_applicable_ambiguous_hint";
  }
  review.planningApplicableReview.dueWithin24Hours = 0;
  review.remainderNotPlanningApplicable.dueWithin24Hours = 1;

  const model = makeModel({ review });
  model.academic.brief.summary.actionRequired = 0;
  model.morning.summary.actionRequired = 0;

  const output = buildAcademicRefreshV2({ morningShadowReadModel: model });
  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "inconsistent_snapshot");
});

test("v2 allows raw counts above the review subset for outstanding work without warning evidence", () => {
  const review = oneReview();
  review.rawTemporalActionRequired.dueWithin24Hours = 2;
  review.remainderNotPlanningApplicable.dueWithin24Hours = 1;

  const other = action({ id: "a2" });
  const conflict = conflictEvidence();
  const model = makeModel({
    review,
    sourceConflicts: [{
      assignmentId: "a1",
      courseId: "c1",
      courseName: "Synthetic Course",
      name: "Assignment until 21st of December",
      conflict,
    }],
    urgentItems: [
      action({ sourceQueue: "conflict_review", sourceConflict: conflict }),
      other,
    ],
    nextActions: [
      action({ sourceQueue: "conflict_review", sourceConflict: conflict }),
      other,
    ],
  });
  model.academic.brief.summary.actionRequired = 2;
  model.academic.brief.summary.dueWithin24HoursActionRequired = 2;
  model.morning.summary.actionRequired = 2;
  model.morning.summary.dueWithin24Hours = 2;

  const output = buildAcademicRefreshV2({ morningShadowReadModel: model });
  assert.equal(output.outcome, "success");
});

test("v2 rejects displayed timestamp drift from the validated effective deadline", () => {
  const conflict = conflictEvidence();
  for (const lane of ["urgentItems", "nextActions"]) {
    const visible = action({ sourceQueue: "conflict_review", sourceConflict: conflict });
    visible.timestampUnix = 999_999;
    const model = makeModel({
      review: oneReview(),
      sourceConflicts: [{
        assignmentId: "a1",
        courseId: "c1",
        courseName: "Synthetic Course",
        name: "Assignment until 21st of December",
        conflict,
      }],
      urgentItems: lane === "urgentItems" ? [visible] : [],
      nextActions: lane === "nextActions" ? [visible] : [],
    });
    const output = buildAcademicRefreshV2({ morningShadowReadModel: model });
    assert.equal(output.outcome, "failed", lane);
    assert.equal(output.failure.code, "inconsistent_snapshot", lane);
  }
});

test("v2 rejects timestamp drift for base-extension and non-applicable warning decisions", () => {
  const conflict = conflictEvidence();
  for (const planningApplicability of ["base_conflict_under_extension", "not_applicable_invalid_hint"]) {
    const review = oneReview();
    for (const record of [review.decisions[0], review.items[0]]) {
      record.planningApplicability = planningApplicability;
      if (planningApplicability === "base_conflict_under_extension") {
        record.deadlineKind = "extension";
      }
    }
    review.planningApplicableReview.dueWithin24Hours = 0;
    review.remainderNotPlanningApplicable.dueWithin24Hours = 1;

    const visible = action({ sourceQueue: "dated", sourceConflict: conflict });
    if (planningApplicability === "base_conflict_under_extension") visible.deadlineKind = "extension";
    visible.timestampUnix = 999_999;

    const model = makeModel({
      review,
      sourceConflicts: [{
        assignmentId: "a1",
        courseId: "c1",
        courseName: "Synthetic Course",
        name: "Assignment until 21st of December",
        conflict,
      }],
      urgentItems: [visible],
      nextActions: [visible],
    });

    const output = buildAcademicRefreshV2({ morningShadowReadModel: model });
    assert.equal(output.outcome, "failed", planningApplicability);
    assert.equal(output.failure.code, "inconsistent_snapshot", planningApplicability);
  }
});
