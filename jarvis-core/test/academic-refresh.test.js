import assert from "node:assert/strict";
import test from "node:test";

import {
  ACADEMIC_REFRESH_SOURCE_HEALTH_COMPATIBILITY_VERSION,
  ACADEMIC_REFRESH_VERSION,
  buildAcademicRefreshV1,
} from "../src/academic/academic-refresh.js";

const GENERATED_AT = 20_000;
const SOURCE_KEYS = ["moodle", "gmail", "calendar", "manual"];
const COVERAGE = {
  moodle: "moodle_world_state_bounded_scopes",
  calendar: "calendar_world_state_bounded_scopes",
  gmail: "gmail_query_scope_only",
  manual: "manual_commitments_world_state",
};

function makeRecord(sourceId, overrides = {}) {
  const record = {
    sourceId,
    status: "fresh_verified",
    refreshAttempted: false,
    refreshSucceeded: false,
    lastVerifiedAtUnix: 19_900,
    ageSeconds: 100,
    freshnessState: "fresh",
    coverageClaim: COVERAGE[sourceId] ?? null,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
    limitations: [],
    ...overrides,
  };

  if (Object.hasOwn(overrides, "lastVerifiedAtUnix") && !Object.hasOwn(overrides, "ageSeconds")) {
    record.ageSeconds = record.lastVerifiedAtUnix === null ? null : GENERATED_AT - record.lastVerifiedAtUnix;
  }
  if (!Object.hasOwn(overrides, "limitations")) {
    const mandatory = {
      refresh_unavailable: "current_refresh_unavailable",
      refresh_failed: "current_refresh_failed",
      stale_verified: "verified_state_stale",
      uninitialized: "source_uninitialized",
      not_connected: "source_not_connected",
    }[record.status];
    record.limitations = mandatory ? [mandatory] : [];
  }
  return record;
}

function overallHealth(sources) {
  const required = Object.values(sources).filter((record) => record.status !== "not_connected");
  if (required.length === 0) return "insufficient";
  if (required.some((record) => record.status === "uninitialized")) return "insufficient";
  if (required.some((record) => record.status !== "fresh_verified" || record.limitations.length > 0)) return "degraded";
  return "healthy";
}

function makeSourceHealth(overrides = {}) {
  const sources = Object.fromEntries(
    SOURCE_KEYS.map((sourceId) => [sourceId, makeRecord(sourceId, overrides[sourceId] ?? {})]),
  );
  return {
    version: "morning-source-health-v1",
    generatedAtUnix: GENERATED_AT,
    overallHealth: overallHealth(sources),
    sources,
  };
}

function action(id = "a1", name = "Assignment A") {
  return {
    kind: "assignment",
    id,
    courseId: "c1",
    courseName: "Synthetic Course",
    name,
    actionState: "action_required",
    timing: "due_within_24h",
    timestampUnix: 20_500,
    opensUnix: null,
    effectiveDeadlineUnix: 20_500,
    deadlineKind: "due",
    completionState: "incomplete",
    providerStatus: "open",
    sourceQueue: "dated",
    sourceConflict: null,
  };
}

function announcement(id = "n1") {
  return {
    id,
    courseId: "c1",
    courseName: "Synthetic Course",
    title: "Synthetic announcement",
    name: "Synthetic announcement",
    createdUnix: 19_950,
    modifiedUnix: 19_960,
  };
}

function schedule(providerKey = "cal-1") {
  return {
    timed: [{
      providerKey,
      calendarId: "calendar-1",
      calendarName: "University",
      eventId: "event-1",
      summary: "Synthetic lecture",
      location: "Room 101",
      status: "confirmed",
      transparency: "opaque",
      selfResponseStatus: "accepted",
      calendarRole: "schedule",
      allDay: false,
      pointInTime: false,
      startsUnix: 21_000,
      endsUnix: 22_000,
      startDate: null,
      endDateExclusive: null,
      timing: "upcoming",
    }],
    allDay: [],
    conflicts: [],
    totalTimed: 1,
    totalAllDay: 0,
    totalConflicts: 0,
  };
}

function emptySchedule() {
  return {
    timed: [],
    allDay: [],
    conflicts: [],
    totalTimed: 0,
    totalAllDay: 0,
    totalConflicts: 0,
  };
}

function makeReadModel({ sourceOverrides = {}, morningOverrides = {}, gmail = "canonical" } = {}) {
  const sourceHealth = makeSourceHealth(sourceOverrides);
  const morning = {
    version: "morning-shadow-v5",
    generatedAtUnix: GENERATED_AT,
    freshness: "fresh",
    sourceHealthVersion: "morning-source-health-v1",
    sourceHealth: structuredClone(sourceHealth.sources),
    calendarFreshness: { state: "fresh" },
    sourceConflicts: [],
    limitations: [],
    urgentItems: [action("urgent-1", "Urgent Assignment")],
    nextActions: [action()],
    crossSourceAcademic: null,
    schedule: schedule(),
    manualCommitments: null,
    announcements: [announcement()],
    summary: {
      activeCourses: 1,
      actionRequired: 1,
      studentComplete: 0,
      overdue: 0,
      dueWithin24Hours: 1,
      quizClosingWithin24Hours: 0,
      undatedActions: 0,
      sourceConflicts: 0,
      announcementsWithin24Hours: 1,
      calendarTimedVisible: 1,
      calendarAllDayVisible: 0,
      calendarTimedConflicts: 0,
      calendarReferenceTimedVisible: 0,
      calendarReferenceAllDayVisible: 0,
      manualRequired: null,
      manualOptional: null,
      manualUnknownObligation: null,
      crossSourceLinkedOccurrences: null,
      crossSourceConflicts: null,
      crossSourceCritical: null,
      crossSourceHigh: null,
      crossSourceUnresolved: null,
    },
    referenceSchedule: emptySchedule(),
    signals: {
      activityCompletion: null,
      courseUpdates: null,
    },
    ...morningOverrides,
  };

  return {
    version: "morning-shadow-read-model-v5",
    generatedAtUnix: GENERATED_AT,
    sourceHealth,
    morning,
    gmail: gmail === "canonical" ? {
      version: "gmail-readonly-read-model-v1",
      semanticContentAvailable: false,
      semanticRecognitionAuthorized: false,
      instructionAuthority: "none",
      externalWriteAuthorized: false,
    } : gmail,
  };
}

function refresh(model) {
  return buildAcademicRefreshV1({ morningShadowReadModel: model });
}

function source(output, sourceId) {
  return output.sources.find((item) => item.sourceId === sourceId);
}

function compatibility(output, sourceId) {
  return output.sourceHealthCompatibility.sources.find((item) => item.sourceId === sourceId);
}

test("returns deterministic read-current envelope with qualified admitted-view coverage", () => {
  const model = makeReadModel();
  const first = refresh(model);
  const second = refresh(model);

  assert.equal(first.version, ACADEMIC_REFRESH_VERSION);
  assert.equal(first.outcome, "success");
  assert.equal(first.generatedAtUnix, GENERATED_AT);
  assert.deepEqual(first.readSemantics, {
    mode: "read_current_admitted_state",
    providerAcquisitionPerformed: false,
    checkpointComparisonPerformed: false,
    temporalDeltaComputed: false,
    noChangesClaimAllowed: false,
    generatedAtUnixMeaning: "evaluation_materialization_time",
    sourceLastVerifiedAtUnixMeaning: "provider_verification_time_when_available",
  });
  assert.equal(first.coverage.dimension, "admitted_read_health_view");
  assert.equal(first.coverage.state, "complete");
  assert.equal(first.coverage.semanticAcademicCoverage, "not_proven");
  assert.equal(first.coverage.gmailSemanticCoverage, "not_proven");
  assert.equal(first.coverage.gmailForwardingTeamsCoverage, "not_proven");
  assert.equal(first.coverage.globalAbsenceClaimAllowed, false);
  assert.deepEqual(first.coverage.sourceOrder, ["moodle", "calendar", "gmail"]);
  assert.deepEqual(first.sources.map((item) => item.sourceId), ["moodle", "calendar", "gmail"]);
  assert.equal(Object.hasOwn(first, "delta"), false);
  assert.equal(first.currentAdmittedState.gmail.mode, "health_only");
  assert.deepEqual(first.currentAdmittedState.gmail.semanticItems, []);
  assert.equal(first.sourceHealthCompatibility.version, ACADEMIC_REFRESH_SOURCE_HEALTH_COMPATIBILITY_VERSION);
  assert.equal(first.sourceHealthCompatibility.olderConsumerDomainsWidened, false);
  assert.deepEqual(first, second);
});

test("Moodle remains available when Calendar and Gmail refresh are unavailable before provider invocation", () => {
  const model = makeReadModel({
    sourceOverrides: {
      calendar: { status: "refresh_unavailable", refreshAttempted: false },
      gmail: { status: "refresh_unavailable", refreshAttempted: false },
    },
  });
  model.morning.sourceHealth = structuredClone(model.sourceHealth.sources);

  const output = refresh(model);
  assert.equal(output.outcome, "success");
  assert.equal(output.coverage.state, "partial");
  assert.equal(source(output, "calendar").status, "refresh_unavailable");
  assert.equal(source(output, "calendar").refreshAttempted, false);
  assert.equal(source(output, "calendar").lastVerifiedAtUnix, 19_900);
  assert.equal(source(output, "gmail").status, "refresh_unavailable");
  assert.equal(source(output, "gmail").refreshAttempted, false);
  assert.equal(output.currentAdmittedState.moodle.nextActions.available, true);
  assert.match(JSON.stringify(output.currentAdmittedState.moodle.nextActions), /Assignment A/);

  for (const sourceId of ["calendar", "gmail"]) {
    const result = compatibility(output, sourceId);
    assert.deepEqual(result.academicRefreshV1, { state: "compatible", reasonCodes: [] });
    assert.deepEqual(result.morningBriefSourceHealthAdapterV1, {
      state: "incompatible",
      reasonCodes: ["refresh_unavailable_not_attempted"],
    });
    assert.deepEqual(result.morningBriefReasoningProjectionV1, {
      state: "incompatible",
      reasonCodes: [
        "upstream_diagnostics_incompatible",
        "source_status_not_admitted",
        "source_limitation_not_admitted",
      ],
    });
  }
});

test("attempted refresh_unavailable is diagnostics-compatible but remains outside RDS3 source domains", () => {
  const model = makeReadModel({
    sourceOverrides: {
      calendar: {
        status: "refresh_unavailable",
        refreshAttempted: true,
        refreshSucceeded: false,
      },
    },
  });
  model.morning.sourceHealth = structuredClone(model.sourceHealth.sources);
  const output = refresh(model);
  const result = compatibility(output, "calendar");

  assert.equal(output.outcome, "success");
  assert.equal(source(output, "calendar").refreshAttempted, true);
  assert.deepEqual(result.morningBriefSourceHealthAdapterV1, { state: "compatible", reasonCodes: [] });
  assert.deepEqual(result.morningBriefReasoningProjectionV1, {
    state: "incompatible",
    reasonCodes: ["source_status_not_admitted", "source_limitation_not_admitted"],
  });
});

test("RDS3 limitation-domain mismatch stays visible without widening RDS3", () => {
  const model = makeReadModel({
    sourceOverrides: {
      gmail: {
        status: "incomplete",
        freshnessState: "incomplete",
        limitations: ["gmail_scope_incomplete"],
      },
    },
  });
  model.morning.sourceHealth = structuredClone(model.sourceHealth.sources);
  const output = refresh(model);
  const result = compatibility(output, "gmail");

  assert.equal(output.outcome, "success");
  assert.deepEqual(result.morningBriefSourceHealthAdapterV1, { state: "compatible", reasonCodes: [] });
  assert.deepEqual(result.morningBriefReasoningProjectionV1, {
    state: "incompatible",
    reasonCodes: ["source_limitation_not_admitted"],
  });
});

test("producer-valid but unsupported Academic Refresh tuple fails as consumer incompatibility", () => {
  const model = makeReadModel({
    sourceOverrides: {
      calendar: {
        status: "refresh_failed",
        refreshAttempted: false,
        refreshSucceeded: false,
      },
    },
  });
  model.morning.sourceHealth = structuredClone(model.sourceHealth.sources);

  assert.deepEqual(refresh(model), {
    version: ACADEMIC_REFRESH_VERSION,
    outcome: "failed",
    failure: { code: "source_health_consumer_incompatible" },
  });
});

test("retained stale source is never promoted to fresh", () => {
  const model = makeReadModel({
    sourceOverrides: {
      calendar: {
        status: "stale_verified",
        freshnessState: "stale",
      },
    },
  });
  model.morning.sourceHealth = structuredClone(model.sourceHealth.sources);
  const output = refresh(model);

  assert.equal(output.outcome, "success");
  assert.equal(source(output, "calendar").status, "stale_verified");
  assert.equal(source(output, "calendar").freshnessState, "stale");
  assert.equal(output.coverage.state, "partial");
});

test("unknown freshness remains incomplete rather than becoming empty", () => {
  const model = makeReadModel({
    sourceOverrides: {
      calendar: { status: "incomplete", freshnessState: "unknown" },
    },
  });
  model.morning.sourceHealth = structuredClone(model.sourceHealth.sources);
  const output = refresh(model);

  assert.equal(output.outcome, "success");
  assert.equal(source(output, "calendar").status, "incomplete");
  assert.equal(source(output, "calendar").freshnessState, "unknown");
  assert.equal(output.currentAdmittedState.calendar.schedule.available, true);
});

test("one refresh failure does not contaminate other source status or admitted material", () => {
  const model = makeReadModel({
    sourceOverrides: {
      gmail: { status: "refresh_failed", refreshAttempted: true, refreshSucceeded: false },
    },
  });
  model.morning.sourceHealth = structuredClone(model.sourceHealth.sources);
  const output = refresh(model);

  assert.equal(output.outcome, "success");
  assert.equal(source(output, "gmail").status, "refresh_failed");
  assert.equal(source(output, "moodle").status, "fresh_verified");
  assert.match(JSON.stringify(output.currentAdmittedState.moodle.urgentItems), /Urgent Assignment/);
  assert.equal(output.currentAdmittedState.calendar.schedule.available, true);
});

test("Gmail remains health-only and cannot emit semantic mail facts or semantic completeness", () => {
  const model = makeReadModel();
  model.gmail.subject = "SECRET SUBJECT";
  model.gmail.body = "SECRET BODY";
  model.gmail.sender = "secret@example.test";

  const output = refresh(model);
  const serialized = JSON.stringify(output);
  assert.equal(output.outcome, "success");
  assert.equal(output.currentAdmittedState.gmail.semanticContentAvailable, false);
  assert.equal(output.currentAdmittedState.gmail.semanticRecognitionAuthorized, false);
  assert.deepEqual(output.currentAdmittedState.gmail.semanticItems, []);
  assert.equal(output.coverage.gmailSemanticCoverage, "not_proven");
  assert.equal(output.coverage.gmailForwardingTeamsCoverage, "not_proven");
  assert.equal(output.coverage.globalAbsenceClaimAllowed, false);
  assert.equal(serialized.includes("SECRET SUBJECT"), false);
  assert.equal(serialized.includes("SECRET BODY"), false);
  assert.equal(serialized.includes("secret@example.test"), false);
});

test("scoped-read safety context marks omitted families not included rather than absent", () => {
  const omittedSentinel = "OMITTED-LIMITATION-SENTINEL";
  const model = makeReadModel({
    morningOverrides: {
      limitations: [{
        source: "calendar",
        code: "calendar_role_unclassified",
        message: omittedSentinel,
      }],
    },
  });
  const output = refresh(model);
  const serialized = JSON.stringify(output);

  assert.equal(output.outcome, "success");
  assert.deepEqual(output.safetyContext, {
    viewClass: "scoped_read_current_admitted_state",
    rds3ReasoningProjectionEquivalent: false,
    selectedCandidateEnvelope: "content_only",
    contextPackSelectionPerformed: false,
    contextPackAuthorityWidened: false,
    contextPackWithheldPayloadReintroduced: false,
    omittedEvidence: [
      { family: "morning.conflicts", state: "not_included_not_absent" },
      { family: "morning.limitations", state: "not_included_not_absent" },
      { family: "morning.cross_source_academic", state: "not_included_not_absent" },
      { family: "morning.manual_commitments", state: "not_included_not_absent" },
    ],
  });
  assert.deepEqual(Object.keys(output.currentAdmittedState), ["moodle", "calendar", "gmail"]);
  assert.equal(serialized.includes(omittedSentinel), false);
});

test("warnings are source-major and code-sorted with fixed Gmail semantic warning", () => {
  const model = makeReadModel({
    sourceOverrides: {
      moodle: { status: "incomplete", limitations: ["freshness_unknown", "capability_unknown"] },
      calendar: { status: "incomplete", limitations: ["calendar_role_unclassified", "calendar_freshness_unknown"] },
      gmail: { status: "incomplete", limitations: ["gmail_scope_incomplete", "gmail_freshness_unknown"] },
    },
  });
  model.morning.sourceHealth = structuredClone(model.sourceHealth.sources);
  const output = refresh(model);

  assert.deepEqual(output.warnings, [
    { sourceId: "moodle", code: "capability_unknown" },
    { sourceId: "moodle", code: "freshness_unknown" },
    { sourceId: "calendar", code: "calendar_freshness_unknown" },
    { sourceId: "calendar", code: "calendar_role_unclassified" },
    { sourceId: "gmail", code: "gmail_freshness_unknown" },
    { sourceId: "gmail", code: "gmail_scope_incomplete" },
    { sourceId: "gmail", code: "gmail_semantic_content_not_authorized" },
  ]);
});

test("unknown source identity and arbitrary limitation codes fail closed", () => {
  const wrongSource = makeReadModel();
  wrongSource.sourceHealth.sources.moodle.sourceId = "other";
  wrongSource.morning.sourceHealth = structuredClone(wrongSource.sourceHealth.sources);
  assert.deepEqual(refresh(wrongSource), {
    version: ACADEMIC_REFRESH_VERSION,
    outcome: "failed",
    failure: { code: "unsupported_source_health_value" },
  });

  const arbitraryReason = makeReadModel();
  arbitraryReason.sourceHealth.sources.calendar.limitations = ["calendar_exam_moved_tomorrow"];
  arbitraryReason.morning.sourceHealth = structuredClone(arbitraryReason.sourceHealth.sources);
  assert.equal(refresh(arbitraryReason).failure.code, "source_health_consumer_incompatible");
});

test("snapshot source-health mirror contradiction fails closed", () => {
  const model = makeReadModel();
  model.morning.sourceHealth.calendar.lastVerifiedAtUnix = 19_800;
  model.morning.sourceHealth.calendar.ageSeconds = 200;
  const output = refresh(model);

  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "inconsistent_snapshot");
});

test("candidate adapter item overflow maps to bounded resource failure", () => {
  const model = makeReadModel({
    morningOverrides: {
      nextActions: Array.from({ length: 257 }, (_, index) => action(`a-${index}`, `Assignment ${index}`)),
    },
  });
  const output = refresh(model);

  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "resource_limit_exceeded");
  assert.equal(Object.hasOwn(output.failure, "message"), false);
});

test("all uninitialized/not-connected sources are insufficient without an empty or no-changes claim", () => {
  const model = makeReadModel({
    sourceOverrides: {
      moodle: {
        status: "uninitialized",
        lastVerifiedAtUnix: null,
        freshnessState: "uninitialized",
        coverageClaim: null,
      },
      calendar: {
        status: "not_connected",
        lastVerifiedAtUnix: null,
        freshnessState: "uninitialized",
        coverageClaim: null,
      },
      gmail: {
        status: "not_connected",
        lastVerifiedAtUnix: null,
        freshnessState: "uninitialized",
        coverageClaim: null,
      },
    },
  });
  model.morning.sourceHealth = structuredClone(model.sourceHealth.sources);
  const output = refresh(model);
  const serialized = JSON.stringify(output);

  assert.equal(output.outcome, "success");
  assert.equal(output.coverage.state, "insufficient");
  assert.equal(output.coverage.semanticAcademicCoverage, "not_proven");
  assert.equal(output.readSemantics.noChangesClaimAllowed, false);
  assert.equal(output.sources.some((item) => item.status === "fresh_verified"), false);
  assert.equal(serialized.includes("no_changes"), false);
  assert.equal(serialized.includes('"empty"'), false);
});

test("semantic Gmail authority expansion fails the core snapshot admission", () => {
  const model = makeReadModel();
  model.gmail.semanticContentAvailable = true;
  model.gmail.semanticRecognitionAuthorized = true;
  const output = refresh(model);

  assert.equal(output.outcome, "failed");
  assert.equal(output.failure.code, "inconsistent_snapshot");
});
