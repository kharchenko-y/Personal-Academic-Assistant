import { GOOGLE_CALENDAR_READONLY_SCOPE } from "../connectors/google-oauth-bootstrap.js";

const VERSION = "google-calendar-readonly-connectivity-probe-v1";

export async function runGoogleCalendarReadonlyConnectivityProbe({ client, checkedAtUnix } = {}) {
  assertClient(client);
  if (!Number.isInteger(checkedAtUnix) || checkedAtUnix < 0) {
    throw new TypeError("checkedAtUnix must be a non-negative integer");
  }

  try {
    const result = await client.listCalendars();
    const rows = normalizeCalendarList(result);
    return freezeResult({
      state: "verified_registry_read",
      checkedAtUnix,
      calendarCount: rows.length,
      errorCode: null,
    });
  } catch (error) {
    const errorCode = classifyCalendarReadError(error);
    return freezeResult({
      state: ["authentication_required", "permission_denied"].includes(errorCode) ? "unavailable" : "degraded",
      checkedAtUnix,
      calendarCount: null,
      errorCode,
    });
  }
}

export function classifyCalendarReadError(error) {
  const code = error?.code;
  if ([
    "authentication_required",
    "permission_denied",
    "rate_limited",
    "timeout",
    "network_error",
    "response_too_large",
    "pagination_limit_exceeded",
    "invalid_response",
  ].includes(code)) return code;
  return "provider_read_failed";
}

function normalizeCalendarList(value) {
  if (!value || typeof value !== "object" || !Array.isArray(value.items)) {
    throw Object.assign(new Error("Google Calendar list response is invalid"), { code: "invalid_response" });
  }
  if (value.items.length > 5_000) {
    throw Object.assign(new Error("Google Calendar list response is unexpectedly large"), { code: "invalid_response" });
  }
  return value.items;
}

function freezeResult({ state, checkedAtUnix, calendarCount, errorCode }) {
  return Object.freeze({
    version: VERSION,
    provider: "google_calendar",
    state,
    checkedAtUnix,
    oauthScope: GOOGLE_CALENDAR_READONLY_SCOPE,
    registryReadProven: state === "verified_registry_read",
    calendarCount,
    providerContentReturnedToCaller: false,
    providerContentPersisted: false,
    providerContentLogged: false,
    contentTrust: "untrusted",
    instructionAuthority: "none",
    externalWriteAuthorized: false,
    absenceClaimAllowed: false,
    scheduleAbsenceClaimAllowed: false,
    errorCode,
  });
}

function assertClient(client) {
  if (!client || typeof client !== "object" || typeof client.listCalendars !== "function") {
    throw new TypeError("Google Calendar read-only client is required");
  }
}
