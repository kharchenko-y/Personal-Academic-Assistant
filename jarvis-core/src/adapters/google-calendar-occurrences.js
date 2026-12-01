import { canonicalJson } from "../canonical.js";
import {
  CalendarOccurrenceError,
  normalizeGoogleCalendarOccurrence,
} from "../academic/calendar-occurrences.js";

const DEFAULT_HORIZON_DAYS = 14;
const DEFAULT_LOOKBACK_SECONDS = 86_400;
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_PAGE_SIZE = 2500;
const MAX_CALENDARS = 10;
const MAX_OCCURRENCES = 500;

export function createGoogleCalendarOccurrencesAdapter({
  client,
  account,
  calendars,
  now = Date.now,
  horizonDays = DEFAULT_HORIZON_DAYS,
  lookbackSeconds = DEFAULT_LOOKBACK_SECONDS,
  concurrency = DEFAULT_CONCURRENCY,
  pageSize = DEFAULT_PAGE_SIZE,
} = {}) {
  if (!client || typeof client.listOccurrences !== "function") {
    throw new TypeError("Google Calendar client with listOccurrences is required");
  }
  if (!account) throw new TypeError("Google Calendar account identifier is required");
  if (!Array.isArray(calendars)) throw new TypeError("Verified calendar list is required");
  if (calendars.length > MAX_CALENDARS) throw new RangeError(`Calendar scope exceeds maximum of ${MAX_CALENDARS}`);
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 90) throw new RangeError("horizonDays must be between 1 and 90");
  if (!Number.isInteger(lookbackSeconds) || lookbackSeconds < 0 || lookbackSeconds > 7 * 86_400) throw new RangeError("lookbackSeconds must be between 0 and 7 days");
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 5) throw new RangeError("calendar concurrency must be between 1 and 5");
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 2500) throw new RangeError("calendar pageSize must be between 1 and 2500");

  const normalizedCalendars = normalizeCalendars(calendars);

  return Object.freeze({
    sourceType: "google_calendar",
    sourceAccount: account,
    readOnly: true,
    async read() {
      const observedUnix = Math.floor(now() / 1000);
      const windowStartUnix = Math.max(0, observedUnix - lookbackSeconds);
      const windowEndUnix = observedUnix + horizonDays * 86_400;
      const timeMin = new Date(windowStartUnix * 1000).toISOString();
      const timeMax = new Date(windowEndUnix * 1000).toISOString();

      const responses = await mapLimit(normalizedCalendars, concurrency, async (calendar) => {
        const result = await client.listOccurrences({
          calendarId: calendar.id,
          timeMin,
          timeMax,
          singleEvents: true,
          maxResults: pageSize,
        });
        const events = Array.isArray(result) ? result : result?.items;
        if (!Array.isArray(events)) {
          throw new CalendarOccurrenceError(`Calendar ${calendar.id} returned an invalid occurrence list`, "invalid_calendar_occurrence_list");
        }
        return { calendar, events };
      });

      const byKey = new Map();
      let rawCount = 0;
      for (const { calendar, events } of responses) {
        rawCount += events.length;
        if (rawCount > MAX_OCCURRENCES) throw new RangeError(`Calendar occurrence scope exceeds maximum of ${MAX_OCCURRENCES}`);
        for (const event of events) {
          const occurrence = normalizeGoogleCalendarOccurrence(event, {
            calendarId: calendar.id,
            calendarName: calendar.name,
            calendarTimeZone: calendar.timeZone,
          });
          const previous = byKey.get(occurrence.providerKey);
          if (previous && canonicalJson(previous) !== canonicalJson(occurrence)) {
            throw new CalendarOccurrenceError(
              `Calendar occurrence identity conflict for ${occurrence.providerKey}`,
              "duplicate_calendar_occurrence_conflict",
            );
          }
          if (!previous) byKey.set(occurrence.providerKey, occurrence);
        }
      }

      const items = [...byKey.values()]
        .sort(compareOccurrences)
        .map((occurrence) => ({
          entityType: "calendar_occurrence",
          entityKey: occurrence.providerKey,
          payload: occurrence,
          evidence: {
            connector: "google-calendar-contract",
            connectorVersion: "v1",
            operation: "listOccurrences",
            calendarId: occurrence.calendarId,
            eventId: occurrence.eventId,
            recurringEventId: occurrence.recurringEventId,
            observedWindowStartUnix: windowStartUnix,
            observedWindowEndUnix: windowEndUnix,
          },
        }));

      return {
        complete: true,
        cursor: {
          observed_unix: observedUnix,
          window_start_unix: windowStartUnix,
          window_end_unix: windowEndUnix,
          calendar_ids: normalizedCalendars.map((calendar) => calendar.id),
          page_size: pageSize,
        },
        items,
      };
    },
  });
}

function normalizeCalendars(calendars) {
  const ids = new Set();
  return calendars.map((calendar, index) => {
    if (!calendar || typeof calendar !== "object" || !calendar.id || typeof calendar.id !== "string") {
      throw new TypeError(`Calendar ${index} requires a stable id`);
    }
    if (ids.has(calendar.id)) throw new TypeError(`Duplicate calendar id: ${calendar.id}`);
    ids.add(calendar.id);
    return Object.freeze({
      id: calendar.id,
      name: typeof calendar.name === "string" && calendar.name.length > 0 ? calendar.name : null,
      timeZone: typeof calendar.timeZone === "string" && calendar.timeZone.length > 0 ? calendar.timeZone : null,
    });
  });
}

async function mapLimit(items, limit, worker) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function compareOccurrences(left, right) {
  const leftStart = Number.isInteger(left.startsUnix) ? left.startsUnix : Number.MAX_SAFE_INTEGER;
  const rightStart = Number.isInteger(right.startsUnix) ? right.startsUnix : Number.MAX_SAFE_INTEGER;
  return leftStart - rightStart
    || String(left.startDate || "").localeCompare(String(right.startDate || ""))
    || String(left.calendarId).localeCompare(String(right.calendarId))
    || String(left.eventId).localeCompare(String(right.eventId));
}
