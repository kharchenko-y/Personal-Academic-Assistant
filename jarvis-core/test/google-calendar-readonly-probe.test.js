import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyCalendarReadError,
  runGoogleCalendarReadonlyConnectivityProbe,
} from "../src/academic/google-calendar-readonly-probe.js";
import { GOOGLE_CALENDAR_READONLY_SCOPE } from "../src/connectors/google-oauth-bootstrap.js";

test("Calendar connectivity probe proves only bounded registry read without returning content", async () => {
  const client = {
    async listCalendars() {
      return { items: [{ id: "primary", summary: "Private title" }, { id: "study", summary: "Another title" }] };
    },
  };

  const result = await runGoogleCalendarReadonlyConnectivityProbe({ client, checkedAtUnix: 1_788_600_000 });
  assert.equal(result.state, "verified_registry_read");
  assert.equal(result.registryReadProven, true);
  assert.equal(result.calendarCount, 2);
  assert.equal(result.oauthScope, GOOGLE_CALENDAR_READONLY_SCOPE);
  assert.equal(result.providerContentReturnedToCaller, false);
  assert.equal(result.providerContentPersisted, false);
  assert.equal(result.providerContentLogged, false);
  assert.equal(result.externalWriteAuthorized, false);
  assert.equal(result.absenceClaimAllowed, false);
  assert.equal(result.scheduleAbsenceClaimAllowed, false);
  assert.equal(JSON.stringify(result).includes("Private title"), false);
  assert.equal(JSON.stringify(result).includes("Another title"), false);
});

test("Calendar connectivity probe does not convert an empty registry into a schedule absence claim", async () => {
  const result = await runGoogleCalendarReadonlyConnectivityProbe({
    client: { listCalendars: async () => ({ items: [] }) },
    checkedAtUnix: 1_788_600_000,
  });
  assert.equal(result.state, "verified_registry_read");
  assert.equal(result.calendarCount, 0);
  assert.equal(result.absenceClaimAllowed, false);
  assert.equal(result.scheduleAbsenceClaimAllowed, false);
});

test("Calendar connectivity probe classifies auth failure as unavailable", async () => {
  const result = await runGoogleCalendarReadonlyConnectivityProbe({
    client: { listCalendars: async () => { throw Object.assign(new Error("denied"), { code: "permission_denied" }); } },
    checkedAtUnix: 1_788_600_000,
  });
  assert.equal(result.state, "unavailable");
  assert.equal(result.registryReadProven, false);
  assert.equal(result.calendarCount, null);
  assert.equal(result.errorCode, "permission_denied");
});

test("Calendar connectivity probe fails degraded on malformed provider shape", async () => {
  const result = await runGoogleCalendarReadonlyConnectivityProbe({
    client: { listCalendars: async () => ({ calendars: [] }) },
    checkedAtUnix: 1_788_600_000,
  });
  assert.equal(result.state, "degraded");
  assert.equal(result.errorCode, "invalid_response");
});

test("Calendar read error classifier keeps only bounded provider categories", () => {
  assert.equal(classifyCalendarReadError({ code: "rate_limited" }), "rate_limited");
  assert.equal(classifyCalendarReadError({ code: "unexpected" }), "provider_read_failed");
});
