import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { canonicalJson } from "../src/canonical.js";
import { buildMorningBriefContextCandidates } from "../src/context/morning-brief-context-candidates.js";
import { buildContextPack } from "../src/context/context-pack.js";
import {
  MORNING_BRIEF_REASONING_PROJECTION_LIMITS,
  MORNING_BRIEF_REASONING_PROJECTION_VERSION,
  MorningBriefReasoningProjectionError,
  buildMorningBriefReasoningProjection,
} from "../src/academic/morning-brief-reasoning-projection.js";

const NOW = 2_000_000_000;
const GENEROUS_BUDGET = Object.freeze({ maxItems: 11, maxContextBytes: 1_000_000 });
const ZERO_BUDGET = Object.freeze({ maxItems: 0, maxContextBytes: 0 });
const TINY_BUDGET = Object.freeze({ maxItems: 1, maxContextBytes: 1 });

const EVIDENCE_SAFETY_CODES = Object.freeze([
  "capability_unavailable",
  "capability_unknown",
  "runtime_capability_denied",
  "projection_stale",
  "projection_uninitialized",
  "freshness_expired",
  "freshness_unknown",
  "calendar_projection_uninitialized",
  "calendar_projection_stale",
  "calendar_freshness_expired",
  "calendar_freshness_unknown",
  "calendar_role_unclassified",
  "calendar_occurrence_registry_mismatch",
  "manual_commitments_uninitialized",
  "manual_commitments_stale",
  "calendar_correlation_uses_retained_state",
  "manual_correlation_source_not_verified",
]);
const CROSS_SOURCE_SAFETY_CODES = Object.freeze([
  "calendar_correlation_uses_retained_state",
  "manual_correlation_source_not_verified",
]);

const SOURCE_DOMAINS = Object.freeze({
  moodle: Object.freeze({
    statuses: Object.freeze(["fresh_verified", "stale_verified", "incomplete", "uninitialized"]),
    limitations: Object.freeze([
      "capability_unavailable",
      "capability_unknown",
      "runtime_capability_denied",
      "projection_stale",
      "projection_uninitialized",
      "freshness_expired",
      "freshness_unknown",
      "verified_state_stale",
      "source_uninitialized",
    ]),
  }),
  gmail: Object.freeze({
    statuses: Object.freeze(["fresh_verified", "stale_verified", "incomplete", "uninitialized", "not_connected"]),
    limitations: Object.freeze([
      "gmail_durable_state_invalid",
      "gmail_projection_uninitialized",
      "gmail_projection_stale",
      "gmail_health_entity_count_invalid",
      "gmail_freshness_expired",
      "gmail_freshness_unknown",
      "verified_state_stale",
      "source_uninitialized",
      "source_not_connected",
    ]),
  }),
  calendar: Object.freeze({
    statuses: Object.freeze(["fresh_verified", "stale_verified", "incomplete", "uninitialized", "not_connected"]),
    limitations: Object.freeze([
      "calendar_projection_uninitialized",
      "calendar_projection_stale",
      "calendar_freshness_expired",
      "calendar_freshness_unknown",
      "calendar_role_unclassified",
      "calendar_occurrence_registry_mismatch",
      "verified_state_stale",
      "source_uninitialized",
      "source_not_connected",
    ]),
  }),
  manual: Object.freeze({
    statuses: Object.freeze(["fresh_verified", "stale_verified", "incomplete", "uninitialized", "not_connected"]),
    limitations: Object.freeze([
      "manual_commitments_uninitialized",
      "manual_commitments_stale",
      "verified_state_stale",
      "source_uninitialized",
      "source_not_connected",
    ]),
  }),
});

function sourceRecord(sourceId, overrides = {}) {
  return {
    sourceId,
    status: "fresh_verified",
    refreshAttempted: false,
    refreshSucceeded: false,
    lastVerifiedAtUnix: NOW - 10,
    ageSeconds: 10,
    freshnessState: "fresh",
    coverageClaim: null,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
    limitations: [],
    ...overrides,
  };
}

function statusRecord(sourceId, status) {
  if (status === "fresh_verified") return sourceRecord(sourceId);
  if (status === "stale_verified") {
    return sourceRecord(sourceId, {
      status,
      lastVerifiedAtUnix: NOW - 100,
      ageSeconds: 100,
      freshnessState: "stale",
    });
  }
  if (status === "incomplete") {
    return sourceRecord(sourceId, {
      status,
      lastVerifiedAtUnix: null,
      ageSeconds: null,
      freshnessState: "incomplete",
    });
  }
  return sourceRecord(sourceId, {
    status,
    lastVerifiedAtUnix: null,
    ageSeconds: null,
    freshnessState: "uninitialized",
  });
}

function baseSourceHealth() {
  return {
    version: "morning-source-health-v1",
    generatedAtUnix: NOW,
    overallHealth: "degraded",
    sources: {
      moodle: sourceRecord("moodle", { limitations: ["runtime_capability_denied"] }),
      gmail: sourceRecord("gmail"),
      calendar: sourceRecord("calendar"),
      manual: sourceRecord("manual"),
    },
  };
}

function baseReadModel(morningOverrides = {}) {
  const sourceHealth = baseSourceHealth();
  return {
    version: "morning-shadow-read-model-v5",
    generatedAtUnix: NOW,
    sourceHealth,
    morning: {
      version: "morning-shadow-v5",
      generatedAtUnix: NOW,
      sourceHealthVersion: "morning-source-health-v1",
      sourceHealth: structuredClone(sourceHealth.sources),
      freshness: "fresh",
      calendarFreshness: { state: "stale" },
      sourceConflicts: [{
        assignmentId: 30,
        courseId: 3,
        courseName: "Synthetic Course",
        name: "Synthetic deadline conflict",
        conflict: {
          kind: "title_structured_deadline_conflict",
          confidence: "high",
          providerFactPreserved: true,
          titleHint: { day: 10, month: 9, text: "until 10 September" },
          structured: { field: "due", unix: 2_000_100_000, iso: "2033-05-19T07:20:00.000Z" },
        },
      }],
      limitations: [{ source: "grades", code: "runtime_capability_denied", message: "Synthetic limitation message." }],
      urgentItems: [{
        kind: "assignment", id: 1, courseId: 7, courseName: "Synthetic", name: "Urgent",
        timing: "due_within_24h", timestampUnix: 2_000_001_000,
      }],
      nextActions: [{
        kind: "assignment", id: 2, courseId: 7, courseName: "Synthetic", name: "Next",
        timing: "upcoming", timestampUnix: 2_000_100_000,
      }],
      crossSourceAcademic: {
        version: "calendar-academic-correlation-v1",
        matchPolicy: "exact",
        summary: {
          knownFacts: 2,
          calendarOccurrences: 1,
          linkedOccurrences: 1,
          unlinkedOccurrences: 0,
          derivedChangeCandidates: 1,
          agreements: 0,
          conflicts: 1,
          critical: 1,
          high: 0,
          unresolved: 0,
          explicitConfirmedLinks: 0,
          exactNormalizedUniqueTitleLinks: 1,
        },
        conflicts: [{
          factSourceType: "moodle",
          candidateSourceType: "calendar",
          kind: "field_disagreement",
          courseName: "Synthetic",
          title: "Exam",
          changeType: "changed",
          field: "startsUnix",
          knownValue: 2_000_100_000,
          candidateValue: 2_000_200_000,
          direction: "different",
          severity: "critical",
          reviewRequired: true,
          autoResolveAuthorized: false,
          externalWriteAuthorized: false,
        }],
        totalConflicts: 1,
        unresolvedReasons: {},
        limitationCodes: [],
        absenceClaimAllowed: false,
        autoResolveAuthorized: false,
        externalWriteAuthorized: false,
      },
      schedule: {
        timed: [{
          providerKey: "cal:a", calendarId: "primary", eventId: "a", summary: "Class",
          startsUnix: 2_000_003_000, endsUnix: 2_000_006_000, allDay: false, blocking: true,
        }],
        allDay: [],
        conflicts: [],
        totalTimed: 1,
        totalAllDay: 0,
        totalConflicts: 0,
      },
      manualCommitments: {
        status: "verified",
        required: [{ id: "manual-1", title: "Synthetic manual", kind: "resit", obligation: "required", startsUnix: 2_000_010_000 }],
        optional: [],
        unknownObligation: [],
        totalRequired: 1,
        totalOptional: 0,
        totalUnknownObligation: 0,
      },
      announcements: [{ id: 4, courseId: 7, courseName: "Synthetic", title: "Announcement", modifiedUnix: 1_999_999_000 }],
      summary: {
        activeCourses: 2,
        actionRequired: 2,
        studentComplete: 0,
        overdue: 0,
        dueWithin24Hours: 1,
        quizClosingWithin24Hours: 0,
        undatedActions: 0,
        sourceConflicts: 1,
        announcementsWithin24Hours: 1,
        calendarTimedVisible: 1,
        manualRequired: 1,
        crossSourceConflicts: 1,
      },
      referenceSchedule: { timed: [], allDay: [], conflicts: [], totalTimed: 0, totalAllDay: 0, totalConflicts: 0 },
      signals: {
        activityCompletion: { totalTracked: 10, incomplete: 8, complete: 2, passed: 0, failed: 0 },
        courseUpdates: { total: 5, coursesWithUpdates: 2, providerTimed: 1, within24Hours: 1, untimedSignals: 4, coverageGaps: 0 },
      },
      ...morningOverrides,
    },
  };
}

function syncSourceMirror(model) {
  model.morning.sourceHealth = structuredClone(model.sourceHealth.sources);
  return model;
}

function replaceSource(model, sourceId, record) {
  model.sourceHealth.sources[sourceId] = record;
  return syncSourceMirror(model);
}

function byEvidenceId(projection, evidenceId) {
  return projection.evidence.find((item) => item.evidenceId === evidenceId);
}

function bySourceId(projection, sourceId) {
  return projection.sources.find((item) => item.sourceId === sourceId);
}

function assertProjectionError(operation, code) {
  assert.throws(
    operation,
    (error) => error instanceof MorningBriefReasoningProjectionError && error.code === code,
  );
}

test("builds the exact deterministic 11-evidence / 4-source Projection v1 envelope", () => {
  const model = baseReadModel();
  const before = canonicalJson(model);
  const first = buildMorningBriefReasoningProjection({ morningShadowReadModel: model, payloadBudget: GENEROUS_BUDGET });
  const second = buildMorningBriefReasoningProjection({ morningShadowReadModel: model, payloadBudget: GENEROUS_BUDGET });

  assert.equal(first.version, MORNING_BRIEF_REASONING_PROJECTION_VERSION);
  assert.equal(first.generatedAtUnix, NOW);
  assert.equal(first.evidence.length, 11);
  assert.equal(first.sources.length, 4);
  assert.deepEqual(first.sources.map((source) => source.sourceId), ["calendar", "gmail", "manual", "moodle"]);
  assert.deepEqual(first.evidence.map((item) => item.evidenceId), [
    "morning.announcements",
    "morning.calendar_reference_schedule",
    "morning.calendar_schedule",
    "morning.conflicts",
    "morning.cross_source_academic",
    "morning.limitations",
    "morning.manual_commitments",
    "morning.next_actions",
    "morning.signals",
    "morning.summary",
    "morning.urgent_items",
  ]);
  assert.deepEqual(first, second);
  assert.equal(canonicalJson(model), before);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.evidence[0]), true);
  assert.equal(first.authorityBoundary.payloadBudgetAuthority, "context-pack-v1");
  for (const [key, value] of Object.entries(first.authorityBoundary)) {
    if (key === "payloadBudgetAuthority") continue;
    assert.equal(value, false, key);
  }
});

test("ContextPack is the single payload selector and the runtime has no Assembly fallback", () => {
  const source = readFileSync(new URL("../src/academic/morning-brief-reasoning-projection.js", import.meta.url), "utf8");
  assert.equal((source.match(/buildContextPack\(\{/g) ?? []).length, 1);
  assert.equal(source.includes("morning-brief-context-assembly"), false);
  assert.equal(source.includes("safetyLedger"), false);

  const model = baseReadModel();
  const adapted = buildMorningBriefContextCandidates({ morningShadowReadModel: model });
  const pack = buildContextPack({ candidates: adapted.candidates, budget: { maxItems: 3, maxContextBytes: 1_000_000 } });
  const projection = buildMorningBriefReasoningProjection({
    morningShadowReadModel: model,
    payloadBudget: { maxItems: 3, maxContextBytes: 1_000_000 },
  });
  const included = new Set(pack.included.map((entry) => entry.candidate.id));
  for (const evidence of projection.evidence) {
    assert.equal(evidence.selection.state, included.has(evidence.evidenceId) ? "included" : "excluded");
  }
});

test("zero and tiny budgets preserve bounded metadata without reintroducing payload", () => {
  for (const payloadBudget of [ZERO_BUDGET, TINY_BUDGET]) {
    const projection = buildMorningBriefReasoningProjection({ morningShadowReadModel: baseReadModel(), payloadBudget });
    assert.equal(projection.evidence.every((item) => item.selection.state === "excluded"), true);
    assert.equal(projection.evidence.every((item) => item.payload === null), true);
    assert.equal(projection.evidence.every((item) => item.payloadState === "WITHHELD_BY_CONTEXT_PACK"), true);
    assert.equal(projection.evidence.every((item) => item.epistemic.absence === "NOT_PROVEN"), true);
    assert.equal(Object.hasOwn(projection, "safetyLedger"), false);

    const cross = byEvidenceId(projection, "morning.cross_source_academic");
    const encoded = canonicalJson(cross);
    assert.equal(encoded.includes("knownValue"), false);
    assert.equal(encoded.includes("candidateValue"), false);
    assert.equal(encoded.includes("Synthetic limitation message"), false);
    assert.deepEqual(cross.conflictRefs.map((item) => Object.keys(item).sort()), [["conflictId", "evidenceId"]]);
  }
});

test("included evidence exposes only already-budgeted content plus full selected conflicts", () => {
  const projection = buildMorningBriefReasoningProjection({ morningShadowReadModel: baseReadModel(), payloadBudget: GENEROUS_BUDGET });
  assert.equal(projection.evidence.every((item) => item.selection.state === "included"), true);
  const cross = byEvidenceId(projection, "morning.cross_source_academic");
  assert.equal(Object.hasOwn(cross, "payloadState"), false);
  assert.deepEqual(Object.keys(cross.payload).sort(), ["conflicts", "content"]);
  assert.equal(cross.payload.conflicts[0].knownValue, 2_000_100_000);
  assert.equal(cross.payload.conflicts[0].candidateValue, 2_000_200_000);
});

test("admits exactly the 17 limitation codes and 2 cross-source subset values", () => {
  const model = baseReadModel({
    limitations: EVIDENCE_SAFETY_CODES.map((code, index) => ({ source: `source-${index}`, code, message: `Message ${index}` })),
    crossSourceAcademic: {
      ...baseReadModel().morning.crossSourceAcademic,
      limitationCodes: [...CROSS_SOURCE_SAFETY_CODES],
    },
  });
  const projection = buildMorningBriefReasoningProjection({ morningShadowReadModel: model, payloadBudget: ZERO_BUDGET });
  assert.deepEqual(byEvidenceId(projection, "morning.limitations").safetyLimitationCodes, EVIDENCE_SAFETY_CODES);
  assert.deepEqual(byEvidenceId(projection, "morning.cross_source_academic").safetyLimitationCodes, CROSS_SOURCE_SAFETY_CODES);
});

test("unknown and wrong-family evidence safety codes fail closed while prose is never mined", () => {
  assertProjectionError(
    () => buildMorningBriefReasoningProjection({
      morningShadowReadModel: baseReadModel({ limitations: [{ source: "x", code: "calendar_deadline_tomorrow", message: "looks like a code" }] }),
      payloadBudget: ZERO_BUDGET,
    }),
    "unsupported_evidence_safety_code",
  );

  assertProjectionError(
    () => buildMorningBriefReasoningProjection({
      morningShadowReadModel: baseReadModel({
        crossSourceAcademic: { ...baseReadModel().morning.crossSourceAcademic, limitationCodes: ["capability_unavailable"] },
      }),
      payloadBudget: ZERO_BUDGET,
    }),
    "unsupported_evidence_safety_code",
  );

  const projection = buildMorningBriefReasoningProjection({
    morningShadowReadModel: baseReadModel({
      announcements: [{ id: 4, courseId: 7, courseName: "Synthetic", title: "calendar_occurrence_registry_mismatch", modifiedUnix: 1_999_999_000 }],
    }),
    payloadBudget: ZERO_BUDGET,
  });
  assert.deepEqual(byEvidenceId(projection, "morning.announcements").safetyLimitationCodes, []);
});

test("legal repeated safety-code occurrences are preserved instead of semantically deduped", () => {
  const code = "runtime_capability_denied";
  const projection = buildMorningBriefReasoningProjection({
    morningShadowReadModel: baseReadModel({
      limitations: [
        { source: "grades", code, message: "First" },
        { source: "quizzes", code, message: "Second" },
      ],
    }),
    payloadBudget: ZERO_BUDGET,
  });
  assert.deepEqual(byEvidenceId(projection, "morning.limitations").safetyLimitationCodes, [code, code]);
});

test("admits every ratified source-specific status and upstream limitation value", () => {
  for (const [sourceId, domain] of Object.entries(SOURCE_DOMAINS)) {
    for (const status of domain.statuses) {
      const model = baseReadModel();
      replaceSource(model, sourceId, statusRecord(sourceId, status));
      buildMorningBriefReasoningProjection({ morningShadowReadModel: model, payloadBudget: ZERO_BUDGET });
    }
    for (const limitation of domain.limitations) {
      const model = baseReadModel();
      replaceSource(model, sourceId, sourceRecord(sourceId, { limitations: [limitation] }));
      const projection = buildMorningBriefReasoningProjection({ morningShadowReadModel: model, payloadBudget: ZERO_BUDGET });
      assert.equal(bySourceId(projection, sourceId).reasonCodes.includes(`upstream_reason:${limitation}`), true);
    }
  }
});

test("wrong-source, refresh-aware and legacy/mirror source-reason paths fail closed", () => {
  const wrongSource = baseReadModel();
  replaceSource(wrongSource, "gmail", sourceRecord("gmail", { limitations: ["calendar_occurrence_registry_mismatch"] }));
  assertProjectionError(
    () => buildMorningBriefReasoningProjection({ morningShadowReadModel: wrongSource, payloadBudget: ZERO_BUDGET }),
    "unsupported_source_health_upstream_reason",
  );

  const refreshAware = baseReadModel();
  replaceSource(refreshAware, "gmail", sourceRecord("gmail", {
    status: "refresh_failed",
    refreshAttempted: true,
    refreshSucceeded: false,
    freshnessState: "unknown",
  }));
  assertProjectionError(
    () => buildMorningBriefReasoningProjection({ morningShadowReadModel: refreshAware, payloadBudget: ZERO_BUDGET }),
    "unsupported_source_health_upstream_reason",
  );

  const legacyMirror = baseReadModel();
  legacyMirror.morning.sourceHealth = { sources: structuredClone(legacyMirror.sourceHealth.sources) };
  assertProjectionError(
    () => buildMorningBriefReasoningProjection({ morningShadowReadModel: legacyMirror, payloadBudget: ZERO_BUDGET }),
    "inconsistent_morning_brief_reasoning_snapshot",
  );
});

test("one-snapshot integrity fails before later source-domain interpretation", () => {
  const model = baseReadModel();
  model.morning.sourceHealth.gmail.status = "refresh_failed";
  assertProjectionError(
    () => buildMorningBriefReasoningProjection({ morningShadowReadModel: model, payloadBudget: ZERO_BUDGET }),
    "inconsistent_morning_brief_reasoning_snapshot",
  );
});

test("source and evidence epistemic axes remain independent and absence is never proven", () => {
  const model = baseReadModel();
  replaceSource(model, "moodle", sourceRecord("moodle", {
    status: "stale_verified",
    lastVerifiedAtUnix: NOW - 100,
    ageSeconds: 100,
    freshnessState: "stale",
    limitations: ["verified_state_stale"],
  }));
  const projection = buildMorningBriefReasoningProjection({ morningShadowReadModel: model, payloadBudget: GENEROUS_BUDGET });
  assert.equal(bySourceId(projection, "moodle").freshness, "stale");
  assert.equal(byEvidenceId(projection, "morning.urgent_items").epistemic.freshness, "FRESH");
  assert.equal(projection.evidence.every((item) => item.epistemic.absence === "NOT_PROVEN"), true);
  assert.equal(projection.evidence.some((item) => Object.hasOwn(item.epistemic, "health")), false);
});

test("uses the exact v1.3 family emptiness predicates without count leakage", () => {
  const projection = buildMorningBriefReasoningProjection({ morningShadowReadModel: baseReadModel(), payloadBudget: ZERO_BUDGET });
  const expected = {
    "morning.conflicts": "NON_EMPTY",
    "morning.limitations": "NON_EMPTY",
    "morning.urgent_items": "NON_EMPTY",
    "morning.next_actions": "NON_EMPTY",
    "morning.cross_source_academic": "NOT_APPLICABLE",
    "morning.calendar_schedule": "NON_EMPTY",
    "morning.manual_commitments": "NON_EMPTY",
    "morning.announcements": "NON_EMPTY",
    "morning.summary": "NOT_APPLICABLE",
    "morning.calendar_reference_schedule": "EXPLICIT_EMPTY",
    "morning.signals": "NOT_APPLICABLE",
  };
  for (const [evidenceId, emptiness] of Object.entries(expected)) {
    const item = byEvidenceId(projection, evidenceId);
    assert.equal(item.epistemic.emptiness, emptiness);
    assert.equal(canonicalJson(item).includes("totalTimed"), false);
    assert.equal(canonicalJson(item).includes("totalRequired"), false);
  }
});

test("UNKNOWN optional evidence stays UNKNOWN except exact NOT_APPLICABLE families", () => {
  const projection = buildMorningBriefReasoningProjection({
    morningShadowReadModel: baseReadModel({ schedule: null, manualCommitments: null, crossSourceAcademic: null }),
    payloadBudget: ZERO_BUDGET,
  });
  assert.equal(byEvidenceId(projection, "morning.calendar_schedule").epistemic.emptiness, "UNKNOWN");
  assert.equal(byEvidenceId(projection, "morning.manual_commitments").epistemic.emptiness, "UNKNOWN");
  assert.equal(byEvidenceId(projection, "morning.cross_source_academic").epistemic.emptiness, "NOT_APPLICABLE");
});

test("contradictory retained schedule/manual totals fail closed rather than being repaired", () => {
  const scheduleModel = baseReadModel();
  scheduleModel.morning.schedule.totalTimed = 0;
  assertProjectionError(
    () => buildMorningBriefReasoningProjection({ morningShadowReadModel: scheduleModel, payloadBudget: ZERO_BUDGET }),
    "contradictory_evidence_emptiness",
  );

  const manualModel = baseReadModel();
  manualModel.morning.manualCommitments.totalRequired = 0;
  assertProjectionError(
    () => buildMorningBriefReasoningProjection({ morningShadowReadModel: manualModel, payloadBudget: ZERO_BUDGET }),
    "contradictory_evidence_emptiness",
  );
});

test("ContextPack accounting and selection metadata agree exactly with canonical pack decisions", () => {
  const model = baseReadModel();
  const budget = { maxItems: 5, maxContextBytes: 8_000 };
  const adapted = buildMorningBriefContextCandidates({ morningShadowReadModel: model });
  const pack = buildContextPack({ candidates: adapted.candidates, budget });
  const projection = buildMorningBriefReasoningProjection({ morningShadowReadModel: model, payloadBudget: budget });

  for (const included of pack.included) {
    const item = byEvidenceId(projection, included.candidate.id);
    assert.equal(item.selection.state, "included");
    assert.equal(item.selection.reason, included.inclusion.reason);
    assert.equal(item.selection.selectionPriority, included.inclusion.selectionPriority);
    assert.equal(item.selection.candidateContextBytes, included.inclusion.contextBytes);
    assert.equal(Object.hasOwn(item.selection, "usedContextBytesAtDecision"), false);
  }
  for (const excluded of pack.excluded) {
    const item = byEvidenceId(projection, excluded.candidateId);
    assert.equal(item.selection.state, "excluded");
    assert.equal(item.selection.reason, excluded.reason);
    assert.equal(item.selection.candidateContextBytes, excluded.candidateContextBytes);
    assert.equal(item.selection.usedContextBytesAtDecision, excluded.usedContextBytesAtDecision);
  }
});

test("invalid ContextPack budget becomes a bounded Package-B failure without payload echo", () => {
  try {
    buildMorningBriefReasoningProjection({ morningShadowReadModel: baseReadModel(), payloadBudget: { maxItems: -1, maxContextBytes: 0 } });
    assert.fail("expected failure");
  } catch (error) {
    assert.equal(error instanceof MorningBriefReasoningProjectionError, true);
    assert.equal(error.code, "morning_brief_reasoning_context_pack_failed");
    assert.equal(error.details, null);
    assert.equal(error.message.includes("-1"), false);
  }
});

test("bounded preflight rejects oversized Projection-reachable strings before canonical mirror comparison", () => {
  const model = baseReadModel();
  model.morning.summary.injected = "x".repeat(16_385);
  assertProjectionError(
    () => buildMorningBriefReasoningProjection({ morningShadowReadModel: model, payloadBudget: ZERO_BUDGET }),
    "morning_brief_reasoning_snapshot_out_of_bounds",
  );
});

test("ratified Projection resource ceilings are exact and successful output remains inside them", () => {
  assert.deepEqual(MORNING_BRIEF_REASONING_PROJECTION_LIMITS, {
    maxMetadataCanonicalUtf8Bytes: 131_072,
    maxProjectionCanonicalUtf8Bytes: 262_144,
    maxMetadataDepth: 16,
    maxDepth: 40,
    maxMetadataVisitedNodes: 4_096,
    maxVisitedNodes: 16_384,
    maxMetadataObjectKeys: 32,
    maxObjectKeys: 128,
    maxMetadataArrayLength: 128,
    maxArrayLength: 256,
    maxMetadataStringUtf8Bytes: 1_024,
    maxStringUtf8Bytes: 16_384,
    maxKeyUtf8Bytes: 256,
    maxMetadataStructuralCost: 131_072,
    maxStructuralCost: 524_288,
  });
  const projection = buildMorningBriefReasoningProjection({ morningShadowReadModel: baseReadModel(), payloadBudget: GENEROUS_BUDGET });
  assert.equal(Buffer.byteLength(canonicalJson(projection), "utf8") < MORNING_BRIEF_REASONING_PROJECTION_LIMITS.maxProjectionCanonicalUtf8Bytes, true);
});

test("raw duplicate conflict identities fail through the bounded canonical-adapter stage instead of being resolved", () => {
  const source = baseReadModel().morning.crossSourceAcademic;
  const conflict = source.conflicts[0];
  const model = baseReadModel({
    crossSourceAcademic: { ...source, conflicts: [conflict, { ...conflict }], totalConflicts: 2 },
  });
  assertProjectionError(
    () => buildMorningBriefReasoningProjection({ morningShadowReadModel: model, payloadBudget: ZERO_BUDGET }),
    "morning_brief_reasoning_candidate_adapter_failed",
  );
});
