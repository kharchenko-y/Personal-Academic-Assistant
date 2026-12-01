import assert from "node:assert/strict";
import test from "node:test";
import { createGoogleCalendarOccurrencesAdapter } from "../src/adapters/google-calendar-occurrences.js";

const nowMillis = Date.parse("2026-09-04T06:00:00Z");

function event(id, start = "2026-09-04T10:00:00+03:00", end = "2026-09-04T11:00:00+03:00", overrides = {}) {
  return {
    id,
    status: "confirmed",
    summary: `Event ${id}`,
    start: { dateTime: start, timeZone: "Europe/Vilnius" },
    end: { dateTime: end, timeZone: "Europe/Vilnius" },
    ...overrides,
  };
}

test("zero verified calendars returns a complete empty scope without provider calls", async () => {
  let calls = 0;
  const adapter = createGoogleCalendarOccurrencesAdapter({
    client: {
      async listOccurrences() {
        calls += 1;
        return [];
      },
    },
    account: "user@example.com",
    calendars: [],
    now: () => nowMillis,
  });

  const result = await adapter.read();

  assert.equal(adapter.sourceType, "google_calendar");
  assert.equal(adapter.sourceAccount, "user@example.com");
  assert.equal(adapter.readOnly, true);
  assert.equal(calls, 0);
  assert.equal(result.complete, true);
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.cursor.calendar_ids, []);
});

test("reads multiple verified calendars with bounded concurrency and normalizes occurrences", async () => {
  let active = 0;
  let maxActive = 0;
  const calls = [];
  const calendars = Array.from({ length: 5 }, (_, index) => ({ id: `cal-${index + 1}`, name: `Calendar ${index + 1}` }));
  const adapter = createGoogleCalendarOccurrencesAdapter({
    client: {
      async listOccurrences(args) {
        calls.push(args);
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return { items: [event(`event-${args.calendarId}`)] };
      },
    },
    account: "user@example.com",
    calendars,
    now: () => nowMillis,
    concurrency: 2,
  });

  const result = await adapter.read();

  assert.equal(maxActive <= 2, true);
  assert.equal(calls.length, 5);
  assert.equal(calls.every((call) => call.singleEvents === true), true);
  assert.equal(calls.every((call) => call.timeMin === "2026-09-03T06:00:00.000Z"), true);
  assert.equal(calls.every((call) => call.timeMax === "2026-09-18T06:00:00.000Z"), true);
  assert.equal(result.items.length, 5);
  assert.equal(result.items.every((item) => item.entityType === "calendar_occurrence"), true);
  assert.equal(result.items.every((item) => item.evidence.operation === "listOccurrences"), true);
  assert.equal(result.cursor.window_start_unix, Math.floor(Date.parse("2026-09-03T06:00:00Z") / 1000));
  assert.equal(result.cursor.window_end_unix, Math.floor(Date.parse("2026-09-18T06:00:00Z") / 1000));
});

test("one malformed calendar response fails the whole authoritative refresh", async () => {
  const adapter = createGoogleCalendarOccurrencesAdapter({
    client: {
      async listOccurrences({ calendarId }) {
        if (calendarId === "bad") return { unexpected: [] };
        return { items: [event("ok")] };
      },
    },
    account: "user@example.com",
    calendars: [{ id: "good" }, { id: "bad" }],
    now: () => nowMillis,
  });

  await assert.rejects(adapter.read(), (error) => {
    assert.equal(error.code, "invalid_calendar_occurrence_list");
    return true;
  });
});

test("identical duplicate occurrence identity is deduplicated across provider pages/calendars", async () => {
  const duplicate = event("same");
  const adapter = createGoogleCalendarOccurrencesAdapter({
    client: {
      async listOccurrences() {
        return { items: [duplicate, { ...duplicate }] };
      },
    },
    account: "user@example.com",
    calendars: [{ id: "calendar-1" }],
    now: () => nowMillis,
  });

  const result = await adapter.read();
  assert.equal(result.items.length, 1);
});

test("same provider identity with conflicting content fails closed", async () => {
  const adapter = createGoogleCalendarOccurrencesAdapter({
    client: {
      async listOccurrences() {
        return {
          items: [
            event("same", undefined, undefined, { summary: "First" }),
            event("same", undefined, undefined, { summary: "Second" }),
          ],
        };
      },
    },
    account: "user@example.com",
    calendars: [{ id: "calendar-1" }],
    now: () => nowMillis,
  });

  await assert.rejects(adapter.read(), (error) => {
    assert.equal(error.code, "duplicate_calendar_occurrence_conflict");
    return true;
  });
});

test("calendar scope and raw occurrence scope are bounded", async () => {
  assert.throws(() => createGoogleCalendarOccurrencesAdapter({
    client: { listOccurrences: async () => [] },
    account: "user@example.com",
    calendars: Array.from({ length: 11 }, (_, index) => ({ id: `cal-${index}` })),
  }), /maximum of 10/);

  const adapter = createGoogleCalendarOccurrencesAdapter({
    client: {
      async listOccurrences() {
        return { items: Array.from({ length: 501 }, (_, index) => event(`event-${index}`)) };
      },
    },
    account: "user@example.com",
    calendars: [{ id: "calendar-1" }],
    now: () => nowMillis,
  });

  await assert.rejects(adapter.read(), /maximum of 500/);
});

test("duplicate calendar identifiers are rejected before any provider read", () => {
  assert.throws(() => createGoogleCalendarOccurrencesAdapter({
    client: { listOccurrences: async () => [] },
    account: "user@example.com",
    calendars: [{ id: "same" }, { id: "same" }],
  }), /Duplicate calendar id/);
});
