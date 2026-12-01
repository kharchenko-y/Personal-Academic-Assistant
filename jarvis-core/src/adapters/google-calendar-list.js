const MAX_CALENDARS = 50;
const ACCESS_ROLES = new Set(["freeBusyReader", "reader", "writer", "owner"]);

export function createGoogleCalendarListAdapter({
  client,
  account,
  includeHidden = false,
  maxCalendars = MAX_CALENDARS,
  now = Date.now,
} = {}) {
  if (!client || typeof client.listCalendars !== "function") {
    throw new TypeError("Google Calendar client with listCalendars is required");
  }
  if (!account) throw new TypeError("Google Calendar account identifier is required");
  if (!Number.isInteger(maxCalendars) || maxCalendars < 1 || maxCalendars > MAX_CALENDARS) {
    throw new RangeError(`maxCalendars must be between 1 and ${MAX_CALENDARS}`);
  }

  return Object.freeze({
    sourceType: "google_calendar",
    sourceAccount: account,
    readOnly: true,
    async read() {
      const observedUnix = Math.floor(now() / 1000);
      const result = await client.listCalendars();
      const rows = Array.isArray(result) ? result : result?.items;
      if (!Array.isArray(rows)) {
        throw new GoogleCalendarRegistryError("Calendar list response is invalid", "invalid_calendar_list_shape");
      }
      if (rows.length > maxCalendars) {
        throw new RangeError(`Calendar registry exceeds maximum of ${maxCalendars}`);
      }

      const seen = new Set();
      const items = [];
      for (const row of rows) {
        if (!row || typeof row !== "object" || !row.id || typeof row.id !== "string") {
          throw new GoogleCalendarRegistryError("Calendar list entry has no stable id", "invalid_calendar_list_entry");
        }
        if (seen.has(row.id)) {
          throw new GoogleCalendarRegistryError(`Duplicate calendar id: ${row.id}`, "duplicate_calendar_id");
        }
        seen.add(row.id);
        if (row.deleted === true) continue;
        if (!includeHidden && row.hidden === true) continue;

        const timeZone = stringOrNull(row.timeZone);
        if (timeZone && !isValidTimeZone(timeZone)) {
          throw new GoogleCalendarRegistryError(`Calendar ${row.id} has invalid timezone`, "invalid_calendar_timezone");
        }
        const accessRole = ACCESS_ROLES.has(row.accessRole) ? row.accessRole : "unknown";
        items.push({
          entityType: "calendar_source",
          entityKey: row.id,
          payload: {
            id: row.id,
            name: stringOrNull(row.summaryOverride) || stringOrNull(row.summary),
            timeZone,
            primary: booleanOrNull(row.primary),
            selected: booleanOrNull(row.selected),
            hidden: booleanOrNull(row.hidden),
            accessRole,
          },
          evidence: {
            connector: "google-calendar-contract",
            connectorVersion: "v1",
            operation: "listCalendars",
            calendarId: row.id,
          },
        });
      }

      items.sort((left, right) => Number(right.payload.primary === true) - Number(left.payload.primary === true)
        || String(left.payload.name || "").localeCompare(String(right.payload.name || ""))
        || left.entityKey.localeCompare(right.entityKey));

      return {
        complete: true,
        cursor: {
          observed_unix: observedUnix,
          calendar_count: items.length,
          include_hidden: includeHidden,
        },
        items,
      };
    },
  });
}

export class GoogleCalendarRegistryError extends Error {
  constructor(message, code = "google_calendar_registry_error") {
    super(message);
    this.name = "GoogleCalendarRegistryError";
    this.code = code;
  }
}

function isValidTimeZone(value) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function booleanOrNull(value) {
  return typeof value === "boolean" ? value : null;
}

function stringOrNull(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}
