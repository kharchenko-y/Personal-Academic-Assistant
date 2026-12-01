import assert from "node:assert/strict";
import test from "node:test";
import {
  assertMorningShadowCalendarOfflineBoundary,
  verifyMorningShadowCalendarProductionIntegration,
} from "../src/academic/morning-shadow-calendar-production-verifier.js";

const nowUnix = 2_000_000_000;

function fixtureStore({ calendarVerifiedAtUnix = nowUnix - 60, occurrenceProjectionStatus = "verified" } = {}) {
  const moodleIso = new Date((nowUnix - 60) * 1000).toISOString();
  const calendarIso = new Date(calendarVerifiedAtUnix * 1000).toISOString();
  const deadlineUnix = nowUnix + 10_800;
  const academicPayloads = {
    academic_course: [{ id: 1, name: "Course", endUnix: null }],
    academic_assignment: [{ id: 77, courseId: 1, courseName: "Course", name: "Deadline Secret", dueUnix: deadlineUnix }],
    academic_submission_state: [{ assignmentId: 77, completionState: "not_submitted", providerStatus: "new" }],
    academic_quiz: [],
    academic_activity_completion: [],
    academic_announcement: [],
    academic_course_update: [],
    academic_course_update_gap: [],
    source_capability_snapshot: [{
      capabilities: {
        courses: { status: "available", missing_functions: [] },
        assignments: { status: "available", missing_functions: [] },
        assignment_status: { status: "available", missing_functions: [] },
        quizzes: { status: "available", missing_functions: [] },
        grades: { status: "unavailable", missing_functions: ["grade_function"] },
        activity_completion: { status: "available", missing_functions: [] },
        announcements: { status: "available", missing_functions: [] },
        course_updates: { status: "available", missing_functions: [] },
        upcoming: { status: "unavailable", missing_functions: ["calendar_function"] },
      },
    }],
  };
  const calendars = [
    { id: "primary-secret-id", name: "Private Main Calendar", primary: true, timeZone: "Europe/Vilnius" },
    { id: "deadline-secret-id", name: "Private Deadlines", primary: false, timeZone: "Europe/Vilnius" },
    { id: "secondary-secret-id", name: "Private Other Calendar", primary: false, timeZone: "Europe/Vilnius" },
  ];
  const occurrences = [
    {
      providerKey: "provider-secret-primary",
      calendarId: "primary-secret-id",
      calendarName: "Private Main Calendar",
      eventId: "event-secret-1",
      summary: "Lecture Secret",
      location: "Room Secret",
      status: "confirmed",
      transparency: "opaque",
      selfResponseStatus: "accepted",
      allDay: false,
      pointInTime: false,
      startsUnix: nowUnix + 3_600,
      endsUnix: nowUnix + 7_200,
    },
    {
      providerKey: "provider-secret-deadline",
      calendarId: "deadline-secret-id",
      calendarName: "Private Deadlines",
      eventId: "event-secret-2",
      summary: "Deadline Secret",
      location: null,
      status: "confirmed",
      transparency: "opaque",
      selfResponseStatus: null,
      allDay: false,
      pointInTime: true,
      startsUnix: deadlineUnix,
      endsUnix: deadlineUnix,
    },
    {
      providerKey: "provider-secret-secondary",
      calendarId: "secondary-secret-id",
      calendarName: "Private Other Calendar",
      eventId: "event-secret-3",
      summary: "Reference Secret",
      location: "Location Secret",
      status: "confirmed",
      transparency: "opaque",
      selfResponseStatus: null,
      allDay: true,
      pointInTime: false,
      startDate: "2033-05-19",
      endDateExclusive: "2033-05-20",
    },
  ];

  return {
    getProjectionScope({ sourceType, scope }) {
      if (sourceType === "google_calendar") {
        return {
          status: scope === "calendar_occurrences" ? occurrenceProjectionStatus : "verified",
          updatedAt: calendarIso,
        };
      }
      return { status: "verified", updatedAt: moodleIso };
    },
    getCheckpoint({ sourceType }) {
      return { updatedAt: sourceType === "google_calendar" ? calendarIso : moodleIso };
    },
    getCurrentEntities({ sourceType, entityType }) {
      let values = [];
      if (sourceType === "vu_moodle") values = academicPayloads[entityType] || [];
      if (sourceType === "google_calendar" && entityType === "calendar_source") values = calendars;
      if (sourceType === "google_calendar" && entityType === "calendar_occurrence") values = occurrences;
      return values.map((payload, index) => ({ entityKey: String(index + 1), payload, evidence: {} }));
    },
    getLatestRunForScope({ scope }) {
      return { id: `run-${scope}`, status: "verified", startedAt: moodleIso, finishedAt: moodleIso, errorCode: null };
    },
  };
}

const safeEnv = {
  JARVIS_OPERATION_MODE: "halt",
  JARVIS_ALLOW_NETWORK: "false",
};

test("offline boundary rejects unsafe operation mode and networking", () => {
  assert.throws(
    () => assertMorningShadowCalendarOfflineBoundary({ ...safeEnv, JARVIS_OPERATION_MODE: "read_only" }),
    (error) => error.code === "unsafe_operation_mode",
  );
  assert.throws(
    () => assertMorningShadowCalendarOfflineBoundary({ ...safeEnv, JARVIS_ALLOW_NETWORK: "true" }),
    (error) => error.code === "network_not_disabled",
  );
});

test("offline boundary rejects provider credentials and external write flags", () => {
  assert.throws(
    () => assertMorningShadowCalendarOfflineBoundary({ ...safeEnv, GOOGLE_CALENDAR_REFRESH_TOKEN: "secret" }),
    (error) => error.code === "provider_credentials_present",
  );
  assert.throws(
    () => assertMorningShadowCalendarOfflineBoundary({ ...safeEnv, JARVIS_ALLOW_WRITES: "false" }),
    (error) => error.code === "external_write_flag_present",
  );
});

test("verifier proves role, busy-time and academic-correlation boundaries without leaking provider content", () => {
  const result = verifyMorningShadowCalendarProductionIntegration({
    store: fixtureStore(),
    moodleAccount: "emokymai.vu.lt",
    calendarAccount: "default",
    nowUnix,
  });

  assert.equal(result.version, "morning-shadow-calendar-production-verifier-v2");
  assert.equal(result.status, "verified_calendar_morning_shadow_integration");
  assert.equal(result.morningShadowVersion, "morning-shadow-v5");
  assert.equal(result.morningShadowReadModelVersion, "morning-shadow-read-model-v5");
  assert.equal(result.calendarWorldStateConsumed, true);
  assert.equal(result.registryProjectionStatus, "verified");
  assert.equal(result.occurrenceProjectionStatus, "verified");
  assert.equal(result.calendarFreshnessState, "fresh");
  assert.equal(result.calendarSourceHealthStatus, "fresh_verified");
  assert.equal(result.calendarRegistryCount, 3);
  assert.equal(result.calendarOccurrenceCount, 3);
  assert.equal(result.roleCounts.schedule, 1);
  assert.equal(result.roleCounts.reference, 2);
  assert.equal(result.roleCounts.primarySchedule, 1);
  assert.equal(result.roleCounts.deadlineReference, 1);
  assert.equal(result.roleCounts.unclassifiedReference, 1);
  assert.equal(result.occurrenceRoleCounts.schedule, 1);
  assert.equal(result.occurrenceRoleCounts.reference, 2);
  assert.equal(result.occurrenceRoleCounts.blocksTime, 1);
  assert.equal(result.busyTimeSemanticsBounded, true);
  assert.equal(result.crossSourceCorrelationBuilt, true);
  assert.equal(result.crossSourceCorrelationVersion, "calendar-academic-correlation-v1");
  assert.equal(result.crossSourceMatchPolicy, "explicit_or_exact_normalized_unique_title_only");
  assert.equal(result.crossSourceSummary.knownFacts, 1);
  assert.equal(result.crossSourceSummary.linkedOccurrences, 1);
  assert.equal(result.crossSourceSummary.unlinkedOccurrences, 2);
  assert.equal(result.crossSourceSummary.agreements, 1);
  assert.equal(result.crossSourceSummary.conflicts, 0);
  assert.equal(result.crossSourceAbsenceClaimAllowed, false);
  assert.equal(result.crossSourceAutoResolveAuthorized, false);
  assert.equal(result.crossSourceExternalWriteAuthorized, false);
  assert.equal(result.providerReadPerformed, false);
  assert.equal(result.productionWorldStateMutated, false);
  assert.equal(result.absenceClaimAllowed, false);
  assert.ok(result.limitationCodes.includes("calendar_role_unclassified"));

  const serialized = JSON.stringify(result);
  for (const secret of [
    "primary-secret-id",
    "deadline-secret-id",
    "secondary-secret-id",
    "Private Main Calendar",
    "Private Deadlines",
    "Private Other Calendar",
    "Lecture Secret",
    "Deadline Secret",
    "Reference Secret",
    "Room Secret",
    "Location Secret",
    "event-secret-1",
    "provider-secret-primary",
    "provider-secret-deadline",
  ]) {
    assert.equal(serialized.includes(secret), false, `result leaked ${secret}`);
  }
});

test("expired Calendar evidence remains consumable but degrades source health and correlation never grants absence", () => {
  const result = verifyMorningShadowCalendarProductionIntegration({
    store: fixtureStore({ calendarVerifiedAtUnix: nowUnix - 7_200 }),
    moodleAccount: "emokymai.vu.lt",
    calendarAccount: "default",
    nowUnix,
  });

  assert.equal(result.status, "verified_calendar_morning_shadow_integration");
  assert.equal(result.calendarFreshnessState, "expired");
  assert.equal(result.calendarSourceHealthStatus, "stale_verified");
  assert.ok(result.sourceHealthLimitationCodes.includes("verified_state_stale"));
  assert.ok(result.crossSourceLimitationCodes.includes("calendar_correlation_uses_retained_state"));
  assert.equal(result.crossSourceAbsenceClaimAllowed, false);
  assert.equal(result.crossSourceAutoResolveAuthorized, false);
  assert.equal(result.absenceClaimAllowed, false);
  assert.equal(result.scheduleAbsenceClaimAllowed, false);
});

test("uninitialized occurrence projection fails closed", () => {
  assert.throws(
    () => verifyMorningShadowCalendarProductionIntegration({
      store: fixtureStore({ occurrenceProjectionStatus: "uninitialized" }),
      moodleAccount: "emokymai.vu.lt",
      calendarAccount: "default",
      nowUnix,
    }),
    (error) => error.code === "calendar_world_state_uninitialized",
  );
});
