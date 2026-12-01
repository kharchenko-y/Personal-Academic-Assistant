import assert from "node:assert/strict";
import test from "node:test";
import { buildLocalCalendarReadModel } from "../src/academic/calendar-read-model.js";

function makeStore({
  registryStatus = "verified",
  occurrenceStatus = "verified",
  verifiedAt = "2026-09-04T08:00:00.000Z",
  calendars = [{ id: "primary", name: "Main", timeZone: "Europe/Vilnius", primary: true }],
  occurrences = [],
} = {}) {
  return {
    getProjectionScope({ scope }) {
      const status = scope === "calendar_registry" ? registryStatus : occurrenceStatus;
      return status === "uninitialized"
        ? { status: "uninitialized", lastCompleteRunId: null, updatedAt: null }
        : { status, lastCompleteRunId: `run-${scope}`, updatedAt: verifiedAt };
    },
    getCheckpoint({ scope }) {
      const status = scope === "calendar_registry" ? registryStatus : occurrenceStatus;
      return status === "uninitialized" ? null : { cursor: {}, lastCompleteRunId: `run-${scope}`, updatedAt: verifiedAt };
    },
    getCurrentEntities({ scope, entityType }) {
      if (scope === "calendar_registry" && entityType === "calendar_source") return calendars.map((payload) => ({ payload }));
      if (scope === "calendar_occurrences" && entityType === "calendar_occurrence") return occurrences.map((payload) => ({ payload }));
      return [];
    },
  };
}

function timedOccurrence(overrides = {}) {
  return {
    providerKey: "primary:event-1:single",
    calendarId: "primary",
    eventId: "event-1",
    summary: "Lecture",
    allDay: false,
    status: "confirmed",
    transparency: "opaque",
    selfResponseStatus: "accepted",
    startsUnix: 1_788_516_000,
    endsUnix: 1_788_519_600,
    ...overrides,
  };
}

test("verified calendar projections produce a fresh local schedule", () => {
  const model = buildLocalCalendarReadModel({
    store: makeStore({ occurrences: [timedOccurrence()] }),
    account: "default",
    nowUnix: 1_788_510_600,
    horizonDays: 14,
  });

  assert.equal(model.freshness.policyId, "calendar-v1");
  assert.equal(model.freshness.state, "fresh");
  assert.equal(model.calendarRolePolicyId, "calendar-role-v1");
  assert.equal(model.calendars.length, 1);
  assert.equal(model.occurrences.length, 1);
  assert.equal(model.occurrences[0].calendarRole, "schedule");
  assert.equal(model.schedule.summary.timedVisible, 1);
  assert.equal(model.schedule.summary.blockingTimedVisible, 1);
  assert.equal(model.referenceSchedule.summary.totalInput, 0);
  assert.deepEqual(model.limitations, []);
});

test("deadline-like calendar remains visible as reference but stays outside the schedule", () => {
  const calendars = [
    { id: "primary", name: "Main", primary: true, timeZone: "Europe/Vilnius" },
    { id: "deadlines", name: "VU Moodle Deadlines", primary: false, timeZone: "Europe/Vilnius" },
  ];
  const model = buildLocalCalendarReadModel({
    store: makeStore({
      calendars,
      occurrences: [
        timedOccurrence(),
        timedOccurrence({
          providerKey: "deadlines:participation:single",
          calendarId: "deadlines",
          eventId: "participation",
          summary: "Participation",
          startsUnix: 1_788_516_600,
          endsUnix: 1_788_519_000,
        }),
      ],
    }),
    account: "default",
    nowUnix: 1_788_510_600,
  });

  assert.equal(model.schedule.summary.timedVisible, 1);
  assert.equal(model.schedule.summary.blockingTimedVisible, 1);
  assert.equal(model.schedule.summary.timedConflicts, 0);
  assert.equal(model.referenceSchedule.summary.timedVisible, 1);
  const deadlineRole = model.calendarRoles.find((item) => item.calendarId === "deadlines");
  assert.equal(deadlineRole.role, "reference");
  assert.equal(deadlineRole.reason, "deadline_calendar_name");
  const participation = model.referenceSchedule.timed.find((item) => item.eventId === "participation");
  assert.equal(participation.blocking, false);
});

test("unknown secondary calendar is reference-only until explicitly classified", () => {
  const store = makeStore({
    calendars: [{ id: "secondary", name: "Side calendar", primary: false }],
    occurrences: [timedOccurrence({ providerKey: "secondary:event-1:single", calendarId: "secondary" })],
  });
  const model = buildLocalCalendarReadModel({ store, account: "default", nowUnix: 1_788_510_600 });

  assert.equal(model.schedule.summary.timedVisible, 0);
  assert.equal(model.referenceSchedule.summary.timedVisible, 1);
  assert.equal(model.limitations.some((item) => item.code === "calendar_role_unclassified"), true);

  const overridden = buildLocalCalendarReadModel({
    store,
    account: "default",
    nowUnix: 1_788_510_600,
    roleOverrides: { secondary: "schedule" },
  });
  assert.equal(overridden.schedule.summary.blockingTimedVisible, 1);
  assert.equal(overridden.referenceSchedule.summary.totalInput, 0);
  assert.equal(overridden.limitations.some((item) => item.code === "calendar_role_unclassified"), false);
});

test("uninitialized occurrence projection never becomes verified empty schedule", () => {
  const model = buildLocalCalendarReadModel({
    store: makeStore({ occurrenceStatus: "uninitialized", occurrences: [] }),
    account: "default",
    nowUnix: 1_788_510_600,
  });

  assert.equal(model.freshness.state, "incomplete");
  assert.equal(model.schedule, null);
  assert.equal(model.referenceSchedule, null);
  assert.equal(model.limitations.some((item) => item.code === "calendar_projection_uninitialized"), true);
});

test("expired occurrence facts remain visible but carry an explicit limitation", () => {
  const model = buildLocalCalendarReadModel({
    store: makeStore({ verifiedAt: "2026-09-04T06:00:00.000Z", occurrences: [timedOccurrence()] }),
    account: "default",
    nowUnix: 1_788_516_000,
  });

  assert.equal(model.freshness.sources.occurrences.state, "expired");
  assert.equal(model.freshness.state, "expired");
  assert.equal(model.schedule.summary.timedVisible, 1);
  assert.equal(model.limitations.some((item) => item.code === "calendar_freshness_expired"), true);
});

test("stale occurrence projection preserves last-known schedule without claiming freshness", () => {
  const model = buildLocalCalendarReadModel({
    store: makeStore({ occurrenceStatus: "stale", occurrences: [timedOccurrence()] }),
    account: "default",
    nowUnix: 1_788_510_600,
  });

  assert.equal(model.freshness.state, "stale");
  assert.equal(model.schedule.summary.timedVisible, 1);
  assert.equal(model.limitations.some((item) => item.code === "calendar_projection_stale"), true);
});
