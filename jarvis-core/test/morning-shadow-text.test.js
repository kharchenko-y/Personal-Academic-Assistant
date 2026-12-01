import assert from "node:assert/strict";
import test from "node:test";
import { renderAcademicMorningShadowText } from "../src/academic/morning-shadow-text.js";

function model(overrides = {}) {
  return {
    generatedAtUnix: Math.floor(Date.parse("2026-09-04T04:00:00Z") / 1000),
    health: "limited",
    academicHealth: "limited",
    freshness: "fresh",
    freshnessPolicyId: "academic-v1",
    calendarHealth: "not_connected",
    calendarFreshness: null,
    manualHealth: "not_connected",
    manualCommitments: null,
    summary: {
      actionRequired: 35,
      overdue: 0,
      dueWithin24Hours: 0,
      undatedActions: 2,
    },
    schedule: null,
    referenceSchedule: null,
    nextActions: [{
      kind: "assignment",
      courseName: "Arqus",
      name: "På vei",
      timestampUnix: Math.floor(Date.parse("2026-09-10T04:00:00Z") / 1000),
    }],
    urgentItems: [],
    announcements: [],
    signals: {
      activityCompletion: { totalTracked: 32, incomplete: 32, passed: 0, failed: 0 },
      courseUpdates: { total: 111, coursesWithUpdates: 3, within24Hours: 3, untimedSignals: 84, coverageGaps: 6 },
    },
    sourceConflicts: [{ courseName: "Arqus", name: "Practice Reflection until 21st of December" }],
    limitations: [{ message: "Moodle calendar upcoming events are unavailable." }],
    ...overrides,
  };
}

test("morning shadow renderer stays compact, preserves Unicode and states no-write boundary", () => {
  const text = renderAcademicMorningShadowText(model(), { locale: "en-GB", timeZone: "Europe/Vilnius" });

  assert.match(text, /Jarvis Morning Shadow/);
  assert.match(text, /Academic: limited/);
  assert.match(text, /Calendar: not_connected/);
  assert.match(text, /Manual: not_connected/);
  assert.match(text, /Action|required|Work: 35 action-required/i);
  assert.match(text, /På vei/);
  assert.match(text, /Course updates: 111 rolling facts/);
  assert.match(text, /Source conflicts:/);
  assert.match(text, /Coverage limitations:/);
  assert.match(text, /no external writes or automation replacement authorized/);
});

test("calendar reference point is rendered separately from blocking schedule", () => {
  const point = Math.floor(Date.parse("2026-09-10T06:00:00Z") / 1000);
  const text = renderAcademicMorningShadowText(model({
    calendarHealth: "healthy",
    calendarFreshness: { policyId: "calendar-v1", state: "fresh" },
    schedule: {
      timed: [{
        eventId: "lecture",
        summary: "Mobile Applications",
        startsUnix: Math.floor(Date.parse("2026-09-10T05:00:00Z") / 1000),
        endsUnix: Math.floor(Date.parse("2026-09-10T06:30:00Z") / 1000),
        location: "Room I",
      }],
      allDay: [],
      conflicts: [],
      totalTimed: 1,
      totalAllDay: 0,
      totalConflicts: 0,
    },
    referenceSchedule: {
      timed: [{
        eventId: "participation",
        summary: "Participation",
        calendarName: "VU Moodle Deadlines",
        startsUnix: point,
        endsUnix: point,
        pointInTime: true,
      }],
      allDay: [],
      conflicts: [],
      totalTimed: 1,
      totalAllDay: 0,
      totalConflicts: 0,
    },
    signals: {},
    sourceConflicts: [],
    limitations: [],
  }), { locale: "en-GB", timeZone: "Europe/Vilnius" });

  assert.match(text, /Schedule:/);
  assert.match(text, /Mobile Applications/);
  assert.match(text, /Calendar reference:/);
  assert.match(text, /POINT \| Participation \| \[VU Moodle Deadlines\]/);
  assert.doesNotMatch(text, /Calendar conflicts:/);
});

test("manual required and optional commitments render in separate sections", () => {
  const requiredStart = Math.floor(Date.parse("2026-09-11T09:00:00Z") / 1000);
  const optionalStart = Math.floor(Date.parse("2026-09-04T10:00:00Z") / 1000);
  const text = renderAcademicMorningShadowText(model({
    manualHealth: "healthy",
    manualCommitments: {
      status: "verified",
      required: [{
        id: "resit-atds",
        title: "ATDS resit",
        kind: "resit",
        courseName: "ATDS",
        startsUnix: requiredStart,
        endsUnix: requiredStart + 5_400,
        allDay: false,
      }],
      optional: [{
        id: "optional-event",
        title: "Optional university event",
        kind: "event",
        startsUnix: optionalStart,
        endsUnix: optionalStart,
        allDay: false,
      }],
      unknownObligation: [],
      totalRequired: 1,
      totalOptional: 1,
      totalUnknownObligation: 0,
    },
    signals: {},
    sourceConflicts: [],
    limitations: [],
  }), { locale: "en-GB", timeZone: "Europe/Vilnius" });

  assert.match(text, /Confirmed commitments:/);
  assert.match(text, /RESIT \| ATDS resit \| ATDS/);
  assert.match(text, /Optional commitments:/);
  assert.match(text, /EVENT \| Optional university event/);
  assert.match(text, /Next actions:/);
  assert.match(text, /På vei/);
});

test("dynamic source text cannot inject terminal control sequences", () => {
  const esc = "\u001b";
  const text = renderAcademicMorningShadowText(model({
    referenceSchedule: {
      timed: [{
        eventId: "hostile",
        summary: `${esc}[31mParticipation${esc}[0m`,
        calendarName: `Deadlines\u0007Bell`,
        startsUnix: Math.floor(Date.parse("2026-09-10T06:00:00Z") / 1000),
        endsUnix: Math.floor(Date.parse("2026-09-10T06:00:00Z") / 1000),
        pointInTime: true,
      }],
      allDay: [],
      conflicts: [],
      totalTimed: 1,
      totalAllDay: 0,
      totalConflicts: 0,
    },
    limitations: [{ message: `Source${esc}[2J limitation` }],
    signals: {},
    sourceConflicts: [],
  }));

  assert.equal(text.includes("\u001b"), false);
  assert.equal(text.includes("\u0007"), false);
  assert.match(text, /Participation/);
  assert.match(text, /Deadlines Bell/);
  assert.match(text, /Source \[2J limitation/);
});

test("spring DST transition renders the post-jump Vilnius time", () => {
  const unix = Math.floor(Date.parse("2026-03-29T01:30:00Z") / 1000);
  const text = renderAcademicMorningShadowText(model({
    generatedAtUnix: unix,
    nextActions: [{ kind: "assignment", courseName: "C", name: "After jump", timestampUnix: unix }],
    signals: {},
    sourceConflicts: [],
    limitations: [],
  }), { locale: "en-GB", timeZone: "Europe/Vilnius" });

  assert.match(text, /04:30/);
  assert.match(text, /EEST|GMT\+3/);
});

test("autumn repeated local hour remains distinguishable by timezone abbreviation", () => {
  const summerSide = Math.floor(Date.parse("2026-10-25T00:30:00Z") / 1000);
  const winterSide = Math.floor(Date.parse("2026-10-25T01:30:00Z") / 1000);
  const text = renderAcademicMorningShadowText(model({
    generatedAtUnix: summerSide,
    nextActions: [
      { kind: "assignment", courseName: "C", name: "Before fallback", timestampUnix: summerSide },
      { kind: "assignment", courseName: "C", name: "After fallback", timestampUnix: winterSide },
    ],
    signals: {},
    sourceConflicts: [],
    limitations: [],
  }), { locale: "en-GB", timeZone: "Europe/Vilnius" });

  const clockMatches = text.match(/03:30/g) || [];
  assert.equal(clockMatches.length >= 2, true);
  assert.match(text, /EEST|GMT\+3/);
  assert.match(text, /EET|GMT\+2/);
});
