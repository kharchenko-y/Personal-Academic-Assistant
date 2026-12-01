import assert from "node:assert/strict";
import test from "node:test";
import {
  assignmentTiming,
  deadlineKind,
  effectiveDeadlineUnix,
  summarizeAssignmentTimings,
} from "../src/academic/deadlines.js";

const now = 1_000_000;

test("due date is the effective assignment deadline when present", () => {
  const assignment = { dueUnix: now + 3_600, cutoffUnix: now + 7_200 };
  assert.equal(effectiveDeadlineUnix(assignment), now + 3_600);
  assert.equal(deadlineKind(assignment), "due");
  assert.equal(assignmentTiming(assignment, now), "due_within_24h");
});

test("cutoff becomes the effective deadline when due is absent", () => {
  const assignment = { dueUnix: null, cutoffUnix: now + 172_800 };
  assert.equal(effectiveDeadlineUnix(assignment), now + 172_800);
  assert.equal(deadlineKind(assignment), "cutoff");
  assert.equal(assignmentTiming(assignment, now), "upcoming");
});

test("personal extension overrides assignment due and cutoff for planning", () => {
  const assignment = { dueUnix: now - 3_600, cutoffUnix: now + 3_600 };
  const submissionState = { extensionDueUnix: now + 172_800 };
  assert.equal(effectiveDeadlineUnix(assignment, submissionState), now + 172_800);
  assert.equal(deadlineKind(assignment, submissionState), "extension");
  assert.equal(assignmentTiming(assignment, now, submissionState), "upcoming");
});

test("cutoff-only soft deadline becomes overdue after its final submission time", () => {
  const assignment = { dueUnix: null, cutoffUnix: now - 1 };
  assert.equal(assignmentTiming(assignment, now), "overdue_open");
});

test("an assignment without due or cutoff is the only no-due-date case", () => {
  const assignment = { dueUnix: null, cutoffUnix: null };
  assert.equal(effectiveDeadlineUnix(assignment), null);
  assert.equal(deadlineKind(assignment), null);
  assert.equal(assignmentTiming(assignment, now), "no_due_date");
});

test("future submission opening takes precedence over deadline timing", () => {
  const assignment = {
    allowsSubmissionsFromUnix: now + 86_400,
    dueUnix: now + 3_600,
    cutoffUnix: null,
  };
  assert.equal(assignmentTiming(assignment, now), "not_open_yet");
});

test("assignment timing summary counts effective deadline categories", () => {
  const summary = summarizeAssignmentTimings([
    { timing: "overdue_open" },
    { timing: "due_within_24h" },
    { timing: "upcoming" },
    { timing: "not_open_yet" },
    { timing: "no_due_date" },
  ]);
  assert.deepEqual(summary, {
    total: 5,
    overdueOpen: 1,
    dueWithin24Hours: 1,
    upcoming: 1,
    notOpenYet: 1,
    withoutDueDate: 1,
  });
});
