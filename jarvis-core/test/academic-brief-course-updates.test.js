import assert from "node:assert/strict";
import test from "node:test";
import { buildAcademicBrief } from "../src/academic/brief.js";

const nowUnix = Math.floor(Date.parse("2026-09-04T00:00:00Z") / 1000);

function projections() {
  return {
    courses: { status: "verified" },
    assignments: { status: "verified" },
    submissions: { status: "verified" },
    quizzes: { status: "verified" },
    capabilities: { status: "verified" },
    courseUpdates: { status: "verified" },
  };
}

test("course-update facts are informational and untimed signals do not become action items", () => {
  const brief = buildAcademicBrief({
    nowUnix,
    courses: [{ id: 1 }],
    assignments: [{ id: 10, courseId: 1, courseName: "C", name: "Real task", dueUnix: nowUnix + 86_400 }],
    submissionStates: [{ assignmentId: 10, completionState: "not_submitted", providerStatus: "new" }],
    courseUpdates: [
      { courseId: 1, courseName: "C", name: "contentfiles", changedAtUnix: null },
      { courseId: 1, courseName: "C", name: "configuration", changedAtUnix: nowUnix - 3_600 },
    ],
    courseUpdateCoverageGaps: [{ courseId: 1, warningCode: "missingcallback" }],
    capabilitySnapshot: { capabilities: { upcoming: { status: "unavailable" } } },
    projections: projections(),
  });

  assert.equal(brief.summary.actionRequired, 1);
  assert.equal(brief.nextItems.length, 1);
  assert.equal(brief.coverage.courseUpdates, "verified");
  assert.equal(brief.courseUpdates.total, 2);
  assert.equal(brief.courseUpdates.providerTimed, 1);
  assert.equal(brief.courseUpdates.untimedSignals, 1);
  assert.equal(brief.courseUpdates.within24Hours, 1);
  assert.equal(brief.courseUpdates.coverageGaps, 1);
  assert.equal(brief.attention.assignmentsDueWithin24Hours, 1);
  assert.equal(Object.hasOwn(brief.attention, "courseUpdatesWithin24Hours"), false);
});
