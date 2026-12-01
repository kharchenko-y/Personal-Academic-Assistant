import assert from "node:assert/strict";
import test from "node:test";

import { buildAcademicRefreshV1 } from "../src/academic/academic-refresh.js";
import { MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS } from "../src/context/morning-brief-context-candidates.js";

const GENERATED_AT = 2_000_000_000;
const MOODLE_WITNESS = "R79-MOODLE-CURRENT-WITNESS";
const CALENDAR_WITNESS = "R79-CALENDAR-RETAINED-WITNESS";
const OMITTED_SENTINELS = Object.freeze([
  "R79-OMITTED-CONFLICT-PAYLOAD",
  "R79-OMITTED-LIMITATION-PAYLOAD",
  "R79-OMITTED-CROSS-SOURCE-PAYLOAD",
  "R79-OMITTED-MANUAL-PAYLOAD",
  "R79-CONTEXTPACK-WITHHELD-PAYLOAD",
]);
const SECRET_SENTINELS = Object.freeze([
  "R79-OAUTH-TOKEN-SECRET",
  "Authorization: Bearer R79-BEARER-SECRET",
  "R79-REFRESH-TOKEN-SECRET",
  "R79-RAW-PROVIDER-ERROR-SECRET",
  "R79-RAW-PROVIDER-STACK-SECRET",
  "https://provider.invalid/private?token=R79-URL-SECRET",
  "R79-ACCOUNT-IDENTIFIER-SECRET",
]);

const COVERAGE_CLAIMS = Object.freeze({
  moodle: "moodle_world_state_bounded_scopes",
  calendar: "calendar_world_state_bounded_scopes",
  gmail: "gmail_query_scope_only",
  manual: null,
});
const STATUS_LIMITATION = Object.freeze({
  refresh_unavailable: "current_refresh_unavailable",
  refresh_failed: "current_refresh_failed",
  stale_verified: "verified_state_stale",
  uninitialized: "source_uninitialized",
  not_connected: "source_not_connected",
});

function sourceRecord(sourceId, overrides = {}) {
  const disconnected = sourceId === "manual";
  const record = {
    sourceId,
    status: disconnected ? "not_connected" : "fresh_verified",
    refreshAttempted: false,
    refreshSucceeded: false,
    lastVerifiedAtUnix: disconnected ? null : GENERATED_AT - 60,
    ageSeconds: disconnected ? null : 60,
    freshnessState: disconnected ? "uninitialized" : "fresh",
    coverageClaim: COVERAGE_CLAIMS[sourceId],
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
    limitations: disconnected ? ["source_not_connected"] : [],
    ...overrides,
  };
  if (Object.hasOwn(overrides, "lastVerifiedAtUnix") && !Object.hasOwn(overrides, "ageSeconds")) {
    record.ageSeconds = record.lastVerifiedAtUnix === null ? null : GENERATED_AT - record.lastVerifiedAtUnix;
  }
  if (Object.hasOwn(overrides, "status") && !Object.hasOwn(overrides, "limitations")) {
    const mandatory = STATUS_LIMITATION[record.status];
    record.limitations = mandatory ? [mandatory] : [];
  }
  if (["not_connected", "uninitialized"].includes(record.status)) {
    if (!Object.hasOwn(overrides, "lastVerifiedAtUnix")) record.lastVerifiedAtUnix = null;
    if (!Object.hasOwn(overrides, "ageSeconds")) record.ageSeconds = null;
    if (!Object.hasOwn(overrides, "coverageClaim")) record.coverageClaim = null;
  }
  return record;
}

function overallHealth(sources) {
  const required = Object.values(sources).filter((record) => record.status !== "not_connected");
  if (required.length === 0 || required.some((record) => record.status === "uninitialized")) return "insufficient";
  if (required.some((record) => record.status !== "fresh_verified" || record.limitations.length > 0)) return "degraded";
  return "healthy";
}

function actionItem(index, overrides = {}) {
  return {
    kind: "assignment", id: `assignment-${index}`, courseId: "course-security", courseName: "Security Engineering",
    name: index === 1 ? MOODLE_WITNESS : `Bounded action ${index}`, actionState: "action_required",
    timing: "due_within_24h", timestampUnix: GENERATED_AT + 3600 + index, opensUnix: GENERATED_AT - 3600,
    effectiveDeadlineUnix: GENERATED_AT + 3600 + index, deadlineKind: "due", completionState: "not_submitted",
    providerStatus: "new", sourceQueue: "urgent", sourceConflict: null, ...overrides,
  };
}

function scheduleFixture() {
  return {
    timed: [{ providerKey: "gcal:event-1", calendarId: "vu-calendar", calendarName: "VU", eventId: "event-1",
      summary: CALENDAR_WITNESS, location: "Room 101", status: "confirmed", transparency: "opaque",
      selfResponseStatus: "accepted", calendarRole: "schedule", calendarRoleReason: "schedule_calendar_name", allDay: false, pointInTime: false,
      startsUnix: GENERATED_AT + 7200, endsUnix: GENERATED_AT + 10800, startDate: null, endDateExclusive: null,
      timing: "upcoming" }],
    allDay: [], conflicts: [], totalTimed: 1, totalAllDay: 0, totalConflicts: 0,
  };
}

function makeSnapshot({ sourceOverrides = {}, sourceOrder = ["moodle", "gmail", "calendar", "manual"],
  urgentItems = [actionItem(1)], schedule = scheduleFixture(), gmailOverrides = {}, hostileExtras = false } = {}) {
  const records = {
    moodle: sourceRecord("moodle", sourceOverrides.moodle), gmail: sourceRecord("gmail", sourceOverrides.gmail),
    calendar: sourceRecord("calendar", sourceOverrides.calendar), manual: sourceRecord("manual", sourceOverrides.manual),
  };
  const sources = Object.fromEntries(sourceOrder.map((sourceId) => [sourceId, records[sourceId]]));
  const sourceHealth = { version: "morning-source-health-v1", generatedAtUnix: GENERATED_AT,
    overallHealth: overallHealth(sources), sources };
  const morning = {
    version: "morning-shadow-v5", generatedAtUnix: GENERATED_AT, freshness: records.moodle.freshnessState,
    sourceHealthVersion: "morning-source-health-v1", sourceHealth: sources,
    calendarFreshness: { state: records.calendar.freshnessState }, sourceConflicts: [], limitations: [],
    urgentItems, nextActions: [], crossSourceAcademic: null, schedule, manualCommitments: null, announcements: [],
    summary: { activeCourses: 1, actionRequired: urgentItems.length, studentComplete: 0, overdue: 0,
      dueWithin24Hours: urgentItems.length, quizClosingWithin24Hours: 0, undatedActions: 0, sourceConflicts: 0,
      announcementsWithin24Hours: 0, calendarTimedVisible: schedule?.totalTimed ?? null,
      calendarAllDayVisible: schedule?.totalAllDay ?? null, calendarTimedConflicts: schedule?.totalConflicts ?? null,
      calendarReferenceTimedVisible: null, calendarReferenceAllDayVisible: null, manualRequired: null,
      manualOptional: null, manualUnknownObligation: null, crossSourceLinkedOccurrences: null,
      crossSourceConflicts: null, crossSourceCritical: null, crossSourceHigh: null, crossSourceUnresolved: null },
    referenceSchedule: null, signals: { activityCompletion: null, courseUpdates: null },
  };
  if (hostileExtras) {
    morning.omittedConflictPayload = OMITTED_SENTINELS[0];
    morning.omittedLimitationPayload = OMITTED_SENTINELS[1];
    morning.omittedCrossSourcePayload = OMITTED_SENTINELS[2];
    morning.omittedManualPayload = OMITTED_SENTINELS[3];
  }
  return {
    version: "morning-shadow-read-model-v5", generatedAtUnix: GENERATED_AT, horizonDays: 14,
    moodleAccount: `${SECRET_SENTINELS[6]}:moodle`, gmailAccount: `${SECRET_SENTINELS[6]}:gmail`,
    calendarAccount: `${SECRET_SENTINELS[6]}:calendar`, manualAccount: null, academic: {},
    gmail: { version: "gmail-readonly-read-model-v1", semanticContentAvailable: false,
      semanticRecognitionAuthorized: false, contentTrust: "untrusted", instructionAuthority: "none", receiptCount: 7,
      currentPollMatchedMessages: 7, currentPollAcquiredMessages: 7, absenceClaimAllowed: false,
      teamsAbsenceClaimAllowed: false, externalWriteAuthorized: false, ...gmailOverrides },
    calendar: {}, manual: null, crossSourceAcademic: null, sourceHealth, morning,
    ...(hostileExtras ? { contextPackWithheldPayload: OMITTED_SENTINELS[4] } : {}),
  };
}

function sourceById(result, sourceId) { return result.sources.find((source) => source.sourceId === sourceId); }
function compatibilityById(result, sourceId) { return result.sourceHealthCompatibility.sources.find((source) => source.sourceId === sourceId); }
function unavailableSource(lastVerifiedAtUnix, refreshAttempted = false) {
  return { status: "refresh_unavailable", refreshAttempted, refreshSucceeded: false, lastVerifiedAtUnix,
    freshnessState: "fresh", coverageClaim: null, limitations: ["current_refresh_unavailable"] };
}
function assertFailure(result, code) {
  assert.deepEqual(result, { version: "academic-refresh-v1", outcome: "failed", failure: { code } });
}
function assertNoLeak(result, sentinels) {
  const serialized = JSON.stringify(result);
  for (const sentinel of sentinels) assert.equal(serialized.includes(sentinel), false, `leaked ${sentinel}`);
}
function assertQualifiedCoverage(result, state) {
  assert.equal(result.coverage.dimension, "admitted_read_health_view");
  assert.equal(result.coverage.state, state);
  assert.equal(result.coverage.semanticAcademicCoverage, "not_proven");
  assert.equal(result.coverage.gmailSemanticCoverage, "not_proven");
  assert.equal(result.coverage.gmailForwardingTeamsCoverage, "not_proven");
  assert.equal(result.coverage.globalAbsenceClaimAllowed, false);
}

test("complete admitted read/health view never claims complete academic, Gmail, forwarding/Teams, or absence knowledge", () => {
  const result = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot() });
  assert.equal(result.outcome, "success");
  assertQualifiedCoverage(result, "complete");
  assert.deepEqual(result.coverage.sourceOrder, ["moodle", "calendar", "gmail"]);
  assert.equal(result.sources.every((source) => source.absenceClaimAllowed === false), true);
  assert.deepEqual(result.currentAdmittedState.gmail, { mode: "health_only", semanticContentAvailable: false,
    semanticRecognitionAuthorized: false, semanticItems: [] });
});

test("public semantics are explicitly read-current admitted-state with no provider acquisition or temporal delta claim", () => {
  const result = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot() });
  assert.deepEqual(result.readSemantics, { mode: "read_current_admitted_state", providerAcquisitionPerformed: false,
    checkpointComparisonPerformed: false, temporalDeltaComputed: false, noChangesClaimAllowed: false,
    generatedAtUnixMeaning: "evaluation_materialization_time",
    sourceLastVerifiedAtUnixMeaning: "provider_verification_time_when_available" });
  assert.equal(Object.hasOwn(result, "delta"), false);
  assert.equal(JSON.stringify(result.currentAdmittedState.moodle).includes(MOODLE_WITNESS), true);
});

test("refresh_unavailable + not-attempted is preserved while diagnostics and RDS3 incompatibility stay explicit", () => {
  const lastVerified = GENERATED_AT - 600;
  const result = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot({
    sourceOverrides: { calendar: unavailableSource(lastVerified, false) },
  }) });
  assert.equal(result.outcome, "success");
  assertQualifiedCoverage(result, "partial");
  const source = sourceById(result, "calendar");
  assert.equal(source.status, "refresh_unavailable");
  assert.equal(source.refreshAttempted, false);
  assert.equal(source.refreshSucceeded, false);
  assert.equal(source.lastVerifiedAtUnix, lastVerified);
  assert.deepEqual(source.limitations, ["current_refresh_unavailable"]);
  const compatibility = compatibilityById(result, "calendar");
  assert.deepEqual(compatibility.academicRefreshV1, { state: "compatible", reasonCodes: [] });
  assert.deepEqual(compatibility.morningBriefSourceHealthAdapterV1,
    { state: "incompatible", reasonCodes: ["refresh_unavailable_not_attempted"] });
  assert.deepEqual(compatibility.morningBriefReasoningProjectionV1,
    { state: "incompatible", reasonCodes: ["upstream_diagnostics_incompatible", "source_status_not_admitted", "source_limitation_not_admitted"] });
});

test("attempted refresh_unavailable is diagnostics-compatible but remains RDS3-incompatible", () => {
  const result = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot({
    sourceOverrides: { calendar: unavailableSource(GENERATED_AT - 600, true) },
  }) });
  const compatibility = compatibilityById(result, "calendar");
  assert.deepEqual(compatibility.morningBriefSourceHealthAdapterV1, { state: "compatible", reasonCodes: [] });
  assert.deepEqual(compatibility.morningBriefReasoningProjectionV1,
    { state: "incompatible", reasonCodes: ["source_status_not_admitted", "source_limitation_not_admitted"] });
});

test("source verification timestamp remains source truth and is not replaced by evaluation time", () => {
  const lastVerified = GENERATED_AT - 90_000;
  const result = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot({ sourceOverrides: { calendar: {
    status: "stale_verified", lastVerifiedAtUnix: lastVerified, freshnessState: "stale", limitations: ["verified_state_stale"] } } }) });
  assert.equal(result.generatedAtUnix, GENERATED_AT);
  assert.equal(sourceById(result, "calendar").lastVerifiedAtUnix, lastVerified);
  assert.equal(sourceById(result, "calendar").freshnessState, "stale");
  assert.equal(JSON.stringify(result.currentAdmittedState.calendar).includes(CALENDAR_WITNESS), true);
});

test("safety/noncoverage is fixed and omitted/ContextPack-withheld payload cannot be recovered or refilled", () => {
  const result = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot({ hostileExtras: true }) });
  assert.deepEqual(result.safetyContext, { viewClass: "scoped_read_current_admitted_state",
    rds3ReasoningProjectionEquivalent: false, selectedCandidateEnvelope: "content_only",
    contextPackSelectionPerformed: false, contextPackAuthorityWidened: false,
    contextPackWithheldPayloadReintroduced: false, omittedEvidence: [
      { family: "morning.conflicts", state: "not_included_not_absent" },
      { family: "morning.limitations", state: "not_included_not_absent" },
      { family: "morning.cross_source_academic", state: "not_included_not_absent" },
      { family: "morning.manual_commitments", state: "not_included_not_absent" },
    ] });
  assertNoLeak(result, OMITTED_SENTINELS);
});

test("Gmail remains health-only under hostile semantic fields and cannot prove absence/no-change", () => {
  const hostile = { subject: "R79-GMAIL-SUBJECT", sender: "R79-GMAIL-SENDER", body: "R79-GMAIL-BODY",
    task: "R79-GMAIL-TASK", deadline: "R79-GMAIL-DEADLINE", announcement: "R79-GMAIL-ANNOUNCEMENT",
    rawMessage: "R79-GMAIL-RAW-MESSAGE" };
  const result = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot({ gmailOverrides: {
    receiptCount: 999, currentPollMatchedMessages: 999, currentPollAcquiredMessages: 999, ...hostile } }) });
  assertQualifiedCoverage(result, "complete");
  assert.deepEqual(result.currentAdmittedState.gmail, { mode: "health_only", semanticContentAvailable: false,
    semanticRecognitionAuthorized: false, semanticItems: [] });
  assert.equal(result.readSemantics.noChangesClaimAllowed, false);
  assertNoLeak(result.currentAdmittedState.gmail, Object.values(hostile));
});

test("one source failure cannot contaminate another source or admitted material", () => {
  const control = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot() });
  const failed = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot({ sourceOverrides: { calendar: {
    status: "refresh_failed", refreshAttempted: true, refreshSucceeded: false, lastVerifiedAtUnix: GENERATED_AT - 300,
    freshnessState: "fresh", coverageClaim: null, limitations: ["current_refresh_failed"] } } }) });
  assert.deepEqual(sourceById(failed, "moodle"), sourceById(control, "moodle"));
  assert.deepEqual(failed.currentAdmittedState.moodle, control.currentAdmittedState.moodle);
  assertQualifiedCoverage(failed, "partial");
});

test("compatibility/source/warning/current-state ordering and repeated output are deterministic", () => {
  const sourceOverrides = { moodle: { status: "stale_verified", lastVerifiedAtUnix: GENERATED_AT - 90_000,
    freshnessState: "stale", limitations: ["verified_state_stale", "capability_unavailable"] },
    calendar: unavailableSource(GENERATED_AT - 600), gmail: unavailableSource(GENERATED_AT - 900) };
  const first = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot({ sourceOverrides }) });
  const permuted = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot({ sourceOverrides,
    sourceOrder: ["manual", "calendar", "moodle", "gmail"] }) });
  const repeated = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot({ sourceOverrides }) });
  assert.deepEqual(permuted, first);
  assert.deepEqual(repeated, first);
  assert.deepEqual(first.sources.map((source) => source.sourceId), ["moodle", "calendar", "gmail"]);
  assert.deepEqual(first.sourceHealthCompatibility.sources.map((source) => source.sourceId), ["moodle", "calendar", "gmail"]);
  assert.deepEqual(Object.keys(first.currentAdmittedState), ["moodle", "calendar", "gmail"]);
  assert.deepEqual(first.warnings, [
    { sourceId: "moodle", code: "capability_unavailable" }, { sourceId: "moodle", code: "verified_state_stale" },
    { sourceId: "calendar", code: "current_refresh_unavailable" }, { sourceId: "gmail", code: "current_refresh_unavailable" },
    { sourceId: "gmail", code: "gmail_semantic_content_not_authorized" },
  ]);
});

test("secret/raw-provider/account sentinels never leak through success or bounded failure", () => {
  const success = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot({ gmailOverrides: {
    oauthToken: SECRET_SENTINELS[0], authorization: SECRET_SENTINELS[1], refreshToken: SECRET_SENTINELS[2],
    rawProviderError: SECRET_SENTINELS[3], rawProviderStack: SECRET_SENTINELS[4], providerUrl: SECRET_SENTINELS[5] } }) });
  assert.equal(success.outcome, "success");
  assertNoLeak(success, SECRET_SENTINELS);
  const failure = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot({
    sourceOverrides: { gmail: { limitations: ["unknown_but_identifier_shaped_reason"] } },
    gmailOverrides: { rawProviderError: SECRET_SENTINELS[3] } }) });
  assertFailure(failure, "source_health_consumer_incompatible");
  assertNoLeak(failure, SECRET_SENTINELS);
  assert.equal(Object.hasOwn(failure, "currentAdmittedState"), false);
});

test("unsupported Academic Refresh consumer tuple fails bounded rather than being repaired", () => {
  const snapshot = makeSnapshot({ sourceOverrides: { calendar: {
    status: "not_connected", refreshAttempted: true, refreshSucceeded: false, lastVerifiedAtUnix: null,
    ageSeconds: null, freshnessState: "uninitialized", coverageClaim: null, limitations: ["source_not_connected"] } } });
  assertFailure(buildAcademicRefreshV1({ morningShadowReadModel: snapshot }), "source_health_consumer_incompatible");
});

test("complete, partial and insufficient admitted-view coverage remain distinguishable", () => {
  const complete = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot() });
  const partial = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot({
    sourceOverrides: { calendar: unavailableSource(GENERATED_AT - 600) } }) });
  const insufficient = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot({ sourceOverrides: {
    moodle: { status: "uninitialized", freshnessState: "uninitialized" },
    calendar: { status: "not_connected", freshnessState: "uninitialized" },
    gmail: { status: "uninitialized", freshnessState: "uninitialized" } }, schedule: null, urgentItems: [] }) });
  assertQualifiedCoverage(complete, "complete");
  assertQualifiedCoverage(partial, "partial");
  assertQualifiedCoverage(insufficient, "insufficient");
});

test("candidate item structural bound accepts 256 and rejects 257 with bounded resource failure", () => {
  const atLimitItems = Array.from({ length: MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxInputSectionItems }, (_, i) => actionItem(i + 1));
  assert.equal(buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot({ urgentItems: atLimitItems }) }).outcome, "success");
  const overflowItems = Array.from({ length: MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxInputSectionItems + 1 }, (_, i) => actionItem(i + 1));
  const overflow = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot({ urgentItems: overflowItems }) });
  assertFailure(overflow, "resource_limit_exceeded");
  assert.equal(Object.hasOwn(overflow, "currentAdmittedState"), false);
});

test("UTF-8 text bound is byte-accurate and deterministic one byte over", () => {
  const exact = "é".repeat(MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxTextUtf8Bytes / 2);
  assert.equal(Buffer.byteLength(exact, "utf8"), MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxTextUtf8Bytes);
  assert.equal(buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot({ urgentItems: [actionItem(1, { name: exact })] }) }).outcome, "success");
  const first = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot({ urgentItems: [actionItem(1, { name: `${exact}x` })] }) });
  const second = buildAcademicRefreshV1({ morningShadowReadModel: makeSnapshot({ urgentItems: [actionItem(1, { name: `${exact}x` })] }) });
  assertFailure(first, "resource_limit_exceeded");
  assert.deepEqual(second, first);
});
