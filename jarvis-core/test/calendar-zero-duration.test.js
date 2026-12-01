import assert from "node:assert/strict";
import test from "node:test";
import {
  calendarOccurrenceTiming,
  isBlockingCalendarOccurrence,
  normalizeGoogleCalendarOccurrence,
} from "../src/academic/calendar-occurrences.js";
import { buildCalendarSchedule } from "../src/academic/calendar-schedule.js";

test("zero-duration timed deadline remains visible but never blocks time", () => {
  const occurrence = normalizeGoogleCalendarOccurrence({
    id: "deadline-point",
    status: "confirmed",
    summary: "Submit assignment",
    start: { dateTime: "2026-09-10T04:00:00Z" },
    end: { dateTime: "2026-09-10T04:00:00Z" },
  }, { calendarId: "deadlines" });

  const nowUnix = Math.floor(Date.parse("2026-09-09T04:00:00Z") / 1000);
  assert.equal(occurrence.pointInTime, true);
  assert.equal(occurrence.startsUnix, occurrence.endsUnix);
  assert.equal(calendarOccurrenceTiming(occurrence, nowUnix), "starts_within_24h");
  assert.equal(isBlockingCalendarOccurrence(occurrence), false);

  const schedule = buildCalendarSchedule({ occurrences: [occurrence], nowUnix });
  assert.equal(schedule.summary.timedVisible, 1);
  assert.equal(schedule.summary.blockingTimedVisible, 0);
  assert.equal(schedule.summary.timedConflicts, 0);
});

test("negative-duration timed event still fails closed", () => {
  assert.throws(() => normalizeGoogleCalendarOccurrence({
    id: "backwards",
    status: "confirmed",
    start: { dateTime: "2026-09-10T05:00:00Z" },
    end: { dateTime: "2026-09-10T04:00:00Z" },
  }, { calendarId: "calendar-1" }), (error) => {
    assert.equal(error.code, "invalid_calendar_time_range");
    return true;
  });
});
