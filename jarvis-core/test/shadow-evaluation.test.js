import assert from "node:assert/strict";
import test from "node:test";
import { evaluateAcademicShadowBrief } from "../src/academic/shadow-evaluation.js";

function baseBrief(overrides = {}) {
  return {
    freshness: "fresh",
    freshnessPolicyId: "academic-v1",
    sourceFreshness: {
      courses: sourceFreshness("fresh", true),
      assignments: sourceFreshness("fresh", true),
      submissions: sourceFreshness("fresh", true),
      quizzes: sourceFreshness("fresh", true),
      capabilities: sourceFreshness("fresh", true),
      activityCompletion: sourceFreshness("fresh", false),
      announcements: sourceFreshness("fresh", false),
      courseUpdates: sourceFreshness("fresh", false),
    },
    coverage: {
      courses: "verified",
      assignments: "verified",
      submissions: "verified",
      quizzes: "verified",
      capabilities: "verified",
      calendar: "unavailable",
      grades: "runtime_denied",
    },
    summary: {
      actionRequired: 1,
      sourceConflictCandidates: 1,
    },
    nextItems: [{
      kind: "assignment",
      id: 10,
      actionState: "action_required",
      timestampUnix: 2_000_100_000,
    }],
    undatedActions: [],
    sourceConflicts: [{ assignmentId: 30 }],
    limitations: [
      { source: "moodle_calendar", code: "capability_unavailable" },
      { source: "grades", code: "runtime_capability_denied" },
    ],
    ...overrides,
  };
}

function sourceFreshness(state, requiredForWorkload) {
  return {
    state,
    requiredForWorkload,
    maxAgeSeconds: 21_600,
  };
}

test("healthy brief passes deterministic shadow gates", () => {
  const result = evaluateAcademicShadowBrief({
    brief: baseBrief(),
    expectations: {
      expectedActions: [{ kind: "assignment", id: 10, timestampUnix: 2_000_100_000, actionState: "action_required" }],
      forbiddenActions: [{ kind: "assignment", id: 20 }],
      expectedConflicts: [{ assignmentId: 30 }],
      expectedLimitations: [
        { source: "moodle_calendar", code: "capability_unavailable" },
        { source: "grades", code: "runtime_capability_denied" },
      ],
      expectedFreshness: "fresh",
    },
  });

  assert.equal(result.version, "shadow-evaluator-v1");
  assert.equal(result.hardPass, true);
  assert.equal(result.hardFailureCount, 0);
});

test("missing expected action is a hard failure", () => {
  const result = evaluateAcademicShadowBrief({
    brief: baseBrief({ nextItems: [] }),
    expectations: { expectedActions: [{ kind: "assignment", id: 10 }] },
  });

  assert.equal(result.hardPass, false);
  assert.equal(result.hardFailures.some((item) => item.code === "missing_expected_action"), true);
});

test("completed or forbidden item visible as action is a hard failure", () => {
  const result = evaluateAcademicShadowBrief({
    brief: baseBrief(),
    expectations: { forbiddenActions: [{ kind: "assignment", id: 10 }] },
  });

  assert.equal(result.hardFailures.some((item) => item.code === "forbidden_action_visible"), true);
});

test("calendar and grade capability gaps must stay visible", () => {
  const result = evaluateAcademicShadowBrief({
    brief: baseBrief({ limitations: [] }),
  });

  assert.equal(result.hardFailures.some((item) => item.code === "missing_calendar_unavailable_limitation"), true);
  assert.equal(result.hardFailures.some((item) => item.code === "missing_grade_runtime_denied_limitation"), true);
});

test("expired required source cannot coexist with fresh top-level brief", () => {
  const brief = baseBrief();
  brief.sourceFreshness = {
    ...brief.sourceFreshness,
    assignments: sourceFreshness("expired", true),
  };
  brief.limitations = [
    ...brief.limitations,
    { source: "assignments", code: "freshness_expired" },
  ];

  const result = evaluateAcademicShadowBrief({ brief });

  assert.equal(result.hardFailures.some((item) => item.code === "brief_freshness_disagrees_with_required_sources"), true);
});

test("expired optional source requires limitation but does not require top-level expiry", () => {
  const brief = baseBrief();
  brief.sourceFreshness = {
    ...brief.sourceFreshness,
    announcements: sourceFreshness("expired", false),
  };
  const noLimitation = evaluateAcademicShadowBrief({ brief });
  assert.equal(noLimitation.hardFailures.some((item) => item.code === "missing_freshness_expired_limitation"), true);

  brief.limitations = [
    ...brief.limitations,
    { source: "announcements", code: "freshness_expired" },
  ];
  const withLimitation = evaluateAcademicShadowBrief({ brief });
  assert.equal(withLimitation.hardFailures.some((item) => item.code === "brief_freshness_disagrees_with_required_sources"), false);
  assert.equal(withLimitation.hardFailures.some((item) => item.code === "missing_freshness_expired_limitation"), false);
});

test("known source conflict must be visible and summary count must match", () => {
  const result = evaluateAcademicShadowBrief({
    brief: baseBrief({ sourceConflicts: [], summary: { actionRequired: 1, sourceConflictCandidates: 1 } }),
    expectations: { expectedConflicts: [{ assignmentId: 30 }] },
  });

  assert.equal(result.hardFailures.some((item) => item.code === "missing_expected_source_conflict"), true);
  assert.equal(result.hardFailures.some((item) => item.code === "source_conflict_summary_mismatch"), true);
});
