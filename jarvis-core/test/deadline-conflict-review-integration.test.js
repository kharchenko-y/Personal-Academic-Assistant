import assert from "node:assert/strict";
import test from "node:test";
import { buildAcademicBrief } from "../src/academic/brief.js";
import { buildAcademicMorningShadowBrief } from "../src/academic/morning-shadow-brief.js";
import { buildCalendarAcademicCorrelation } from "../src/academic/calendar-academic-correlation.js";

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

function assignment(id, name, dueUnix = DUE, courseId = 100 + id) {
  return { id, courseId, courseName: `Course ${courseId}`, name, dueUnix };
}

function state(id, overrides = {}) {
  return { assignmentId: id, completionState: "not_submitted", providerStatus: "new", ...overrides };
}

function build(assignments, submissionStates, maxItems = 12) {
  return buildAcademicBrief({
    nowUnix: NOW,
    maxItems,
    assignments,
    submissionStates,
    quizzes: [],
    capabilitySnapshot: capabilitySnapshot(),
    projections: projections(),
  });
}

test("full nextActions cap cannot hide an outstanding deadline review from Morning nested capability", () => {
  const assignments = [
    assignment(1, "Ordinary one"),
    assignment(2, "Ordinary two"),
    assignment(3, "Ordinary three"),
    assignment(4, "Practice Reflection until 21st of December"),
  ];
  const brief = build(assignments, assignments.map((item) => state(item.id)), 4);
  const morning = buildAcademicMorningShadowBrief({ academicBrief: brief, maxActions: 3 });

  assert.equal(morning.nextActions.length, 3);
  assert.equal(morning.nextActions.some((item) => item.id === 4), false);
  assert.equal(morning.deadlineReview.total, 1);
  assert.equal(morning.deadlineReview.decisions[0].assignmentId, 4);
  assert.equal(morning.urgentItems.some((item) => item.id === 4), true);
  assert.equal(morning.urgentItems.find((item) => item.id === 4).sourceQueue, "conflict_review");
});

test("conflicted urgent item remains urgent and in original order", () => {
  const assignments = [
    assignment(1, "Practice Reflection until 21st of December", DUE, 101),
    assignment(2, "Ordinary overdue", DUE + 100, 102),
  ];
  const brief = build(assignments, assignments.map((item) => state(item.id)), 12);
  const before = brief.nextItems.map((item) => [item.id, item.timing, item.timestampUnix]);

  const morning = buildAcademicMorningShadowBrief({ academicBrief: brief, maxActions: 2 });

  assert.deepEqual(brief.nextItems.map((item) => [item.id, item.timing, item.timestampUnix]), before);
  assert.deepEqual(morning.urgentItems.map((item) => item.id), brief.nextItems.map((item) => item.id));
  assert.equal(morning.urgentItems.find((item) => item.id === 1).sourceQueue, "conflict_review");
});

test("base conflict under a personal extension retains dated queue and extension urgency", () => {
  const extension = Math.floor(Date.parse("2026-09-29T06:00:00Z") / 1000);
  const item = assignment(1, "Practice Reflection until 21st of December");
  const brief = build([item], [state(1, { extensionDueUnix: extension })]);
  const morning = buildAcademicMorningShadowBrief({ academicBrief: brief });

  assert.equal(brief.deadlineReview.decisions[0].planningApplicability, "base_conflict_under_extension");
  assert.equal(brief.nextItems[0].deadlineKind, "extension");
  assert.equal(morning.nextActions[0].sourceQueue, "dated");
  assert.equal(morning.nextActions[0].effectiveDeadlineUnix, extension);
});

test("invalid warning remains visible review evidence but does not receive conflict_review queue", () => {
  const item = assignment(1, "Submit until 31st February");
  const brief = build([item], [state(1)]);
  const morning = buildAcademicMorningShadowBrief({ academicBrief: brief });

  assert.equal(brief.deadlineReview.decisions[0].planningApplicability, "not_applicable_invalid_hint");
  assert.equal(morning.nextActions[0].sourceQueue, "dated");
  assert.equal(morning.deadlineReview.total, 1);
});

test("Calendar correlation is unchanged by additive deadline-review material", () => {
  const deadline = Math.floor(Date.parse("2026-10-02T20:59:00Z") / 1000);
  const item = assignment(1, "Lab until 21st of December", deadline, 101);
  const brief = build([item], [state(1)]);
  const control = structuredClone(brief);
  delete control.deadlineReview;

  const calendar = {
    occurrences: [{
      providerKey: "deadlines:event:single",
      summary: item.name,
      status: "confirmed",
      startsUnix: deadline - 86_400,
      endsUnix: deadline - 86_400,
      pointInTime: true,
      calendarRole: "reference",
      sourceUpdatedUnix: NOW - 60,
      location: null,
    }],
    freshness: { state: "fresh" },
  };

  const before = buildCalendarAcademicCorrelation({ academicBrief: control, calendar, nowUnix: NOW });
  const after = buildCalendarAcademicCorrelation({ academicBrief: brief, calendar, nowUnix: NOW });

  assert.deepEqual(after, before);
  assert.equal(after.summary.critical, 1);
});

test("sourceQueue uses the full pre-cap review decision set, not only retained review rows", () => {
  const assignments = Array.from({ length: 25 }, (_, index) =>
    assignment(index + 1, `Assignment ${index + 1} until 21st of December`, DUE + index, 5000 + index));
  const brief = build(assignments, assignments.map((item) => state(item.id)), 100);
  const morning = buildAcademicMorningShadowBrief({ academicBrief: brief, maxActions: 10 });

  assert.equal(brief.deadlineReview.total, 25);
  assert.equal(brief.deadlineReview.retained, 24);
  const retainedIds = new Set(brief.deadlineReview.items.map((item) => item.assignmentId));
  const outsideRetained = brief.deadlineReview.decisions.find((item) => !retainedIds.has(item.assignmentId));
  assert.ok(outsideRetained);

  const action = morning.urgentItems.find((item) => item.id === outsideRetained.assignmentId);
  assert.ok(action);
  assert.equal(action.sourceQueue, "conflict_review");
});

test("review scope includes out-of-horizon outstanding warnings independently of nextItems", () => {
  const far = Math.floor(Date.parse("2026-12-20T20:59:00Z") / 1000);
  const item = assignment(1, "Assignment until 21st of November", far, 101);
  const brief = buildAcademicBrief({
    nowUnix: NOW,
    horizonDays: 14,
    assignments: [item],
    submissionStates: [state(1)],
    quizzes: [],
    capabilitySnapshot: capabilitySnapshot(),
    projections: projections(),
  });

  assert.equal(brief.nextItems.some((entry) => entry.id === 1), false);
  assert.equal(brief.deadlineReview.total, 1);
  assert.equal(brief.deadlineReview.decisions[0].assignmentId, 1);
});
