import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createGoogleCalendarListAdapter } from "../src/adapters/google-calendar-list.js";
import { createGoogleCalendarOccurrencesAdapter } from "../src/adapters/google-calendar-occurrences.js";
import { runIngestion } from "../src/ingest.js";
import { verifyReplay } from "../src/replay.js";
import { openStore } from "../src/store.js";

const quietLogger = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });
const CONFIG = Object.freeze({ operationMode: "read_only" });
const ACCOUNT = "default";

test("Calendar registry and occurrences commit through the same replayable World State contract", async (t) => {
  const fixture = createFixture(t);
  const registryAdapter = createGoogleCalendarListAdapter({
    account: ACCOUNT,
    now: () => Date.parse("2026-09-04T08:00:00Z"),
    client: {
      async listCalendars() {
        return {
          items: [
            { id: "primary", summary: "Primary", primary: true, selected: true, accessRole: "owner", timeZone: "Europe/Vilnius" },
            { id: "timetable", summary: "VU timetable", selected: true, accessRole: "reader", timeZone: "Europe/Vilnius" },
          ],
        };
      },
    },
  });

  const registryFirst = await runIngestion(args(fixture.store, registryAdapter, "calendar_registry"));
  assert.equal(registryFirst.status, "verified");
  assert.equal(registryFirst.inserted, 2);
  assert.equal(fixture.store.getProjectionScope(identity("calendar_registry")).status, "verified");

  const calendars = fixture.store.getCurrentEntities({ ...identity("calendar_registry"), entityType: "calendar_source" })
    .map((entity) => entity.payload);
  const occurrenceAdapter = createGoogleCalendarOccurrencesAdapter({
    account: ACCOUNT,
    calendars,
    now: () => Date.parse("2026-09-04T08:00:00Z"),
    client: {
      async listOccurrences({ calendarId }) {
        if (calendarId === "primary") {
          return { items: [{
            id: "meeting-1",
            status: "confirmed",
            summary: "Study group",
            start: { dateTime: "2026-09-04T14:00:00+03:00" },
            end: { dateTime: "2026-09-04T15:00:00+03:00" },
          }] };
        }
        return { items: [{
          id: "lecture-1",
          status: "confirmed",
          summary: "WWW Development Technologies",
          location: "VI k. kl. (knf)",
          start: { dateTime: "2026-09-08T08:30:00+03:00" },
          end: { dateTime: "2026-09-08T10:00:00+03:00" },
        }] };
      },
    },
  });

  const occurrenceFirst = await runIngestion(args(fixture.store, occurrenceAdapter, "calendar_occurrences"));
  assert.equal(occurrenceFirst.status, "verified");
  assert.equal(occurrenceFirst.inserted, 2);
  assert.equal(fixture.store.getCurrentEntities(identity("calendar_occurrences")).length, 2);

  const replay = verifyReplay(fixture.dbPath);
  assert.equal(replay.matched, true);
  assert.equal(replay.replayableScopes, 2);
  assert.equal(replay.replayableEntities, 4);
});

test("duplicate-only Calendar refreshes advance commits without inventing observations", async (t) => {
  const fixture = createFixture(t);
  const registryAdapter = createGoogleCalendarListAdapter({
    account: ACCOUNT,
    client: { async listCalendars() { return { items: [{ id: "primary", summary: "Primary", accessRole: "owner" }] }; } },
  });
  const registryArgs = args(fixture.store, registryAdapter, "calendar_registry");
  const firstRegistry = await runIngestion(registryArgs);
  const secondRegistry = await runIngestion(registryArgs);
  assert.deepEqual([firstRegistry.inserted, secondRegistry.duplicates], [1, 1]);

  const calendars = fixture.store.getCurrentEntities({ ...identity("calendar_registry"), entityType: "calendar_source" })
    .map((entity) => entity.payload);
  const occurrenceAdapter = createGoogleCalendarOccurrencesAdapter({
    account: ACCOUNT,
    calendars,
    client: { async listOccurrences() { return { items: [{
      id: "event-1",
      status: "confirmed",
      start: { dateTime: "2026-09-06T10:00:00+03:00" },
      end: { dateTime: "2026-09-06T11:00:00+03:00" },
    }] }; } },
  });
  const occurrenceArgs = args(fixture.store, occurrenceAdapter, "calendar_occurrences");
  const firstOccurrence = await runIngestion(occurrenceArgs);
  const secondOccurrence = await runIngestion(occurrenceArgs);
  assert.deepEqual([firstOccurrence.inserted, secondOccurrence.duplicates], [1, 1]);

  assert.equal(fixture.store.countEvents(), 2);
  assert.equal(fixture.store.getStatus().scopeCommits, 4);
  assert.equal(verifyReplay(fixture.dbPath).matched, true);
});

test("single Calendar event move and provider cancellation remain one stable current entity", async (t) => {
  const fixture = createFixture(t);
  let version = "initial";
  const calendars = [{ id: "primary", name: "Primary", timeZone: "Europe/Vilnius" }];
  const adapter = createGoogleCalendarOccurrencesAdapter({
    account: ACCOUNT,
    calendars,
    now: () => Date.parse("2026-09-04T08:00:00Z"),
    client: {
      async listOccurrences() {
        if (version === "cancelled") return { items: [{ id: "movable", status: "cancelled" }] };
        const start = version === "initial" ? "2026-09-07T10:00:00+03:00" : "2026-09-07T13:00:00+03:00";
        const end = version === "initial" ? "2026-09-07T11:00:00+03:00" : "2026-09-07T14:00:00+03:00";
        return { items: [{ id: "movable", status: "confirmed", summary: "Lecture", start: { dateTime: start }, end: { dateTime: end } }] };
      },
    },
  });
  const ingestion = args(fixture.store, adapter, "calendar_occurrences");

  const first = await runIngestion(ingestion);
  assert.equal(first.inserted, 1);
  let current = fixture.store.getCurrentEntities(identity("calendar_occurrences"));
  assert.equal(current.length, 1);
  assert.equal(current[0].entityKey, "primary:movable:single");
  const firstStart = current[0].payload.startsUnix;

  version = "moved";
  const moved = await runIngestion(ingestion);
  assert.equal(moved.changed, 1);
  current = fixture.store.getCurrentEntities(identity("calendar_occurrences"));
  assert.equal(current.length, 1);
  assert.equal(current[0].entityKey, "primary:movable:single");
  assert.notEqual(current[0].payload.startsUnix, firstStart);

  version = "cancelled";
  const cancelled = await runIngestion(ingestion);
  assert.equal(cancelled.changed, 1);
  assert.equal(cancelled.removed, 0);
  current = fixture.store.getCurrentEntities(identity("calendar_occurrences"));
  assert.equal(current.length, 1);
  assert.equal(current[0].entityKey, "primary:movable:single");
  assert.equal(current[0].payload.status, "cancelled");
  assert.equal(current[0].payload.startsUnix, null);

  assert.equal(fixture.store.countEvents(), 3);
  assert.equal(verifyReplay(fixture.dbPath).matched, true);
});

function createFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-calendar-ingest-"));
  const dbPath = path.join(directory, "state.sqlite");
  const store = openStore(dbPath);
  t.after(() => {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { dbPath, store };
}

function args(store, adapter, scope) {
  return { store, adapter, config: CONFIG, logger: quietLogger, scope, triggerName: "test" };
}

function identity(scope) {
  return { sourceType: "google_calendar", sourceAccount: ACCOUNT, scope };
}
