import assert from "node:assert/strict";
import test from "node:test";
import { buildAcademicBrief } from "../src/academic/brief.js";

const nowUnix = Math.floor(Date.parse("2026-09-10T00:00:00Z") / 1000);
const dueConflict = Math.floor(Date.parse("2026-09-21T20:59:00Z") / 1000);
const verifiedAt = new Date(nowUnix * 1000).toISOString();

function verifiedProjections(overrides = {}) {
  const projections = {
    courses: { status: "verified", updatedAt: verifiedAt },
    assignments: { status: "verified", updatedAt: verifiedAt },
    submissions: { status: "verified", updatedAt: verifiedAt },
    quizzes: { status: "verified", updatedAt: verifiedAt },
    capabilities: { status: "verified", updatedAt: verifiedAt },
  };
  for (const [name, override] of Object.entries(overrides)) {
    projections[name] = { ...(projections[name] || {}), ...override };
  }
  return projections;
}

function capabilities(upcoming = "unavailable") {
  return {
    capabilities: {
      upcoming: { status: upcoming, missing_functions: upcoming === "unavailable" ? ["core_calendar_get_calendar_upcoming"] : [] },
    },
  };
}

test("academic brief merges outstanding work, quizzes, conflicts, and coverage conservatively", () => {
  const brief = buildAcademicBrief({
    nowUnix,
    horizonDays: 14,
    courses: [{ id: 1 }, { id: 2 }],
    assignments: [
      {
        id: 10,
        courseId: 1,
        courseName: "Course A",
        name: "Practice Reflection until 21st of December",
        dueUnix: dueConflict,
      },
      {
        id: 20,
        courseId: 2,
        courseName: "Course B",
        name: "Already sent",
        dueUnix: nowUnix + 3 * 86_400,
      },
      {
        id: 40,
        courseId: 1,
        courseName: "Course A",
        name: "Undated action",
        allowsSubmissionsFromUnix: nowUnix - 86_400,
      },
    ],
    submissionStates: [
      { assignmentId: 10, completionState: "not_submitted", providerStatus: "new", graded: false },
      { assignmentId: 20, completionState: "submitted", providerStatus: "submitted", graded: false },
      { assignmentId: 40, completionState: "not_submitted", providerStatus: "new", graded: false },
    ],
    quizzes: [{
      id: 30,
      courseId: 2,
      courseName: "Course B",
      name: "Quiz soon",
      opensUnix: nowUnix - 3_600,
      closesUnix: nowUnix + 12 * 3_600,
      timeLimitSeconds: 900,
    }],
    capabilitySnapshot: capabilities("unavailable"),
    projections: verifiedProjections(),
  });

  assert.equal(brief.freshness, "fresh");
  assert.equal(brief.freshnessPolicyId, "academic-v1");
  assert.equal(brief.sourceFreshness.assignments.state, "fresh");
  assert.equal(brief.coverage.calendar, "unavailable");
  assert.equal(brief.summary.activeCourses, 2);
  assert.equal(brief.summary.totalAssignments, 3);
  assert.equal(brief.summary.actionRequired, 2);
  assert.equal(brief.summary.studentComplete, 1);
  assert.equal(brief.summary.undatedActionRequired, 1);
  assert.equal(brief.summary.activeQuizzes, 1);
  assert.equal(brief.summary.quizzesClosingWithin24Hours, 1);
  assert.equal(brief.summary.sourceConflictCandidates, 1);
  assert.equal(brief.nextItems[0].kind, "quiz");
  assert.equal(brief.nextItems.some((item) => item.id === 20), false);
  assert.equal(brief.nextItems.some((item) => item.id === 40), false);
  assert.deepEqual(brief.undatedActions.map((item) => item.id), [40]);
  assert.equal(brief.undatedActions[0].timestampUnix, null);
  assert.equal(brief.undatedActions[0].opensUnix, nowUnix - 86_400);
  assert.equal(brief.sourceConflicts[0].assignmentId, 10);
  assert.equal(brief.limitations.some((item) => item.code === "capability_unavailable"), true);
});

test("stale source projection makes the brief stale without inventing missing facts", () => {
  const brief = buildAcademicBrief({
    nowUnix,
    assignments: [],
    submissionStates: [],
    quizzes: [],
    capabilitySnapshot: capabilities("available"),
    projections: verifiedProjections({ assignments: { status: "stale" } }),
  });

  assert.equal(brief.freshness, "stale");
  assert.equal(brief.coverage.assignments, "stale");
  assert.equal(brief.sourceFreshness.assignments.state, "stale");
  assert.equal(brief.limitations.some((item) => item.source === "assignments" && item.code === "projection_stale"), true);
  assert.equal(brief.limitations.some((item) => item.source === "moodle_calendar"), false);
});

test("uninitialized projection keeps the brief incomplete and horizon filtering is deterministic", () => {
  const brief = buildAcademicBrief({
    nowUnix,
    horizonDays: 7,
    assignments: [
      { id: 1, courseId: 1, courseName: "C", name: "Soon", dueUnix: nowUnix + 2 * 86_400 },
      { id: 2, courseId: 1, courseName: "C", name: "Later", dueUnix: nowUnix + 20 * 86_400 },
      { id: 3, courseId: 1, courseName: "C", name: "No date", allowsSubmissionsFromUnix: nowUnix - 86_400 },
    ],
    submissionStates: [
      { assignmentId: 1, completionState: "not_submitted", providerStatus: "new" },
      { assignmentId: 2, completionState: "not_submitted", providerStatus: "new" },
      { assignmentId: 3, completionState: "not_submitted", providerStatus: "new" },
    ],
    quizzes: [],
    capabilitySnapshot: capabilities("available"),
    projections: verifiedProjections({ quizzes: { status: "uninitialized", updatedAt: null } }),
  });

  assert.equal(brief.freshness, "incomplete");
  assert.deepEqual(brief.nextItems.map((item) => item.id), [1]);
  assert.deepEqual(brief.undatedActions.map((item) => item.id), [3]);
  assert.equal(brief.limitations.some((item) => item.source === "quizzes" && item.code === "projection_uninitialized"), true);
});

test("display limits do not undercount undated academic work", () => {
  const assignments = [1, 2, 3].map((id) => ({ id, courseId: 1, courseName: "C", name: `Undated ${id}` }));
  const submissionStates = [1, 2, 3].map((assignmentId) => ({ assignmentId, completionState: "not_submitted", providerStatus: "new" }));
  const brief = buildAcademicBrief({
    nowUnix,
    maxItems: 1,
    assignments,
    submissionStates,
    capabilitySnapshot: capabilities("available"),
    projections: verifiedProjections(),
  });

  assert.equal(brief.summary.undatedActionRequired, 3);
  assert.equal(brief.attention.undatedActions, 3);
  assert.equal(brief.undatedActions.length, 1);
});

test("runtime-denied gradebook is a limitation without degrading fresh workload state", () => {
  const brief = buildAcademicBrief({
    nowUnix,
    capabilitySnapshot: capabilities("available"),
    runtimeCapabilities: {
      grades: { status: "denied", lastRun: { errorCode: "nopermissions" } },
    },
    projections: verifiedProjections({ grades: { status: "uninitialized" } }),
  });

  assert.equal(brief.freshness, "fresh");
  assert.equal(brief.coverage.grades, "runtime_denied");
  assert.equal(brief.limitations.some((item) => item.source === "grades" && item.code === "runtime_capability_denied"), true);
  assert.equal(brief.limitations.some((item) => item.source === "grades" && item.code === "projection_uninitialized"), false);
});

test("expired required workload remains visible but degrades brief freshness", () => {
  const expiredAt = new Date((nowUnix - 6 * 3_600 - 1) * 1000).toISOString();
  const brief = buildAcademicBrief({
    nowUnix,
    capabilitySnapshot: capabilities("available"),
    projections: verifiedProjections({ assignments: { updatedAt: expiredAt } }),
  });

  assert.equal(brief.coverage.assignments, "verified");
  assert.equal(brief.sourceFreshness.assignments.state, "expired");
  assert.equal(brief.freshness, "expired");
  assert.equal(brief.limitations.some((item) => item.source === "assignments" && item.code === "freshness_expired"), true);
});
