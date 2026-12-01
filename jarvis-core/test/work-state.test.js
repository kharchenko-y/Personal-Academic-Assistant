import assert from "node:assert/strict";
import test from "node:test";
import { buildAcademicWorkState, deriveActionState } from "../src/academic/work-state.js";

const now = 1_000_000;

test("submitted and graded assignments are student-complete", () => {
  assert.equal(deriveActionState({ noSubmissions: false }, { completionState: "submitted" }), "student_complete");
  assert.equal(deriveActionState({ noSubmissions: false }, { completionState: "graded" }), "student_complete");
});

test("new draft and reopened states require student action", () => {
  for (const completionState of ["not_submitted", "draft", "reopened"]) {
    assert.equal(deriveActionState({ noSubmissions: false }, { completionState }), "action_required");
  }
});

test("offline or no-submission assignments remain manual checks", () => {
  assert.equal(deriveActionState({ noSubmissions: true }, null), "manual_check");
});

test("missing provider status remains unknown", () => {
  assert.equal(deriveActionState({ noSubmissions: false }, null), "unknown");
  assert.equal(deriveActionState({ noSubmissions: false }, { completionState: "unknown" }), "unknown");
});

test("work state honors personal extension and excludes completed work from outstanding", () => {
  const result = buildAcademicWorkState({
    nowUnix: now,
    assignments: [
      {
        id: 1,
        courseId: 10,
        courseName: "Networks",
        name: "Lab 1",
        dueUnix: now - 100,
        cutoffUnix: now + 100,
        noSubmissions: false,
      },
      {
        id: 2,
        courseId: 10,
        courseName: "Networks",
        name: "Lab 2",
        dueUnix: now + 200,
        cutoffUnix: null,
        noSubmissions: false,
      },
    ],
    submissionStates: [
      {
        assignmentId: 1,
        completionState: "not_submitted",
        providerStatus: "new",
        extensionDueUnix: now + 200_000,
      },
      {
        assignmentId: 2,
        completionState: "submitted",
        providerStatus: "submitted",
      },
    ],
  });

  assert.deepEqual(result.summary, {
    totalAssignments: 2,
    actionRequired: 1,
    studentComplete: 1,
    manualCheck: 0,
    unknown: 0,
    overdueActionRequired: 0,
    dueWithin24HoursActionRequired: 0,
  });
  assert.equal(result.outstanding.length, 1);
  assert.equal(result.outstanding[0].assignmentId, 1);
  assert.equal(result.outstanding[0].deadlineKind, "extension");
  assert.equal(result.outstanding[0].timing, "upcoming");
});

test("outstanding work is ordered by action urgency and effective deadline", () => {
  const result = buildAcademicWorkState({
    nowUnix: now,
    assignments: [
      { id: 1, courseId: 1, courseName: "C", name: "Later", dueUnix: now + 10_000, noSubmissions: false },
      { id: 2, courseId: 1, courseName: "C", name: "Overdue", dueUnix: now - 10, noSubmissions: false },
      { id: 3, courseId: 1, courseName: "C", name: "Manual", dueUnix: now - 100, noSubmissions: true },
    ],
    submissionStates: [
      { assignmentId: 1, completionState: "not_submitted", providerStatus: "new" },
      { assignmentId: 2, completionState: "draft", providerStatus: "draft" },
    ],
  });
  assert.deepEqual(result.outstanding.map((item) => item.assignmentId), [2, 1, 3]);
});
