import assert from "node:assert/strict";
import test from "node:test";
import { buildAcademicMorningShadowBrief } from "../src/academic/morning-shadow-brief.js";
import { renderAcademicMorningShadowText } from "../src/academic/morning-shadow-text.js";

function academicBrief() {
  return {
    generatedAtUnix: Math.floor(Date.parse("2026-09-04T04:00:00Z") / 1000),
    horizonDays: 14,
    freshness: "fresh",
    freshnessPolicyId: "academic-v1",
    summary: { activeCourses: 7, actionRequired: 35, studentComplete: 0 },
    attention: {
      overdueAssignments: 0,
      assignmentsDueWithin24Hours: 0,
      quizzesClosingWithin24Hours: 0,
      undatedActions: 2,
      sourceConflicts: 0,
      announcementsWithin24Hours: 0,
    },
    nextItems: [{
      kind: "assignment",
      id: 10,
      courseName: "Course",
      name: "Assignment",
      timing: "upcoming",
      timestampUnix: Math.floor(Date.parse("2026-09-10T04:00:00Z") / 1000),
    }],
    undatedActions: [],
    recentAnnouncements: [],
    sourceConflicts: [],
    activityCompletion: null,
    courseUpdates: null,
    limitations: [],
  };
}

function calendarSchedule() {
  const firstStart = Math.floor(Date.parse("2026-09-04T07:00:00Z") / 1000);
  const secondStart = Math.floor(Date.parse("2026-09-04T07:30:00Z") / 1000);
  return {
    summary: {
      timedVisible: 2,
      allDayVisible: 1,
      timedConflicts: 1,
    },
    timed: [
      {
        providerKey: "cal:a",
        summary: "Lecture",
        location: "Room 201",
        startsUnix: firstStart,
        endsUnix: firstStart + 3_600,
        selfResponseStatus: "accepted",
      },
      {
        providerKey: "cal:b",
        summary: "Meeting",
        startsUnix: secondStart,
        endsUnix: secondStart + 3_600,
      },
    ],
    allDay: [{
      providerKey: "cal:all",
      summary: "University day",
      startDate: "2026-09-04",
      endDateExclusive: "2026-09-05",
    }],
    conflicts: [{
      overlapStartUnix: secondStart,
      overlapEndUnix: firstStart + 3_600,
      left: { summary: "Lecture" },
      right: { summary: "Meeting" },
    }],
  };
}

function crossSourceConflict() {
  const known = Math.floor(Date.parse("2026-09-11T09:00:00Z") / 1000);
  const candidate = Math.floor(Date.parse("2026-09-09T09:00:00Z") / 1000);
  return {
    version: "calendar-academic-correlation-v1",
    matchPolicy: "explicit_or_exact_normalized_unique_title_only",
    summary: {
      knownFacts: 1,
      calendarOccurrences: 1,
      linkedOccurrences: 1,
      unlinkedOccurrences: 0,
      derivedChangeCandidates: 1,
      agreements: 0,
      conflicts: 1,
      critical: 1,
      high: 0,
      unresolvedChangeCandidates: 0,
      explicitConfirmedLinks: 0,
      exactNormalizedUniqueTitleLinks: 1,
    },
    conflicts: [{
      conflictKey: "manual:secret<->calendar:provider-secret:time",
      candidateKey: "calendar:provider-secret:time",
      factKey: "manual:secret",
      factSourceType: "manual",
      candidateSourceType: "calendar",
      kind: "resit",
      courseName: "ATDS",
      title: "ATDS resit",
      changeType: "time_change",
      field: "startsUnix",
      knownValue: known,
      candidateValue: candidate,
      direction: "earlier",
      severity: "critical",
      reviewRequired: true,
      autoResolveAuthorized: false,
      externalWriteAuthorized: false,
    }],
    unresolved: [],
    limitations: [{ source: "google_calendar", code: "calendar_correlation_uses_retained_state", message: "Retained evidence." }],
    absenceClaimAllowed: false,
    autoResolveAuthorized: false,
    externalWriteAuthorized: false,
  };
}

test("calendar schedule does not change academic action count or action queue", () => {
  const model = buildAcademicMorningShadowBrief({
    academicBrief: academicBrief(),
    calendarSchedule: calendarSchedule(),
  });

  assert.equal(model.version, "morning-shadow-v5");
  assert.equal(model.summary.actionRequired, 35);
  assert.deepEqual(model.nextActions.map((item) => item.id), [10]);
  assert.equal(model.summary.calendarTimedVisible, 2);
  assert.equal(model.summary.calendarAllDayVisible, 1);
  assert.equal(model.summary.calendarTimedConflicts, 1);
  assert.equal(model.schedule.timed.length, 2);
  assert.equal(model.schedule.conflicts.length, 1);
});

test("human morning shadow renders schedule, all-day and conflicts before actions", () => {
  const model = buildAcademicMorningShadowBrief({
    academicBrief: academicBrief(),
    calendarSchedule: calendarSchedule(),
  });
  const text = renderAcademicMorningShadowText(model, {
    locale: "en-GB",
    timeZone: "Europe/Vilnius",
  });

  assert.match(text, /Schedule:/);
  assert.match(text, /Lecture/);
  assert.match(text, /Room 201/);
  assert.match(text, /All-day:/);
  assert.match(text, /University day/);
  assert.match(text, /Calendar conflicts:/);
  assert.match(text, /Lecture ↔ Meeting/);
  assert.equal(text.indexOf("Schedule:") < text.indexOf("Next actions:"), true);
  assert.match(text, /Work: 35 action-required/);
});

test("calendar display limit does not undercount total calendar occurrences", () => {
  const schedule = calendarSchedule();
  schedule.summary.timedVisible = 9;
  const model = buildAcademicMorningShadowBrief({
    academicBrief: academicBrief(),
    calendarSchedule: schedule,
    maxCalendarItems: 1,
  });

  assert.equal(model.schedule.timed.length, 1);
  assert.equal(model.schedule.totalTimed, 9);
  assert.equal(model.summary.calendarTimedVisible, 9);
});

test("cross-source conflicts are compacted without provider keys and rendered before next actions", () => {
  const model = buildAcademicMorningShadowBrief({
    academicBrief: academicBrief(),
    crossSourceAcademic: crossSourceConflict(),
  });

  assert.equal(model.summary.crossSourceLinkedOccurrences, 1);
  assert.equal(model.summary.crossSourceConflicts, 1);
  assert.equal(model.summary.crossSourceCritical, 1);
  assert.equal(model.crossSourceAcademic.conflicts.length, 1);
  assert.equal(model.crossSourceAcademic.conflicts[0].severity, "critical");
  assert.deepEqual(model.crossSourceAcademic.limitationCodes, ["calendar_correlation_uses_retained_state"]);
  assert.equal(model.crossSourceAcademic.absenceClaimAllowed, false);
  assert.equal(model.crossSourceAcademic.autoResolveAuthorized, false);

  const serialized = JSON.stringify(model.crossSourceAcademic);
  assert.equal(serialized.includes("provider-secret"), false);
  assert.equal(serialized.includes("candidateKey"), false);
  assert.equal(serialized.includes("factKey"), false);

  const text = renderAcademicMorningShadowText(model, {
    locale: "en-GB",
    timeZone: "Europe/Vilnius",
  });
  assert.match(text, /Cross-source academic conflicts:/);
  assert.match(text, /\[CRITICAL\] ATDS: ATDS resit/);
  assert.match(text, /manual ↔ calendar/);
  assert.match(text, /review required/);
  assert.equal(text.indexOf("Cross-source academic conflicts:") < text.indexOf("Next actions:"), true);
});

test("zero cross-source conflicts does not render a false verified-none statement", () => {
  const view = crossSourceConflict();
  view.summary.conflicts = 0;
  view.summary.critical = 0;
  view.summary.derivedChangeCandidates = 0;
  view.summary.agreements = 0;
  view.conflicts = [];
  const model = buildAcademicMorningShadowBrief({ academicBrief: academicBrief(), crossSourceAcademic: view });
  const text = renderAcademicMorningShadowText(model);
  assert.equal(text.includes("Cross-source academic conflicts:"), false);
  assert.equal(text.includes("No cross-source conflicts"), false);
});
