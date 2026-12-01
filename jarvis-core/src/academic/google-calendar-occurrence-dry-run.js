const READABLE_EVENT_ROLES = new Set(["reader", "writer", "owner"]);

export const GOOGLE_CALENDAR_OCCURRENCE_DRY_RUN_DEFAULTS = Object.freeze({
  horizonDays: 14,
  lookbackSeconds: 86_400,
  maxCalendars: 10,
  pageSize: 100,
});

export async function runGoogleCalendarOccurrenceAcquisitionDryRun({
  client,
  checkedAtUnix,
  horizonDays = GOOGLE_CALENDAR_OCCURRENCE_DRY_RUN_DEFAULTS.horizonDays,
  lookbackSeconds = GOOGLE_CALENDAR_OCCURRENCE_DRY_RUN_DEFAULTS.lookbackSeconds,
  maxCalendars = GOOGLE_CALENDAR_OCCURRENCE_DRY_RUN_DEFAULTS.maxCalendars,
  pageSize = GOOGLE_CALENDAR_OCCURRENCE_DRY_RUN_DEFAULTS.pageSize,
} = {}) {
  validateInputs({ client, checkedAtUnix, horizonDays, lookbackSeconds, maxCalendars, pageSize });

  const windowStartUnix = Math.max(0, checkedAtUnix - lookbackSeconds);
  const windowEndUnix = checkedAtUnix + horizonDays * 86_400;
  const base = {
    version: "google-calendar-occurrence-dry-run-v1",
    provider: "google_calendar",
    checkedAtUnix,
    oauthScope: "https://www.googleapis.com/auth/calendar.readonly",
    windowStartUnix,
    windowEndUnix,
    horizonDays,
    lookbackSeconds,
    maxCalendars,
    pageSize,
    maxPagesPerRead: 1,
    registryReadProven: false,
    occurrenceReadProven: false,
    eligibleCalendarCount: 0,
    calendarsReadCount: 0,
    occurrenceCount: 0,
    scopeCompleteWithinBound: false,
    providerContentReturnedToCaller: false,
    providerContentPersisted: false,
    providerContentLogged: false,
    contentTrust: "untrusted",
    instructionAuthority: "none",
    externalWriteAuthorized: false,
    absenceClaimAllowed: false,
    scheduleAbsenceClaimAllowed: false,
    worldStateMutationAuthorized: false,
    calendarWriteAuthorized: false,
    errorCode: null,
  };

  let registryReadProven = false;
  let occurrenceReadProven = false;
  let eligibleCalendarCount = 0;
  let calendarsReadCount = 0;
  let occurrenceCount = 0;

  try {
    const registry = await client.listCalendars();
    const rows = Array.isArray(registry) ? registry : registry?.items;
    if (!Array.isArray(rows)) throw probeError("Google Calendar registry response is invalid", "invalid_response");
    registryReadProven = true;

    const eligible = [];
    const seen = new Set();
    for (const row of rows) {
      if (!row || typeof row !== "object" || typeof row.id !== "string" || row.id.length === 0) {
        throw probeError("Google Calendar registry contains an invalid entry", "invalid_response");
      }
      if (seen.has(row.id)) throw probeError("Google Calendar registry contains a duplicate calendar", "invalid_response");
      seen.add(row.id);
      if (row.deleted === true || row.hidden === true) continue;
      if (!READABLE_EVENT_ROLES.has(row.accessRole)) continue;
      eligible.push({ id: row.id });
    }

    eligibleCalendarCount = eligible.length;
    if (eligibleCalendarCount === 0) {
      return failureResult(base, {
        state: "degraded",
        errorCode: "no_eligible_calendars",
        registryReadProven,
        occurrenceReadProven,
        eligibleCalendarCount,
        calendarsReadCount,
        occurrenceCount,
      });
    }
    if (eligibleCalendarCount > maxCalendars) {
      return failureResult(base, {
        state: "degraded",
        errorCode: "calendar_scope_limit_exceeded",
        registryReadProven,
        occurrenceReadProven,
        eligibleCalendarCount,
        calendarsReadCount,
        occurrenceCount,
      });
    }

    const timeMin = new Date(windowStartUnix * 1000).toISOString();
    const timeMax = new Date(windowEndUnix * 1000).toISOString();

    for (const calendar of eligible) {
      const result = await client.listOccurrences({
        calendarId: calendar.id,
        timeMin,
        timeMax,
        singleEvents: true,
        maxResults: pageSize,
      });
      const items = Array.isArray(result) ? result : result?.items;
      if (!Array.isArray(items)) throw probeError("Google Calendar occurrence response is invalid", "invalid_response");
      for (const item of items) {
        if (!item || typeof item !== "object") throw probeError("Google Calendar occurrence response contains an invalid entry", "invalid_response");
      }
      occurrenceReadProven = true;
      calendarsReadCount += 1;
      occurrenceCount += items.length;
    }

    return Object.freeze({
      ...base,
      state: "verified_occurrence_read",
      registryReadProven,
      occurrenceReadProven,
      eligibleCalendarCount,
      calendarsReadCount,
      occurrenceCount,
      scopeCompleteWithinBound: true,
    });
  } catch (error) {
    const errorCode = classifyError(error);
    const state = errorCode === "authentication_required" || errorCode === "permission_denied"
      ? "unavailable"
      : "degraded";
    return failureResult(base, {
      state,
      errorCode,
      registryReadProven,
      occurrenceReadProven,
      eligibleCalendarCount,
      calendarsReadCount,
      occurrenceCount,
    });
  }
}

function failureResult(base, details) {
  return Object.freeze({
    ...base,
    state: details.state,
    registryReadProven: details.registryReadProven,
    occurrenceReadProven: details.occurrenceReadProven,
    eligibleCalendarCount: details.eligibleCalendarCount,
    calendarsReadCount: details.calendarsReadCount,
    occurrenceCount: details.occurrenceCount,
    scopeCompleteWithinBound: false,
    errorCode: details.errorCode,
  });
}

function validateInputs({ client, checkedAtUnix, horizonDays, lookbackSeconds, maxCalendars, pageSize }) {
  if (!client || typeof client.listCalendars !== "function" || typeof client.listOccurrences !== "function") {
    throw new TypeError("Google Calendar client with listCalendars and listOccurrences is required");
  }
  if (!Number.isInteger(checkedAtUnix) || checkedAtUnix < 0) throw new RangeError("checkedAtUnix must be a non-negative integer");
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 30) throw new RangeError("horizonDays must be between 1 and 30");
  if (!Number.isInteger(lookbackSeconds) || lookbackSeconds < 0 || lookbackSeconds > 3 * 86_400) {
    throw new RangeError("lookbackSeconds must be between 0 and 3 days");
  }
  if (!Number.isInteger(maxCalendars) || maxCalendars < 1 || maxCalendars > 10) throw new RangeError("maxCalendars must be between 1 and 10");
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 250) throw new RangeError("pageSize must be between 1 and 250");
}

function classifyError(error) {
  const known = new Set([
    "authentication_required",
    "permission_denied",
    "rate_limited",
    "timeout",
    "network_error",
    "response_too_large",
    "pagination_limit_exceeded",
    "invalid_response",
    "not_found",
    "http_error",
    "read_only_violation",
    "read_contract_violation",
  ]);
  return known.has(error?.code) ? error.code : "provider_read_failed";
}

function probeError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}
