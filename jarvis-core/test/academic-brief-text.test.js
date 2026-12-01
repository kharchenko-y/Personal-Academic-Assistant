import assert from "node:assert/strict";
import test from "node:test";
import { renderAcademicBriefText } from "../src/academic/brief-text.js";

const generatedAtUnix = Math.floor(Date.parse("2026-09-03T20:50:59Z") / 1000);
const dueUnix = Math.floor(Date.parse("2026-09-10T04:00:00Z") / 1000);
const futureOpenUnix = Math.floor(Date.parse("2026-09-05T09:00:00Z") / 1000);

test("human brief keeps dated and undated work distinct, preserves Unicode, and reports completion separately", () => {
  const text = renderAcademicBriefText({
    generatedAtUnix,
    horizonDays: 14,
    freshness: "verified",
    coverage: {
      courses: "verified",
      assignments: "verified",
      submissions: "verified",
      quizzes: "verified",
      capabilities: "verified",
      calendar: "unavailable",
      activityCompletion: "verified",
    },
    summary: {
      activeCourses: 7,
      totalAssignments: 35,
      actionRequired: 35,
      studentComplete: 0,
      activeQuizzes: 0,
    },
    attention: {
      overdueAssignments: 0,
      assignmentsDueWithin24Hours: 0,
      undatedActions: 1,
      quizzesClosingWithin24Hours: 0,
      sourceConflicts: 1,
    },
    activityCompletion: {
      totalTracked: 32,
      incomplete: 32,
      complete: 0,
      passed: 0,
      failed: 0,
      unknown: 0,
      manual: 21,
      automatic: 11,
    },
    nextItems: [{
      kind: "assignment",
      id: 1,
      courseName: "Example Language",
      name: "På vei",
      timestampUnix: dueUnix,
    }],
    undatedActions: [{
      kind: "assignment",
      id: 2,
      courseName: "Language Cafe",
      name: "Register",
      opensUnix: futureOpenUnix,
    }],
    sourceConflicts: [{
      courseName: "Arqus",
      name: "Practice Reflection until 21st of December",
      conflict: {
        titleHint: { day: 21, month: 12 },
        structured: { field: "due", iso: "2026-09-21T20:59:00Z" },
      },
    }],
    limitations: [{
      message: "Moodle calendar upcoming events are unavailable to the current token.",
    }],
  }, { locale: "en-GB" });

  assert.match(text, /Jarvis Academic Brief - next 14 days/);
  assert.match(text, /På vei/);
  assert.match(text, /Moodle completion signal: tracked 32, incomplete 32/);
  assert.match(text, /manual 21, automatic 11/);
  assert.match(text, /Action required: 35/);
  assert.match(text, /Undated actions:/);
  assert.match(text, /Language Cafe: Register \(opens /);
  assert.match(text, /Source conflicts:/);
  assert.match(text, /title suggests 21\/12/);
  assert.match(text, /Limitations:/);
});
