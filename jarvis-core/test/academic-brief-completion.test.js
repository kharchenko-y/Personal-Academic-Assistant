import assert from "node:assert/strict";
import test from "node:test";
import { buildAcademicBrief } from "../src/academic/brief.js";

const nowUnix = Math.floor(Date.parse("2026-09-04T00:00:00Z") / 1000);
const verifiedAt = new Date(nowUnix * 1000).toISOString();

test("activity completion is informational and does not create action-required work", () => {
  const brief = buildAcademicBrief({
    nowUnix,
    courses: [{ id: 1 }],
    assignments: [{ id: 10, courseId: 1, courseName: "C", name: "Real assignment", dueUnix: nowUnix + 86_400 }],
    submissionStates: [{ assignmentId: 10, completionState: "not_submitted", providerStatus: "new" }],
    activityCompletionStates: [
      { courseId: 1, courseModuleId: 100, state: "incomplete", tracking: "manual" },
      { courseId: 1, courseModuleId: 101, state: "incomplete", tracking: "automatic" },
      { courseId: 1, courseModuleId: 102, state: "complete_pass", tracking: "automatic" },
    ],
    capabilitySnapshot: { capabilities: { upcoming: { status: "unavailable" } } },
    projections: {
      courses: { status: "verified", updatedAt: verifiedAt },
      assignments: { status: "verified", updatedAt: verifiedAt },
      submissions: { status: "verified", updatedAt: verifiedAt },
      quizzes: { status: "verified", updatedAt: verifiedAt },
      capabilities: { status: "verified", updatedAt: verifiedAt },
      activityCompletion: { status: "verified", updatedAt: verifiedAt },
    },
  });

  assert.equal(brief.freshness, "fresh");
  assert.equal(brief.coverage.activityCompletion, "verified");
  assert.equal(brief.sourceFreshness.activityCompletion.state, "fresh");
  assert.equal(brief.summary.actionRequired, 1);
  assert.equal(brief.nextItems.length, 1);
  assert.deepEqual(brief.activityCompletion, {
    totalTracked: 3,
    incomplete: 2,
    complete: 0,
    passed: 1,
    failed: 0,
    unknown: 0,
    automatic: 2,
    manual: 1,
  });
});
