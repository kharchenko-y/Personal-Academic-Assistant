import assert from "node:assert/strict";
import test from "node:test";
import { buildCalendarAcademicCorrelation } from "../src/academic/calendar-academic-correlation.js";
import { BoundedReadSessionError } from "../src/academic/morning-shadow-materialization-read-session.js";
import {
  MORNING_SHADOW_MATERIALIZATION_FAILURE_VERSION,
  MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN,
  MorningShadowMaterializationError,
  assertCrossSourceCandidateFactKeyBounds,
  assertCrossSourceCandidateFactKeyTotals,
  assertTimedCalendarConflictBounds,
  buildBoundedLocalMorningShadowReadModel,
} from "../src/academic/morning-shadow-materialization.js";

const NOW = 1_800_000_000;
const MIRROR_COURSE = "Semantic Mirror Course";
const MIRROR_TITLE = "Semantic Mirror Assignment";
const MIRROR_START = NOW + 3_600;
const MIRROR_DEADLINE = NOW + 7_200;

test("bounded orchestrator preserves canonical v5 result on admitted empty Moodle scope", () => {
  let call = null;
  const boundedStore = fakeBoundedStore();
  const store = {
    createBoundedMorningReadSession(args) { call = args; return boundedStore; },
  };
  const result = buildBoundedLocalMorningShadowReadModel({ store, moodleAccount: "moodle-test", nowUnix: NOW });
  assert.equal(result.version, "morning-shadow-read-model-v5");
  assert.ok(call);
  const assignments = call.plan.currentEntities.find((item) => item.scope === "active_assignments");
  assert.deepEqual(assignments, {
    sourceType: "vu_moodle", sourceAccount: "moodle-test", scope: "active_assignments",
    entityType: "academic_assignment", maxRows: 512,
  });
  assert.equal(call.limits.maxPayloadJsonUtf8BytesPerEntity, 16_384);
  assert.equal(call.limits.maxSourceCapabilitySnapshotPayloadJsonUtf8Bytes, 32_768);
  assert.equal(call.limits.maxEvidenceJsonUtf8BytesPerEntity, 8_192);
  assert.equal(call.limits.maxCurrentEntityReadUtf8Bytes, 16_777_216);
  assert.equal(call.limits.maxNonEntityWorldStateReadUtf8Bytes, 1_048_576);
  assert.deepEqual(call.limits.json, {
    maxDepth: 64,
    maxVisitedNodes: 4_096,
    maxObjectKeys: 256,
    maxArrayLength: 2_048,
    maxKeyUtf8Bytes: 1_024,
    maxStringUtf8Bytes: 16_384,
  });
});

test("bounded capability payload failure maps to the closed Morning payload failure", () => {
  const store = {
    createBoundedMorningReadSession() {
      throw new BoundedReadSessionError(
        "synthetic bounded payload failure",
        "bounded_read_payload_json_limit_exceeded",
        {
          stage: "preflight",
          sourceType: "vu_moodle",
          scope: "source_capabilities",
          entityType: "source_capability_snapshot",
          resource: "payload_json_utf8_bytes",
          limit: 32_768,
          observedLowerBound: 32_769,
        },
      );
    },
  };
  const error = capture(() => buildBoundedLocalMorningShadowReadModel({
    store,
    moodleAccount: "moodle-test",
    nowUnix: NOW,
  }));
  assertMaterializationFailure(error, "morning_payload_json_limit_exceeded", 32_768, 32_769);
  assert.equal(error.failure.source, "moodle");
  assert.equal(error.failure.scope, "source_capabilities");
  assert.equal(error.failure.entityType, "source_capability_snapshot");
});

test("Calendar schedule partition accepts exactly 256 overlaps and fails on 257 before conflict materialization", () => {
  assert.equal(assertTimedCalendarConflictBounds({ occurrences: starOverlaps(256, "schedule"), nowUnix: NOW }), true);
  const error = capture(() => assertTimedCalendarConflictBounds({ occurrences: starOverlaps(257, "schedule"), nowUnix: NOW }));
  assertMaterializationFailure(error, "morning_calendar_conflict_limit_exceeded", 256, 257);
  assert.equal(error.failure.scope, "calendar_schedule");
});

test("Calendar reference partition has the same exact 256/257 guard", () => {
  assert.equal(assertTimedCalendarConflictBounds({ occurrences: starOverlaps(256, "reference"), nowUnix: NOW }), true);
  const error = capture(() => assertTimedCalendarConflictBounds({ occurrences: starOverlaps(257, "reference"), nowUnix: NOW }));
  assertMaterializationFailure(error, "morning_calendar_conflict_limit_exceeded", 256, 257);
  assert.equal(error.failure.scope, "calendar_reference_schedule");
});

test("cross-source Calendar unresolved refs accept 2048 and fail whole operation at 2049", () => {
  assert.equal(assertCrossSourceCandidateFactKeyTotals({ calendarUnresolved: 2_048, derivedChange: 0 }), true);
  const error = capture(() => assertCrossSourceCandidateFactKeyTotals({ calendarUnresolved: 2_049, derivedChange: 0 }));
  assertMaterializationFailure(error, "morning_cross_source_ref_limit_exceeded", 2_048, 2_049);
});

test("cross-source derived-change refs accept 2048 and fail whole operation at 2049", () => {
  assert.equal(assertCrossSourceCandidateFactKeyTotals({ calendarUnresolved: 0, derivedChange: 2_048 }), true);
  const error = capture(() => assertCrossSourceCandidateFactKeyTotals({ calendarUnresolved: 0, derivedChange: 2_049 }));
  assertMaterializationFailure(error, "morning_cross_source_ref_limit_exceeded", 2_048, 2_049);
});

test("guard mirrors canonical Moodle assignment item.id for explicit links at the unresolved 2048 boundary", () => {
  const academicBrief = mirrorAcademicBrief(512);
  const manual = mirrorManual(512);
  const occurrences = [
    mirrorOccurrence("ambiguous-1"),
    mirrorOccurrence("ambiguous-2"),
    mirrorOccurrence("canonical-explicit", { summary: "Lecturer wording" }),
  ];
  const explicitLinks = { "canonical-explicit": "moodle:assignment:1" };
  const canonical = canonicalCorrelation({ academicBrief, manual, occurrences, explicitLinks });

  assert.equal(canonical.summary.explicitConfirmedLinks, 1);
  assert.equal(candidateFactKeyTotal(canonical, "calendar"), 2_048);
  assert.equal(assertCrossSourceCandidateFactKeyBounds({
    academicBrief, calendarOccurrences: occurrences, manual, explicitLinks,
  }), true);
});

test("guard uses explicit manual deadlineUnix before startsUnix and catches canonical derived refs at 2049", () => {
  const academicBrief = mirrorAcademicBrief(512);
  const manual = mirrorManual(170, [mirrorManualFact("deadline-target", {
    kind: "assignment",
    startsUnix: MIRROR_START,
    endsUnix: MIRROR_START,
    pointInTime: false,
    deadlineUnix: MIRROR_DEADLINE,
  })]);
  const occurrences = [1, 2, 3].map((index) => mirrorOccurrence(`manual-deadline-${index}`, {
    startsUnix: MIRROR_START,
    endsUnix: MIRROR_START,
  }));
  const explicitLinks = Object.fromEntries(occurrences.map((item) => [item.providerKey, "manual:deadline-target"]));
  const canonical = canonicalCorrelation({ academicBrief, manual, occurrences, explicitLinks });

  assert.equal(canonical.knownFacts.find((item) => item.factKey === "manual:deadline-target")?.deadlineUnix, MIRROR_DEADLINE);
  assert.equal(canonical.summary.derivedChangeCandidates, 3);
  assert.equal(candidateFactKeyTotal(canonical, "derived_change_candidate"), 2_049);
  const error = capture(() => assertCrossSourceCandidateFactKeyBounds({
    academicBrief, calendarOccurrences: occurrences, manual, explicitLinks,
  }));
  assertMaterializationFailure(error, "morning_cross_source_ref_limit_exceeded", 2_048, 2_049);
});

test("manual point-in-time fallback remains aligned with canonical manualDeadline semantics", () => {
  const academicBrief = { nextItems: [] };
  const manual = mirrorManual(0, [mirrorManualFact("point-target", {
    kind: "assignment",
    startsUnix: MIRROR_START,
    endsUnix: MIRROR_START,
    pointInTime: true,
  })]);
  const occurrence = mirrorOccurrence("manual-point", {
    startsUnix: MIRROR_START + 60,
    endsUnix: MIRROR_START + 60,
  });
  const explicitLinks = { "manual-point": "manual:point-target" };
  const canonical = canonicalCorrelation({ academicBrief, manual, occurrences: [occurrence], explicitLinks });

  assert.equal(canonical.knownFacts[0].deadlineUnix, MIRROR_START);
  assert.equal(canonical.changeCandidates[0].changeType, "deadline_change");
  assert.equal(assertCrossSourceCandidateFactKeyBounds({
    academicBrief, calendarOccurrences: [occurrence], manual, explicitLinks,
  }), true);
});

test("ambiguous exact-target derived-change candidateFactKeys are not under-counted after canonical item.id resolution", () => {
  const academicBrief = mirrorAcademicBrief(512);
  const manual = mirrorManual(171);
  const occurrences = [1, 2, 3].map((index) => mirrorOccurrence(`moodle-derived-${index}`, {
    summary: "Lecturer wording",
    startsUnix: MIRROR_DEADLINE + 60,
    endsUnix: MIRROR_DEADLINE + 60,
  }));
  const explicitLinks = Object.fromEntries(occurrences.map((item) => [item.providerKey, "moodle:assignment:1"]));
  const canonical = canonicalCorrelation({ academicBrief, manual, occurrences, explicitLinks });

  assert.equal(canonical.summary.explicitConfirmedLinks, 3);
  assert.equal(canonical.summary.derivedChangeCandidates, 3);
  assert.equal(candidateFactKeyTotal(canonical, "derived_change_candidate"), 2_049);
  const error = capture(() => assertCrossSourceCandidateFactKeyBounds({
    academicBrief, calendarOccurrences: occurrences, manual, explicitLinks,
  }));
  assertMaterializationFailure(error, "morning_cross_source_ref_limit_exceeded", 2_048, 2_049);
});

test("bounded failure envelope is closed, <=1024 bytes, flat, and never echoes rejected account content", () => {
  const secret = "DO_NOT_ECHO_SECRET_";
  const oversizedAccount = secret.repeat(40);
  let sessionCalled = false;
  const error = capture(() => buildBoundedLocalMorningShadowReadModel({
    store: { createBoundedMorningReadSession() { sessionCalled = true; throw new Error("must not execute"); } },
    moodleAccount: oversizedAccount,
    nowUnix: NOW,
  }));
  assert.equal(sessionCalled, false);
  assertMaterializationFailure(error, "morning_input_out_of_bounds", 256, 257);
  const encoded = JSON.stringify(error.failure);
  assert.equal(encoded.includes(secret), false);
  assert.ok(Buffer.byteLength(encoded, "utf8") <= 1_024);
  assert.equal(Object.keys(error.failure).length, 9);
  assert.equal(Object.values(error.failure).some(Array.isArray), false);
  assert.equal(Object.values(error.failure).some((value) => value && typeof value === "object"), false);
  for (const value of Object.values(error.failure)) {
    if (typeof value === "string") assert.ok(Buffer.byteLength(value, "utf8") <= 96);
  }
});

function canonicalCorrelation({ academicBrief, manual, occurrences, explicitLinks }) {
  return buildCalendarAcademicCorrelation({
    academicBrief,
    manual,
    calendar: { occurrences, freshness: { state: "fresh" } },
    nowUnix: NOW,
    explicitLinks,
  });
}

function mirrorAcademicBrief(count) {
  return {
    nextItems: Array.from({ length: count }, (_, index) => ({
      kind: "assignment",
      id: index + 1,
      assignmentId: `legacy-${index + 1}`,
      courseName: MIRROR_COURSE,
      name: MIRROR_TITLE,
      effectiveDeadlineUnix: MIRROR_DEADLINE,
    })),
  };
}

function mirrorManual(count, prefix = []) {
  return {
    status: "verified",
    active: [
      ...prefix,
      ...Array.from({ length: count }, (_, index) => mirrorManualFact(`manual-${index + 1}`)),
    ],
  };
}

function mirrorManualFact(id, overrides = {}) {
  return {
    id,
    title: MIRROR_TITLE,
    courseName: MIRROR_COURSE,
    kind: "event",
    status: "active",
    startsUnix: null,
    endsUnix: null,
    pointInTime: false,
    location: null,
    ...overrides,
  };
}

function mirrorOccurrence(providerKey, overrides = {}) {
  return {
    providerKey,
    summary: MIRROR_TITLE,
    status: "confirmed",
    startsUnix: MIRROR_DEADLINE,
    endsUnix: MIRROR_DEADLINE,
    pointInTime: true,
    calendarRole: "reference",
    sourceUpdatedUnix: NOW - 60,
    location: null,
    ...overrides,
  };
}

function candidateFactKeyTotal(model, sourceType) {
  return model.unresolved
    .filter((item) => item.sourceType === sourceType)
    .reduce((total, item) => total + item.candidateFactKeys.length, 0);
}

function fakeBoundedStore() {
  return {
    databaseReadOnly: true,
    getProjectionScope() { return { status: "uninitialized", lastCompleteRunId: null, updatedAt: null }; },
    getCheckpoint() { return null; },
    getCurrentEntities() { return []; },
    getLatestRunForScope() { return null; },
  };
}

function starOverlaps(conflicts, role) {
  const base = NOW + 60;
  const shorts = Array.from({ length: conflicts }, (_, index) => ({
    providerKey: `${role}-short-${index}`, calendarRole: role, status: "confirmed", allDay: false,
    startsUnix: base + 2 + index * 2, endsUnix: base + 3 + index * 2,
    calendarBlocksTime: true, selfResponseStatus: "accepted", transparency: "opaque",
  }));
  return [{
    providerKey: `${role}-long`, calendarRole: role, status: "confirmed", allDay: false,
    startsUnix: base, endsUnix: base + conflicts * 2 + 4,
    calendarBlocksTime: true, selfResponseStatus: "accepted", transparency: "opaque",
  }, ...shorts];
}

function capture(fn) {
  try { fn(); assert.fail("expected bounded Morning materialization failure"); }
  catch (error) { if (error?.code === "ERR_ASSERTION") throw error; return error; }
}
function assertMaterializationFailure(error, code, limit, observedLowerBound) {
  assert.ok(error instanceof MorningShadowMaterializationError);
  assert.equal(error.failure.version, MORNING_SHADOW_MATERIALIZATION_FAILURE_VERSION);
  assert.equal(error.failure.code, code);
  assert.equal(error.failure.limit, limit);
  assert.equal(error.failure.observedLowerBound, observedLowerBound);
  assert.ok(Buffer.byteLength(JSON.stringify(error.failure), "utf8") <= MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxFailureCanonicalUtf8Bytes);
}
