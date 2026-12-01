import assert from "node:assert/strict";
import test from "node:test";
import {
  runGoogleCalendarOccurrenceAcquisitionDryRun,
} from "../src/academic/google-calendar-occurrence-dry-run.js";

const CHECKED_AT = 1_788_603_501;

function providerError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

test("occurrence dry-run reads bounded eligible calendars and leaks no provider content", async () => {
  const secretCalendarId = "private-calendar-id@example.com";
  const secretTitle = "Secret lecture title";
  const calls = [];
  const client = {
    async listCalendars() {
      return {
        items: [
          { id: secretCalendarId, accessRole: "owner", primary: true },
          { id: "reader@example.com", accessRole: "reader" },
          { id: "hidden@example.com", accessRole: "owner", hidden: true },
          { id: "freebusy@example.com", accessRole: "freeBusyReader" },
          { id: "deleted@example.com", accessRole: "owner", deleted: true },
        ],
      };
    },
    async listOccurrences(args) {
      calls.push(args);
      return { items: [{ id: "event-1", summary: secretTitle }] };
    },
  };

  const result = await runGoogleCalendarOccurrenceAcquisitionDryRun({
    client,
    checkedAtUnix: CHECKED_AT,
  });

  assert.equal(result.state, "verified_occurrence_read");
  assert.equal(result.registryReadProven, true);
  assert.equal(result.occurrenceReadProven, true);
  assert.equal(result.eligibleCalendarCount, 2);
  assert.equal(result.calendarsReadCount, 2);
  assert.equal(result.occurrenceCount, 2);
  assert.equal(result.scopeCompleteWithinBound, true);
  assert.equal(result.pageSize, 100);
  assert.equal(result.maxPagesPerRead, 1);
  assert.equal(result.absenceClaimAllowed, false);
  assert.equal(result.scheduleAbsenceClaimAllowed, false);
  assert.equal(result.worldStateMutationAuthorized, false);
  assert.equal(result.calendarWriteAuthorized, false);
  assert.equal(calls.length, 2);
  assert.equal(calls.every((call) => call.maxResults === 100), true);
  assert.equal(calls.every((call) => call.singleEvents === true), true);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(secretCalendarId), false);
  assert.equal(serialized.includes(secretTitle), false);
});

test("empty bounded event responses still never authorize absence claims", async () => {
  const client = {
    async listCalendars() {
      return { items: [{ id: "primary", accessRole: "owner", primary: true }] };
    },
    async listOccurrences() {
      return { items: [] };
    },
  };

  const result = await runGoogleCalendarOccurrenceAcquisitionDryRun({
    client,
    checkedAtUnix: CHECKED_AT,
  });

  assert.equal(result.state, "verified_occurrence_read");
  assert.equal(result.occurrenceReadProven, true);
  assert.equal(result.occurrenceCount, 0);
  assert.equal(result.scopeCompleteWithinBound, true);
  assert.equal(result.absenceClaimAllowed, false);
  assert.equal(result.scheduleAbsenceClaimAllowed, false);
});

test("no eligible event-readable calendars fails closed without occurrence calls", async () => {
  let occurrenceCalls = 0;
  const client = {
    async listCalendars() {
      return {
        items: [
          { id: "freebusy", accessRole: "freeBusyReader" },
          { id: "hidden", accessRole: "owner", hidden: true },
        ],
      };
    },
    async listOccurrences() {
      occurrenceCalls += 1;
      return { items: [] };
    },
  };

  const result = await runGoogleCalendarOccurrenceAcquisitionDryRun({
    client,
    checkedAtUnix: CHECKED_AT,
  });

  assert.equal(result.state, "degraded");
  assert.equal(result.errorCode, "no_eligible_calendars");
  assert.equal(result.registryReadProven, true);
  assert.equal(result.occurrenceReadProven, false);
  assert.equal(result.scopeCompleteWithinBound, false);
  assert.equal(occurrenceCalls, 0);
});

test("calendar scope over the explicit maximum fails before event reads", async () => {
  let occurrenceCalls = 0;
  const client = {
    async listCalendars() {
      return {
        items: Array.from({ length: 3 }, (_, index) => ({ id: `calendar-${index}`, accessRole: "reader" })),
      };
    },
    async listOccurrences() {
      occurrenceCalls += 1;
      return { items: [] };
    },
  };

  const result = await runGoogleCalendarOccurrenceAcquisitionDryRun({
    client,
    checkedAtUnix: CHECKED_AT,
    maxCalendars: 2,
  });

  assert.equal(result.state, "degraded");
  assert.equal(result.errorCode, "calendar_scope_limit_exceeded");
  assert.equal(result.eligibleCalendarCount, 3);
  assert.equal(result.calendarsReadCount, 0);
  assert.equal(occurrenceCalls, 0);
});

test("provider pagination overflow remains degraded and incomplete", async () => {
  const client = {
    async listCalendars() {
      return { items: [{ id: "primary", accessRole: "owner" }] };
    },
    async listOccurrences() {
      throw providerError("pagination_limit_exceeded");
    },
  };

  const result = await runGoogleCalendarOccurrenceAcquisitionDryRun({
    client,
    checkedAtUnix: CHECKED_AT,
  });

  assert.equal(result.state, "degraded");
  assert.equal(result.errorCode, "pagination_limit_exceeded");
  assert.equal(result.registryReadProven, true);
  assert.equal(result.occurrenceReadProven, false);
  assert.equal(result.scopeCompleteWithinBound, false);
  assert.equal(result.absenceClaimAllowed, false);
});

test("authentication and permission failures are unavailable rather than empty", async () => {
  for (const code of ["authentication_required", "permission_denied"]) {
    const client = {
      async listCalendars() {
        throw providerError(code);
      },
      async listOccurrences() {
        throw new Error("must not run");
      },
    };

    const result = await runGoogleCalendarOccurrenceAcquisitionDryRun({
      client,
      checkedAtUnix: CHECKED_AT,
    });

    assert.equal(result.state, "unavailable");
    assert.equal(result.errorCode, code);
    assert.equal(result.registryReadProven, false);
    assert.equal(result.absenceClaimAllowed, false);
  }
});

test("invalid local bounds fail before provider execution", async () => {
  let calls = 0;
  const client = {
    async listCalendars() { calls += 1; return { items: [] }; },
    async listOccurrences() { calls += 1; return { items: [] }; },
  };

  await assert.rejects(runGoogleCalendarOccurrenceAcquisitionDryRun({
    client,
    checkedAtUnix: CHECKED_AT,
    pageSize: 251,
  }), RangeError);
  assert.equal(calls, 0);
});
