import assert from "node:assert/strict";
import test from "node:test";
import {
  GoogleCalendarRegistryError,
  createGoogleCalendarListAdapter,
} from "../src/adapters/google-calendar-list.js";

const nowMillis = Date.parse("2026-09-04T06:00:00Z");

test("normalizes visible calendar registry without turning provider access role into Jarvis authorization", async () => {
  const adapter = createGoogleCalendarListAdapter({
    client: {
      async listCalendars() {
        return {
          items: [
            {
              id: "secondary",
              summary: "Other",
              timeZone: "Europe/Vilnius",
              selected: false,
              accessRole: "reader",
            },
            {
              id: "primary",
              summary: "User",
              summaryOverride: "Main",
              timeZone: "Europe/Vilnius",
              primary: true,
              selected: true,
              accessRole: "owner",
            },
            {
              id: "hidden",
              summary: "Hidden",
              hidden: true,
              accessRole: "reader",
            },
            {
              id: "deleted",
              summary: "Deleted",
              deleted: true,
              accessRole: "reader",
            },
          ],
        };
      },
    },
    account: "user@example.com",
    now: () => nowMillis,
  });

  const result = await adapter.read();

  assert.equal(adapter.sourceType, "google_calendar");
  assert.equal(adapter.readOnly, true);
  assert.equal(result.complete, true);
  assert.deepEqual(result.items.map((item) => item.entityKey), ["primary", "secondary"]);
  assert.equal(result.items[0].payload.name, "Main");
  assert.equal(result.items[0].payload.accessRole, "owner");
  assert.equal(result.items[0].payload.primary, true);
  assert.equal(result.items[1].payload.primary, null);
  assert.equal(Object.hasOwn(result.items[0].payload, "writable"), false);
  assert.equal(Object.hasOwn(result.items[0].payload, "writableByProviderRole"), false);
  assert.equal(result.cursor.calendar_count, 2);
});

test("hidden calendars are included only when explicitly requested", async () => {
  const client = {
    async listCalendars() {
      return [{ id: "hidden", hidden: true, accessRole: "reader" }];
    },
  };
  const defaultAdapter = createGoogleCalendarListAdapter({ client, account: "user@example.com" });
  const includeAdapter = createGoogleCalendarListAdapter({ client, account: "user@example.com", includeHidden: true });

  assert.equal((await defaultAdapter.read()).items.length, 0);
  assert.equal((await includeAdapter.read()).items.length, 1);
});

test("malformed list, duplicate ids and invalid timezone fail closed", async () => {
  const malformed = createGoogleCalendarListAdapter({
    client: { listCalendars: async () => ({ unexpected: [] }) },
    account: "user@example.com",
  });
  await assert.rejects(malformed.read(), (error) => {
    assert.equal(error instanceof GoogleCalendarRegistryError, true);
    assert.equal(error.code, "invalid_calendar_list_shape");
    return true;
  });

  const duplicate = createGoogleCalendarListAdapter({
    client: { listCalendars: async () => [{ id: "x" }, { id: "x" }] },
    account: "user@example.com",
  });
  await assert.rejects(duplicate.read(), (error) => {
    assert.equal(error.code, "duplicate_calendar_id");
    return true;
  });

  const invalidTimezone = createGoogleCalendarListAdapter({
    client: { listCalendars: async () => [{ id: "x", timeZone: "Mars/Olympus" }] },
    account: "user@example.com",
  });
  await assert.rejects(invalidTimezone.read(), (error) => {
    assert.equal(error.code, "invalid_calendar_timezone");
    return true;
  });
});

test("registry scope is bounded before persistence", async () => {
  const adapter = createGoogleCalendarListAdapter({
    client: {
      listCalendars: async () => Array.from({ length: 3 }, (_, index) => ({ id: `cal-${index}` })),
    },
    account: "user@example.com",
    maxCalendars: 2,
  });

  await assert.rejects(adapter.read(), /exceeds maximum of 2/);
});

test("unknown provider access role remains unknown instead of being promoted", async () => {
  const adapter = createGoogleCalendarListAdapter({
    client: { listCalendars: async () => [{ id: "x", accessRole: "futureRole" }] },
    account: "user@example.com",
  });
  const result = await adapter.read();
  assert.equal(result.items[0].payload.accessRole, "unknown");
});
