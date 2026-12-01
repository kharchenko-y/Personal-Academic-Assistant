import assert from "node:assert/strict";
import test from "node:test";
import { buildAcademicBrief } from "../src/academic/brief.js";
import { buildAcademicMorningShadowBrief } from "../src/academic/morning-shadow-brief.js";

const NOW = Math.floor(Date.parse("2026-09-28T07:00:00Z") / 1000);
const DUE = Math.floor(Date.parse("2026-09-21T20:59:00Z") / 1000);

function projections() {
  const updatedAt = new Date(NOW * 1000).toISOString();
  return Object.fromEntries(["courses", "assignments", "submissions", "quizzes", "capabilities"].map((key) => [
    key, { status: "verified", updatedAt },
  ]));
}

function capabilitySnapshot() {
  return { capabilities: { upcoming: { status: "available", missing_functions: [] } } };
}

function assignment(name, dueUnix = DUE) {
  return { id: 1, courseId: 10, courseName: "Course 10", name, dueUnix };
}

function submission(overrides = {}) {
  return { assignmentId: 1, completionState: "not_submitted", providerStatus: "new", ...overrides };
}

test("quiz with colliding assignment identity never inherits conflict_review", () => {
  const brief = buildAcademicBrief({
    nowUnix: NOW,
    maxItems: 12,
    assignments: [assignment("Practice Reflection until 21st of December")],
    submissionStates: [submission()],
    quizzes: [{
      id: 1,
      courseId: 10,
      courseName: "Course 10",
      name: "Quiz collision",
      opensUnix: NOW - 60,
      closesUnix: NOW + 3_600,
      timeLimitSeconds: null,
      attemptsAllowed: null,
    }],
    capabilitySnapshot: capabilitySnapshot(),
    projections: projections(),
  });
  const morning = buildAcademicMorningShadowBrief({ academicBrief: brief, maxActions: 10 });

  for (const collection of [morning.nextActions, morning.urgentItems]) {
    const assignmentAction = collection.find((item) => item.kind === "assignment" && item.id === 1);
    const quizAction = collection.find((item) => item.kind === "quiz" && item.id === 1);
    assert.ok(assignmentAction);
    assert.ok(quizAction);
    assert.equal(assignmentAction.sourceQueue, "conflict_review");
    assert.equal(quizAction.sourceQueue, "dated");
  }
});

test("invalid base-title evidence with a valid extension remains base-only review evidence", () => {
  const extensionDueUnix = Math.floor(Date.parse("2026-09-29T06:00:00Z") / 1000);
  const brief = buildAcademicBrief({
    nowUnix: NOW,
    assignments: [assignment("Submit until 31st February")],
    submissionStates: [submission({ extensionDueUnix })],
    quizzes: [],
    capabilitySnapshot: capabilitySnapshot(),
    projections: projections(),
  });
  const morning = buildAcademicMorningShadowBrief({ academicBrief: brief });

  assert.equal(brief.deadlineReview.decisions[0].planningApplicability, "base_conflict_under_extension");
  assert.equal(brief.nextItems[0].deadlineKind, "extension");
  assert.equal(morning.nextActions[0].sourceQueue, "dated");
  assert.equal(morning.nextActions[0].effectiveDeadlineUnix, extensionDueUnix);
});
