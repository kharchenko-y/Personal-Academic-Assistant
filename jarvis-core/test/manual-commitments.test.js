import assert from "node:assert/strict";
import test from "node:test";
import {
  activeManualCommitments,
  commitmentTimingState,
  normalizeManualCommitment,
} from "../src/academic/manual-commitments.js";

const nowUnix = Math.floor(Date.parse("2026-09-04T09:00:00Z") / 1000);

function base(overrides = {}) {
  return {
    id: "resit-atds",
    title: "ATDS resit",
    domain: "academic",
    kind: "resit",
    obligation: "required",
    status: "active",
    confirmedAt: "2026-08-28T12:00:00+03:00",
    startsAt: "2026-09-11T12:00:00+03:00",
    endsAt: "2026-09-11T13:30:00+03:00",
    courseName: "ATDS",
    ...overrides,
  };
}

test("normalizes a required timed resit with explicit provenance time", () => {
  const item = normalizeManualCommitment(base());
  assert.equal(item.id, "resit-atds");
  assert.equal(item.kind, "resit");
  assert.equal(item.obligation, "required");
  assert.equal(item.status, "active");
  assert.equal(item.allDay, false);
  assert.equal(item.pointInTime, false);
  assert.equal(item.endsUnix > item.startsUnix, true);
  assert.equal(item.confirmedAtUnix, Math.floor(Date.parse("2026-08-28T09:00:00Z") / 1000));
});

test("point-in-time manual commitment is valid and does not need a synthetic duration", () => {
  const item = normalizeManualCommitment(base({ endsAt: undefined }));
  assert.equal(item.pointInTime, true);
  assert.equal(item.startsUnix, item.endsUnix);
});

test("manual commitment supports explicit all-day exclusive ranges", () => {
  const item = normalizeManualCommitment(base({
    kind: "event",
    startsAt: undefined,
    endsAt: undefined,
    startDate: "2026-09-20",
    endDateExclusive: "2026-09-21",
  }));
  assert.equal(item.allDay, true);
  assert.equal(item.startDate, "2026-09-20");
  assert.equal(item.endDateExclusive, "2026-09-21");
});

test("all-day timing uses the local commitment date instead of UTC date", () => {
  const item = normalizeManualCommitment(base({
    kind: "event",
    startsAt: undefined,
    endsAt: undefined,
    startDate: "2026-09-04",
    endDateExclusive: "2026-09-05",
    timeZone: "Europe/Vilnius",
  }));
  const localHalfPastMidnight = Math.floor(Date.parse("2026-09-03T21:30:00Z") / 1000);
  assert.equal(commitmentTimingState(item, localHalfPastMidnight), "current");
});

test("active commitments sort chronologically across all-day and timed representations", () => {
  const allDayTomorrow = normalizeManualCommitment(base({
    id: "all-day-tomorrow",
    title: "All-day tomorrow",
    kind: "event",
    startsAt: undefined,
    endsAt: undefined,
    startDate: "2026-09-05",
    endDateExclusive: "2026-09-06",
    timeZone: "Europe/Vilnius",
  }));
  const timedSameDay = normalizeManualCommitment(base({
    id: "timed-same-day",
    title: "Timed same day",
    startsAt: "2026-09-05T08:00:00+03:00",
    endsAt: "2026-09-05T09:00:00+03:00",
  }));
  const laterResit = normalizeManualCommitment(base());
  const undated = normalizeManualCommitment(base({
    id: "undated",
    title: "Undated",
    startsAt: undefined,
    endsAt: undefined,
  }));

  const active = activeManualCommitments([laterResit, undated, timedSameDay, allDayTomorrow], nowUnix);
  assert.deepEqual(active.map((item) => item.id), [
    "all-day-tomorrow",
    "timed-same-day",
    "resit-atds",
    "undated",
  ]);
});

test("invalid manual timezone fails closed", () => {
  assert.throws(() => normalizeManualCommitment(base({ timeZone: "Mars/Olympus" })),
    (error) => error.code === "invalid_manual_commitment_timezone");
});

test("naive datetimes and backwards ranges fail closed", () => {
  assert.throws(() => normalizeManualCommitment(base({ startsAt: "2026-09-11T12:00:00" })),
    (error) => error.code === "manual_commitment_datetime_missing_offset");
  assert.throws(() => normalizeManualCommitment(base({
    startsAt: "2026-09-11T13:30:00+03:00",
    endsAt: "2026-09-11T12:00:00+03:00",
  })), (error) => error.code === "invalid_manual_commitment_range");
});

test("mixing timed and all-day fields fails closed", () => {
  assert.throws(() => normalizeManualCommitment(base({ startDate: "2026-09-11", endDateExclusive: "2026-09-12" })),
    (error) => error.code === "invalid_manual_commitment_timing");
});

test("active view excludes completed, cancelled and ended commitments", () => {
  const future = normalizeManualCommitment(base());
  const optional = normalizeManualCommitment(base({
    id: "optional-event",
    title: "Optional event",
    kind: "event",
    obligation: "optional",
    startsAt: "2026-09-12T10:00:00+03:00",
    endsAt: "2026-09-12T11:00:00+03:00",
  }));
  const completed = normalizeManualCommitment(base({ id: "completed", status: "completed" }));
  const cancelled = normalizeManualCommitment(base({ id: "cancelled", status: "cancelled" }));
  const ended = normalizeManualCommitment(base({
    id: "past",
    startsAt: "2026-09-01T10:00:00+03:00",
    endsAt: "2026-09-01T11:00:00+03:00",
  }));

  const active = activeManualCommitments([future, optional, completed, cancelled, ended], nowUnix);
  assert.deepEqual(active.map((item) => item.id), ["resit-atds", "optional-event"]);
  assert.equal(commitmentTimingState(completed, nowUnix), "completed");
  assert.equal(commitmentTimingState(cancelled, nowUnix), "cancelled");
});
