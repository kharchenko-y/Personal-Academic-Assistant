import assert from "node:assert/strict";
import test from "node:test";
import { renderAcademicBriefText } from "../src/academic/brief-text.js";
import { renderAcademicMorningShadowText } from "../src/academic/morning-shadow-text.js";

const DUE = Math.floor(Date.parse("2026-09-21T20:59:00Z") / 1000);
const EXTENSION = Math.floor(Date.parse("2026-10-01T20:59:00Z") / 1000);
const LOCAL_MIDNIGHT_EDGE = Math.floor(Date.parse("2026-09-28T22:00:00Z") / 1000);

function review(decision) {
  return {
    version: "academic-deadline-review-v1",
    academicTimeZone: "Europe/Vilnius",
    rawTemporalActionRequired: { overdue: decision.rawTiming === "overdue_open" ? 1 : 0, dueWithin24Hours: 0 },
    planningApplicableReview: {
      overdue: decision.planningApplicability === "applicable_current_effective_deadline" && decision.rawTiming === "overdue_open" ? 1 : 0,
      dueWithin24Hours: 0,
    },
    remainderNotPlanningApplicable: {
      overdue: decision.planningApplicability === "applicable_current_effective_deadline" || decision.rawTiming !== "overdue_open" ? 0 : 1,
      dueWithin24Hours: 0,
    },
    decisions: [decision],
  };
}

function decision(overrides = {}) {
  return {
    assignmentId: 1,
    courseId: 10,
    planningApplicability: "applicable_current_effective_deadline",
    rawTiming: "overdue_open",
    ...overrides,
  };
}

function briefFixture(deadlineReview) {
  return {
    generatedAtUnix: Math.floor(Date.parse("2026-09-28T07:00:00Z") / 1000),
    horizonDays: 14,
    freshness: "fresh",
    freshnessPolicyId: "academic-v1",
    coverage: {},
    summary: {
      activeCourses: 1, totalAssignments: 1, actionRequired: 1, studentComplete: 0, activeQuizzes: 0,
    },
    attention: {
      overdueAssignments: 1, assignmentsDueWithin24Hours: 0, undatedActions: 0,
      quizzesClosingWithin24Hours: 0, announcementsWithin24Hours: 0, sourceConflicts: 1,
    },
    nextItems: [{
      kind: "assignment", id: 1, courseId: 10, courseName: "Arqus",
      name: "Practice Reflection until 21st of December",
      timing: "overdue_open", timestampUnix: DUE, effectiveDeadlineUnix: DUE, deadlineKind: "due",
    }],
    undatedActions: [],
    recentAnnouncements: [],
    sourceConflicts: [{
      assignmentId: 1,
      courseId: 10,
      courseName: "Arqus",
      name: "Practice Reflection until 21st of December",
      conflict: {
        titleHint: { day: 21, month: 12 },
        structured: { field: "due", unix: DUE, iso: new Date(DUE * 1000).toISOString() },
      },
    }],
    deadlineReview,
    limitations: [],
  };
}

function morningFixture(deadlineReview, actionOverrides = {}) {
  const action = {
    kind: "assignment", id: 1, courseId: 10, courseName: "Arqus",
    name: "Practice Reflection until 21st of December",
    timing: "overdue_open", timestampUnix: DUE, effectiveDeadlineUnix: DUE, deadlineKind: "due",
    ...actionOverrides,
  };
  return {
    generatedAtUnix: Math.floor(Date.parse("2026-09-28T07:00:00Z") / 1000),
    academicHealth: "healthy",
    health: "healthy",
    freshness: "fresh",
    freshnessPolicyId: "academic-v1",
    calendarHealth: "not_connected",
    calendarFreshness: null,
    manualHealth: "not_connected",
    summary: { actionRequired: 1, overdue: 1, dueWithin24Hours: 0, undatedActions: 0 },
    nextActions: [action],
    urgentItems: [action],
    announcements: [],
    signals: {},
    sourceConflicts: [{
      assignmentId: 1,
      courseId: 10,
      courseName: "Arqus",
      name: action.name,
      conflict: {
        titleHint: { day: 21, month: 12 },
        structured: { field: "due", unix: DUE },
      },
    }],
    deadlineReview,
    limitations: [],
  };
}

test("Academic Brief qualifies an applicable structured deadline beside the timestamp", () => {
  const text = renderAcademicBriefText(briefFixture(review(decision())), {
    locale: "en-GB",
  });
  assert.match(text, /DEADLINE CONFLICT — REVIEW REQUIRED/);
  assert.match(text, /structured\/effective due/);
  assert.match(text, /raw timing overdue_open/);
  assert.match(text, /winner not selected/);
  assert.match(text, /Remainder is not a conflict-free or date-confirmed claim/);
  assert.doesNotMatch(text, /actually due|safe to wait|December is correct|September is correct/i);
});

test("Morning Shadow applies the same trusted qualifier in next and urgent action lanes", () => {
  const text = renderAcademicMorningShadowText(morningFixture(review(decision())), {
    locale: "en-GB",
    timeZone: "Europe/Vilnius",
  });
  const matches = text.match(/DEADLINE CONFLICT — REVIEW REQUIRED/g) || [];
  assert.equal(matches.length, 2);
  assert.match(text, /raw timing overdue_open/);
  assert.match(text, /winner not selected/);
  assert.match(text, /Remainder may still contain unresolved warning evidence/);
});

test("review-qualified timestamps ignore caller UTC override and use Europe/Vilnius consistently", () => {
  const model = morningFixture(review(decision()), {
    timestampUnix: LOCAL_MIDNIGHT_EDGE,
    effectiveDeadlineUnix: LOCAL_MIDNIGHT_EDGE,
  });
  model.sourceConflicts[0].conflict.structured.unix = LOCAL_MIDNIGHT_EDGE;

  const text = renderAcademicMorningShadowText(model, {
    locale: "en-GB",
    timeZone: "UTC",
  });

  assert.match(text, /DEADLINE CONFLICT — REVIEW REQUIRED/);
  assert.match(text, /29 Sept 2026, 01:00/);
  assert.doesNotMatch(text, /DEADLINE CONFLICT[^\n]*28 Sept 2026, 22:00/);
  assert.doesNotMatch(text, /structured due 28 Sept 2026, 22:00/);
});

test("base-extension review timestamp also uses Europe/Vilnius under UTC override", () => {
  const d = decision({
    planningApplicability: "base_conflict_under_extension",
    rawTiming: "upcoming",
  });
  const model = morningFixture(review(d), {
    timing: "upcoming",
    timestampUnix: LOCAL_MIDNIGHT_EDGE,
    effectiveDeadlineUnix: LOCAL_MIDNIGHT_EDGE,
    deadlineKind: "extension",
  });

  const text = renderAcademicMorningShadowText(model, {
    locale: "en-GB",
    timeZone: "UTC",
  });

  assert.match(text, /BASE DEADLINE CONFLICT — REVIEW REQUIRED/);
  assert.match(text, /effective extension 29 Sept 2026, 01:00/);
  assert.doesNotMatch(text, /effective extension 28 Sept 2026, 22:00/);
});

test("base-only wording is preserved when the underlying title hint itself is invalid", () => {
  const d = decision({
    planningApplicability: "base_conflict_under_extension",
    rawTiming: "upcoming",
  });
  const deadlineReview = review(d);
  const model = morningFixture(deadlineReview, {
    name: "Submit until 31st February",
    timing: "upcoming",
    timestampUnix: EXTENSION,
    effectiveDeadlineUnix: EXTENSION,
    deadlineKind: "extension",
  });
  model.sourceConflicts[0].name = "Submit until 31st February";
  model.sourceConflicts[0].conflict.titleHint = { day: 31, month: 2 };

  const text = renderAcademicMorningShadowText(model, {
    locale: "en-GB",
    timeZone: "Europe/Vilnius",
  });

  assert.match(text, /BASE DEADLINE CONFLICT — REVIEW REQUIRED/);
  assert.match(text, /base deadline evidence disputed/);
  assert.doesNotMatch(text, /extension disputed|extension conflict/i);
});

test("base conflict under extension identifies the extension as effective without claiming it is disputed", () => {
  const d = decision({
    planningApplicability: "base_conflict_under_extension",
    rawTiming: "upcoming",
  });
  const deadlineReview = review(d);
  const text = renderAcademicMorningShadowText(morningFixture(deadlineReview, {
    timing: "upcoming",
    timestampUnix: EXTENSION,
    effectiveDeadlineUnix: EXTENSION,
    deadlineKind: "extension",
  }), {
    locale: "en-GB",
    timeZone: "Europe/Vilnius",
  });

  assert.match(text, /BASE DEADLINE CONFLICT — REVIEW REQUIRED/);
  assert.match(text, /effective extension/);
  assert.match(text, /base deadline evidence disputed/);
  assert.doesNotMatch(text, /extension disputed|extension conflict/i);
});
