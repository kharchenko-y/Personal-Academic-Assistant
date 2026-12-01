import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCalendarSchedule,
  detectTimedCalendarConflicts,
} from "../src/academic/calendar-schedule.js";

const nowUnix = 1_000_000;

function timed(id, startsUnix, endsUnix, overrides = {}) {
  return {
    providerKey: `calendar:${id}`,
    calendarId: "calendar",
    eventId: id,
    summary: id,
    status: "confirmed",
    transparency: "opaque",
    selfResponseStatus: "accepted",
    allDay: false,
    startsUnix,
    endsUnix,
    ...overrides,
  };
}

test("schedule separates live timed, all-day, cancelled, ended and unknown occurrences", () => {
  const schedule = buildCalendarSchedule({
    nowUnix,
    horizonSeconds: 10_000,
    occurrences: [
      timed("upcoming", nowUnix + 100, nowUnix + 200),
      timed("ended", nowUnix - 200, nowUnix - 100),
      timed("cancelled", nowUnix + 300, nowUnix + 400, { status: "cancelled" }),
      { providerKey: "calendar:all-day", eventId: "all-day", status: "confirmed", allDay: true, startDate: "2026-09-04", endDateExclusive: "2026-09-05" },
      { providerKey: "calendar:unknown", eventId: "unknown", status: "confirmed", allDay: false, startsUnix: null, endsUnix: null },
      timed("outside", nowUnix + 20_000, nowUnix + 21_000),
    ],
  });

  assert.deepEqual(schedule.timed.map((item) => item.eventId), ["upcoming"]);
  assert.deepEqual(schedule.ended.map((item) => item.eventId), ["ended"]);
  assert.deepEqual(schedule.cancelled.map((item) => item.eventId), ["cancelled"]);
  assert.deepEqual(schedule.allDay.map((item) => item.eventId), ["all-day"]);
  assert.deepEqual(schedule.unknown.map((item) => item.eventId), ["unknown"]);
  assert.equal(schedule.summary.totalInput, 6);
  assert.equal(schedule.summary.timedVisible, 1);
});

test("overlapping blocking timed occurrences create deterministic pairwise conflicts", () => {
  const conflicts = detectTimedCalendarConflicts([
    timed("a", 100, 300),
    timed("b", 200, 400),
    timed("c", 250, 260),
    timed("later", 500, 600),
  ]);

  assert.equal(conflicts.length, 3);
  assert.deepEqual(conflicts.map((item) => item.key), [
    "calendar:a::calendar:b",
    "calendar:a::calendar:c",
    "calendar:b::calendar:c",
  ]);
  assert.equal(conflicts[0].overlapStartUnix, 200);
  assert.equal(conflicts[0].overlapEndUnix, 300);
  assert.equal(conflicts[0].overlapSeconds, 100);
});

test("touching boundaries are not conflicts", () => {
  const conflicts = detectTimedCalendarConflicts([
    timed("a", 100, 200),
    timed("b", 200, 300),
  ]);
  assert.deepEqual(conflicts, []);
});

test("transparent, cancelled and self-declined occurrences do not block or conflict", () => {
  const base = timed("base", 100, 400);
  const conflicts = detectTimedCalendarConflicts([
    base,
    timed("transparent", 150, 250, { transparency: "transparent" }),
    timed("cancelled", 160, 260, { status: "cancelled" }),
    timed("declined", 170, 270, { selfResponseStatus: "declined" }),
  ]);
  assert.deepEqual(conflicts, []);

  const schedule = buildCalendarSchedule({
    nowUnix: 0,
    horizonSeconds: 1_000,
    occurrences: [base, timed("declined", 170, 270, { selfResponseStatus: "declined" })],
  });
  assert.equal(schedule.summary.blockingTimedVisible, 1);
});

test("all-day occurrences remain visible but are not converted into synthetic timed conflicts", () => {
  const schedule = buildCalendarSchedule({
    nowUnix: 0,
    horizonSeconds: 1_000,
    occurrences: [
      timed("timed", 100, 200),
      { providerKey: "calendar:holiday", eventId: "holiday", status: "confirmed", allDay: true, startDate: "2026-09-04", endDateExclusive: "2026-09-05" },
    ],
  });

  assert.equal(schedule.allDay.length, 1);
  assert.equal(schedule.conflicts.length, 0);
});
