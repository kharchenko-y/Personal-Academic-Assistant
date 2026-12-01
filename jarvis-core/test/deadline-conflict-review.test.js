import assert from "node:assert/strict";
import test from "node:test";
import {
  AcademicDeadlineReviewError,
  buildAcademicDeadlineReview,
  planningApplicabilityFor,
} from "../src/academic/deadline-conflict-review.js";
import { buildAcademicWorkState } from "../src/academic/work-state.js";
import { detectAssignmentDeadlineConflict } from "../src/academic/source-conflicts.js";

const NOW = Math.floor(Date.parse("2026-09-28T07:00:00Z") / 1000);

function unix(iso) {
  return Math.floor(Date.parse(iso) / 1000);
}

function assignment(id, {
  courseId = 3056,
  name = "Practice Reflection until 21st of December",
  dueUnix = unix("2026-09-21T20:59:00Z"),
  cutoffUnix = null,
  allowsSubmissionsFromUnix = null,
  noSubmissions = false,
} = {}) {
  return { id, courseId, courseName: "Arqus", name, dueUnix, cutoffUnix, allowsSubmissionsFromUnix, noSubmissions };
}

function submission(id, {
  completionState = "not_submitted",
  providerStatus = "new",
  extensionDueUnix = null,
} = {}) {
  return { assignmentId: id, completionState, providerStatus, extensionDueUnix };
}

function conflicts(assignments) {
  return assignments
    .map((item) => ({ assignment: item, conflict: detectAssignmentDeadlineConflict(item) }))
    .filter((entry) => entry.conflict)
    .map(({ assignment: item, conflict }) => ({
      assignmentId: item.id,
      courseId: item.courseId,
      courseName: item.courseName,
      name: item.name,
      conflict,
    }));
}

function review(assignments, submissions) {
  const workState = buildAcademicWorkState({ assignments, submissionStates: submissions, nowUnix: NOW });
  return buildAcademicDeadlineReview({
    assignments,
    workState,
    sourceConflicts: conflicts(assignments),
    generatedAtUnix: NOW,
  });
}

test("real December-title / September-structured conflict is review-applicable without changing raw overdue timing", () => {
  const assignments = [assignment(1)];
  const result = review(assignments, [submission(1)]);

  assert.equal(result.total, 1);
  assert.equal(result.decisions[0].planningApplicability, "applicable_current_effective_deadline");
  assert.equal(result.decisions[0].rawTiming, "overdue_open");
  assert.equal(result.rawTemporalActionRequired.overdue, 1);
  assert.equal(result.planningApplicableReview.overdue, 1);
  assert.equal(result.remainderNotPlanningApplicable.overdue, 0);
  assert.equal(result.absenceClaimAllowed, false);
});

test("submitted assignment is excluded from W intersect C while outstanding warning remains", () => {
  const assignments = [assignment(1), assignment(2, { courseId: 3057 })];
  const resultA = review(assignments, [
    submission(1),
    submission(2, { completionState: "submitted", providerStatus: "submitted" }),
  ]);
  const resultB = review(assignments, [
    submission(1, { completionState: "submitted", providerStatus: "submitted" }),
    submission(2),
  ]);

  assert.deepEqual(resultA.decisions.map((item) => item.assignmentId), [1]);
  assert.deepEqual(resultB.decisions.map((item) => item.assignmentId), [2]);
});

test("personal extension remains ordinary effective deadline while base conflict stays review-only", () => {
  const extension = unix("2026-12-22T20:59:00Z");
  const assignments = [assignment(1)];
  const result = review(assignments, [submission(1, { extensionDueUnix: extension })]);

  assert.equal(result.decisions[0].deadlineKind, "extension");
  assert.equal(result.decisions[0].effectiveDeadlineUnix, extension);
  assert.equal(result.decisions[0].planningApplicability, "base_conflict_under_extension");
  assert.equal(result.planningApplicableReview.overdue, 0);
});

test("equal-timestamp extension is still base conflict under extension", () => {
  const due = unix("2026-09-21T20:59:00Z");
  const item = assignment(1, { dueUnix: due });
  const result = review([item], [submission(1, { extensionDueUnix: due })]);
  assert.equal(result.decisions[0].deadlineKind, "extension");
  assert.equal(result.decisions[0].planningApplicability, "base_conflict_under_extension");
});

test("invalid February 31 warning never becomes planning-applicable", () => {
  const item = assignment(1, { name: "Submit until 31st February" });
  const result = review([item], [submission(1)]);
  assert.equal(result.total, 1);
  assert.equal(result.decisions[0].planningApplicability, "not_applicable_invalid_hint");
  assert.equal(result.rawTemporalActionRequired.overdue, 1);
  assert.equal(result.planningApplicableReview.overdue, 0);
  assert.equal(result.remainderNotPlanningApplicable.overdue, 1);
});

test("yearless February 29 remains ambiguous", () => {
  const due = unix("2026-09-21T20:59:00Z");
  const item = assignment(1, { name: "Submit until 29th February", dueUnix: due });
  const conflict = {
    kind: "title_structured_deadline_conflict",
    confidence: "high",
    providerFactPreserved: true,
    titleHint: { day: 29, month: 2, text: "until 29th February" },
    structured: { field: "due", unix: due, iso: new Date(due * 1000).toISOString() },
  };
  const workItem = buildAcademicWorkState({ assignments: [item], submissionStates: [submission(1)], nowUnix: NOW }).outstanding[0];
  assert.equal(planningApplicabilityFor({ assignment: item, workItem, conflict }), "not_applicable_ambiguous_hint");
});

test("local Europe/Vilnius calendar prevents UTC-midnight false applicability", () => {
  const due = unix("2026-09-30T21:30:00Z"); // 1 Oct 00:30 Europe/Vilnius
  const item = assignment(1, { name: "Submit until 1st October", dueUnix: due });
  const result = review([item], [submission(1)]);
  assert.equal(result.total, 1);
  assert.equal(result.decisions[0].planningApplicability, "not_applicable_within_calendar_tolerance");
});

test("one local civil day across month boundary stays within tolerance", () => {
  const due = unix("2026-09-30T20:59:00Z");
  const item = assignment(1, { name: "Submit until 1st October", dueUnix: due });
  const result = review([item], [submission(1)]);
  assert.equal(result.decisions[0].planningApplicability, "not_applicable_within_calendar_tolerance");
});

test("one local civil day across year boundary stays within tolerance", () => {
  const due = unix("2026-12-31T20:59:00Z");
  const item = assignment(1, { name: "Submit until 1st January", dueUnix: due });
  const result = review([item], [submission(1)]);
  assert.equal(result.decisions[0].planningApplicability, "not_applicable_within_calendar_tolerance");
});

test("DST 23-hour spring transition is compared by civil calendar day, not elapsed seconds", () => {
  const due = unix("2026-03-29T21:30:00Z"); // 30 Mar 00:30 Europe/Vilnius after DST jump
  const item = assignment(1, { name: "Submit until 29th March", dueUnix: due });
  const conflict = {
    kind: "title_structured_deadline_conflict",
    confidence: "high",
    providerFactPreserved: true,
    titleHint: { day: 29, month: 3, text: "until 29th March" },
    structured: { field: "due", unix: due, iso: new Date(due * 1000).toISOString() },
  };
  const workItem = buildAcademicWorkState({ assignments: [item], submissionStates: [submission(1)], nowUnix: NOW }).outstanding[0];
  assert.equal(planningApplicabilityFor({ assignment: item, workItem, conflict }), "not_applicable_within_calendar_tolerance");
});

test("DST 25-hour autumn transition is compared by civil calendar day, not elapsed seconds", () => {
  const due = unix("2026-10-25T22:30:00Z"); // 26 Oct 00:30 Europe/Vilnius
  const item = assignment(1, { name: "Submit until 25th October", dueUnix: due });
  const conflict = {
    kind: "title_structured_deadline_conflict",
    confidence: "high",
    providerFactPreserved: true,
    titleHint: { day: 25, month: 10, text: "until 25th October" },
    structured: { field: "due", unix: due, iso: new Date(due * 1000).toISOString() },
  };
  const workItem = buildAcademicWorkState({ assignments: [item], submissionStates: [submission(1)], nowUnix: NOW }).outstanding[0];
  assert.equal(planningApplicabilityFor({ assignment: item, workItem, conflict }), "not_applicable_within_calendar_tolerance");
});

test("control or bidi-bearing title cannot become planning-applicable", () => {
  const due = unix("2026-09-21T20:59:00Z");
  const item = assignment(1, { name: "Submit \u202Euntil 21st December", dueUnix: due });
  const conflict = {
    kind: "title_structured_deadline_conflict",
    confidence: "high",
    providerFactPreserved: true,
    titleHint: { day: 21, month: 12, text: "until 21st December" },
    structured: { field: "due", unix: due, iso: new Date(due * 1000).toISOString() },
  };
  const workItem = buildAcademicWorkState({ assignments: [item], submissionStates: [submission(1)], nowUnix: NOW }).outstanding[0];
  assert.equal(planningApplicabilityFor({ assignment: item, workItem, conflict }), "not_applicable_ambiguous_hint");
});

test("unsupported suffix is ambiguous rather than partially promoted", () => {
  const due = unix("2026-09-21T20:59:00Z");
  const item = assignment(1, { name: "Submit until 21st December next year", dueUnix: due });
  const conflict = {
    kind: "title_structured_deadline_conflict",
    confidence: "high",
    providerFactPreserved: true,
    titleHint: { day: 21, month: 12, text: "until 21st December" },
    structured: { field: "due", unix: due, iso: new Date(due * 1000).toISOString() },
  };
  const workItem = buildAcademicWorkState({ assignments: [item], submissionStates: [submission(1)], nowUnix: NOW }).outstanding[0];
  assert.equal(planningApplicabilityFor({ assignment: item, workItem, conflict }), "not_applicable_ambiguous_hint");
});

test("multiple supported hints are ambiguous and never select a winner", () => {
  const due = unix("2026-09-21T20:59:00Z");
  const item = assignment(1, { name: "Old until 20th September; final until 21st December", dueUnix: due });
  const conflict = {
    kind: "title_structured_deadline_conflict",
    confidence: "high",
    providerFactPreserved: true,
    titleHint: { day: 20, month: 9, text: "until 20th September" },
    structured: { field: "due", unix: due, iso: new Date(due * 1000).toISOString() },
  };
  const workItem = buildAcademicWorkState({ assignments: [item], submissionStates: [submission(1)], nowUnix: NOW }).outstanding[0];
  assert.equal(planningApplicabilityFor({ assignment: item, workItem, conflict }), "not_applicable_ambiguous_hint");
});

test("field mismatch and timestamp mismatch are distinct deterministic classifications", () => {
  const due = unix("2026-09-21T20:59:00Z");
  const item = assignment(1, { dueUnix: due });
  const workItem = buildAcademicWorkState({ assignments: [item], submissionStates: [submission(1)], nowUnix: NOW }).outstanding[0];

  const cutoffConflict = {
    kind: "title_structured_deadline_conflict",
    confidence: "high",
    providerFactPreserved: true,
    titleHint: { day: 21, month: 12, text: "until 21st December" },
    structured: { field: "cutoff", unix: due, iso: new Date(due * 1000).toISOString() },
  };
  assert.equal(planningApplicabilityFor({ assignment: item, workItem, conflict: cutoffConflict }), "not_applicable_field_mismatch");

  const staleConflict = {
    ...cutoffConflict,
    structured: { field: "due", unix: due - 60, iso: new Date((due - 60) * 1000).toISOString() },
  };
  assert.equal(planningApplicabilityFor({ assignment: item, workItem, conflict: staleConflict }), "not_applicable_timestamp_mismatch");
});

test("valid extension classifies as base-only even when title hint is invalid, ambiguous, or yearless leap-day", () => {
  const due = unix("2026-09-21T20:59:00Z");
  const extension = unix("2026-10-01T20:59:00Z");
  const cases = [
    { name: "Submit until 31st February", day: 31, month: 2 },
    { name: "Old until 20th September; final until 21st December", day: 20, month: 9 },
    { name: "Submit until 29th February", day: 29, month: 2 },
  ];

  for (const [index, itemCase] of cases.entries()) {
    const item = assignment(index + 1, { name: itemCase.name, dueUnix: due });
    const workItem = buildAcademicWorkState({
      assignments: [item],
      submissionStates: [submission(item.id, { extensionDueUnix: extension })],
      nowUnix: NOW,
    }).outstanding[0];
    const conflict = {
      kind: "title_structured_deadline_conflict",
      confidence: "high",
      providerFactPreserved: true,
      titleHint: { day: itemCase.day, month: itemCase.month, text: itemCase.name },
      structured: { field: "due", unix: due, iso: new Date(due * 1000).toISOString() },
    };

    assert.equal(
      planningApplicabilityFor({ assignment: item, workItem, conflict }),
      "base_conflict_under_extension",
      itemCase.name,
    );
  }
});

test("every Unicode Bidi_Control code point blocks current-effective applicability", () => {
  const due = unix("2026-09-21T20:59:00Z");
  const bidiControls = [
    0x061c, 0x200e, 0x200f,
    0x202a, 0x202b, 0x202c, 0x202d, 0x202e,
    0x2066, 0x2067, 0x2068, 0x2069,
  ];

  for (const codePoint of bidiControls) {
    const control = String.fromCodePoint(codePoint);
    const item = assignment(1, { name: `${control}Assignment until 21st December`, dueUnix: due });
    const workItem = buildAcademicWorkState({
      assignments: [item],
      submissionStates: [submission(1)],
      nowUnix: NOW,
    }).outstanding[0];
    const conflict = {
      kind: "title_structured_deadline_conflict",
      confidence: "high",
      providerFactPreserved: true,
      titleHint: { day: 21, month: 12, text: "until 21st December" },
      structured: { field: "due", unix: due, iso: new Date(due * 1000).toISOString() },
    };

    assert.equal(
      planningApplicabilityFor({ assignment: item, workItem, conflict }),
      "not_applicable_ambiguous_hint",
      `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`,
    );
  }
});

test("malformed conflict contract is rejected before extension classification", () => {
  const due = unix("2026-09-21T20:59:00Z");
  const item = assignment(1, { dueUnix: due });
  const workItem = buildAcademicWorkState({
    assignments: [item],
    submissionStates: [submission(1, { extensionDueUnix: due })],
    nowUnix: NOW,
  }).outstanding[0];
  const malformed = {
    kind: "title_structured_deadline_conflict",
    confidence: "high",
    providerFactPreserved: "true",
    titleHint: { day: 21, month: 12 },
    structured: { field: "due", unix: due },
  };
  assert.equal(planningApplicabilityFor({ assignment: item, workItem, conflict: malformed }), "not_applicable_conflict_contract");
});

test("review decisions are computed before 24-item retention cap", () => {
  const assignments = Array.from({ length: 25 }, (_, index) => assignment(index + 1, { courseId: 4000 + index }));
  const submissions = assignments.map((item) => submission(item.id));
  const result = review(assignments, submissions);
  assert.equal(result.total, 25);
  assert.equal(result.decisions.length, 25);
  assert.equal(result.retained, 24);
  assert.equal(result.items.length, 24);
  assert.equal(result.omitted, 1);
  assert.equal(result.truncated, true);
});

test("duplicate current-work/conflict identities fail closed", () => {
  const item = assignment(1);
  const workState = buildAcademicWorkState({ assignments: [item], submissionStates: [submission(1)], nowUnix: NOW });
  const sourceConflicts = conflicts([item]);
  assert.throws(
    () => buildAcademicDeadlineReview({
      assignments: [item],
      workState,
      sourceConflicts: [...sourceConflicts, sourceConflicts[0]],
      generatedAtUnix: NOW,
    }),
    (error) => error instanceof AcademicDeadlineReviewError && error.code === "duplicate_conflict_identity",
  );
});
