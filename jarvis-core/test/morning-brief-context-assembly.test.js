import assert from "node:assert/strict";
import test from "node:test";

import {
  MorningBriefContextAssemblyError,
  buildMorningBriefContextAssembly,
} from "../src/academic/morning-brief-context-assembly.js";

const GENERATED_AT = 20_000;
const SOURCE_KEYS = ["moodle", "gmail", "calendar", "manual"];
const GENEROUS_BUDGET = Object.freeze({ maxItems: 64, maxContextBytes: 500_000 });

function makeRecord(sourceId, overrides = {}) {
  const record = {
    sourceId,
    status: "fresh_verified",
    refreshAttempted: false,
    refreshSucceeded: false,
    lastVerifiedAtUnix: 19_900,
    ageSeconds: 100,
    freshnessState: "fresh",
    coverageClaim: null,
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
    SOURCE_KEYS.map((sourceKey) => [sourceKey, makeRecord(sourceKey, overrides[sourceKey] ?? {})]),
  );
  return {
    version: "morning-source-health-v1",
    generatedAtUnix: GENERATED_AT,
    overallHealth: overallHealth(sources),
    sources,
  };
}

function makeReadModel({ sourceOverrides = {}, morningOverrides = {} } = {}) {
  const sourceHealth = makeSourceHealth(sourceOverrides);
  const morning = {
    version: "morning-shadow-v5",
    generatedAtUnix: GENERATED_AT,
    freshness: "fresh",
    sourceHealthVersion: "morning-source-health-v1",
    sourceHealth: sourceHealth.sources,
    calendarFreshness: { state: "fresh" },
    sourceConflicts: [],
    limitations: [],
    urgentItems: [],
    nextActions: [],
    crossSourceAcademic: {
      version: "calendar-academic-correlation-v1",
      matchPolicy: "exact_normalized_unique_title",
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
        courseName: "Synthetic Course",
        title: "Synthetic Exam",
        changeType: "changed",
        field: "startsUnix",
        knownValue: 21_000,
        candidateValue: 22_000,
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
    schedule: null,
    manualCommitments: null,
    announcements: [],
    summary: {
      activeCourses: 2,
      actionRequired: 0,
      studentComplete: 0,
      overdue: 0,
      dueWithin24Hours: 0,
      quizClosingWithin24Hours: 0,
      undatedActions: 0,
      sourceConflicts: 0,
      announcementsWithin24Hours: 0,
      calendarTimedVisible: null,
      calendarAllDayVisible: null,
      calendarTimedConflicts: null,
      calendarReferenceTimedVisible: null,
      calendarReferenceAllDayVisible: null,
      manualRequired: null,
      manualOptional: null,
      manualUnknownObligation: null,
      crossSourceLinkedOccurrences: 1,
      crossSourceConflicts: 1,
      crossSourceCritical: 1,
      crossSourceHigh: 0,
      crossSourceUnresolved: 0,
    },
    referenceSchedule: null,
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
  };
}

function assemble(model, budget = GENEROUS_BUDGET) {
  return buildMorningBriefContextAssembly({ morningShadowReadModel: model, budget });
}

function includedCandidate(output, id) {
  return output.contextPack.included.find((entry) => entry.candidate.id === id)?.candidate ?? null;
}

function diagnostic(output, source = "moodle") {
  return output.sourceHealthDiagnostics[source];
}

function codes(items) {
  return items.map((item) => item.code);
}

test("returns the bounded composition envelope with an explicit no-authority boundary", () => {
  const output = assemble(makeReadModel());

  assert.equal(output.version, "morning-brief-context-assembly-v1");
  assert.equal(output.generatedAtUnix, GENERATED_AT);
  assert.equal(output.sourceReadModelVersion, "morning-shadow-read-model-v5");
  assert.equal(output.sourceBriefVersion, "morning-shadow-v5");
  assert.equal(output.contextCandidatesVersion, "morning-brief-context-candidates-v1");
  assert.equal(output.contextPack.version, "context-pack-v1");
  assert.equal(output.sourceHealthAdapterVersion, "morning-brief-source-health-adapter-v1");
  assert.equal(output.sourceHealthDiagnostics.moodle.version, "source-health-diagnostics-v1");
  assert.deepEqual(output.authorityBoundary, {
    sourceOfTruth: false,
    providerCallsAllowed: false,
    worldStateMutationAllowed: false,
    authorityMutationAllowed: false,
    conflictResolutionAllowed: false,
    llmCallsAllowed: false,
    livePromptCreationAllowed: false,
    notificationAllowed: false,
    schedulingAllowed: false,
    externalWritesAllowed: false,
  });
  assert.equal(Object.isFrozen(output), true);
  assert.equal(Object.isFrozen(output.authorityBoundary), true);
});

test("same materialized snapshot and budget produce identical deterministic output without input mutation", () => {
  const input = makeReadModel();
  const before = structuredClone(input);
  const first = assemble(input);
  const second = assemble(input);

  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.deepEqual(input, before);
});

test("ContextPack selection is independent from a failed Moodle refresh diagnostic", () => {
  const baseline = assemble(makeReadModel());
  const failed = assemble(makeReadModel({
    sourceOverrides: {
      moodle: {
        status: "refresh_failed",
        refreshAttempted: true,
        refreshSucceeded: false,
        freshnessState: "fresh",
        lastVerifiedAtUnix: 19_700,
      },
    },
  }));

  assert.deepEqual(failed.contextPack, baseline.contextPack);
  assert.equal(diagnostic(failed).health, "unknown");
  assert.equal(diagnostic(failed).freshness, "fresh");
  assert.equal(diagnostic(failed).refreshOutcome, "failed");
  assert.ok(codes(diagnostic(failed).notProven).includes("nothing_changed_not_proven"));
  assert.ok(codes(diagnostic(failed).reasons).includes("historical_success_retained"));
});

test("stale and incomplete source states remain independent unknown health axes", () => {
  const stale = assemble(makeReadModel({
    sourceOverrides: {
      moodle: { status: "stale_verified", freshnessState: "stale" },
    },
  }));
  assert.equal(diagnostic(stale).health, "unknown");
  assert.equal(diagnostic(stale).freshness, "stale");
  assert.equal(diagnostic(stale).coverage, "unknown");

  const incomplete = assemble(makeReadModel({
    sourceOverrides: {
      moodle: { status: "incomplete", freshnessState: "incomplete" },
    },
  }));
  assert.equal(diagnostic(incomplete).health, "unknown");
  assert.equal(diagnostic(incomplete).freshness, "unknown");
  assert.equal(diagnostic(incomplete).coverage, "unknown");
});

test("explicit empty remains KNOWN while missing optional sections remain UNKNOWN", () => {
  const output = assemble(makeReadModel());
  const urgent = includedCandidate(output, "morning.urgent_items");
  const schedule = includedCandidate(output, "morning.calendar_schedule");

  assert.equal(urgent.state.knowledge, "KNOWN");
  assert.deepEqual(urgent.content.items, []);
  assert.equal(urgent.state.coverage, "UNKNOWN");
  assert.equal(schedule.state.knowledge, "UNKNOWN");
  assert.deepEqual(schedule.content, { available: false });
});

test("bounded zero never becomes global absence authority", () => {
  const output = assemble(makeReadModel());
  const urgent = includedCandidate(output, "morning.urgent_items");

  assert.equal(urgent.content.total, 0);
  assert.equal(urgent.state.coverage, "UNKNOWN");
  for (const source of SOURCE_KEYS) {
    assert.equal(diagnostic(output, source).absenceAuthority, false);
    assert.equal(diagnostic(output, source).observationCount, null);
    assert.ok(codes(diagnostic(output, source).notProven).includes("absence_not_authorized"));
  }
});

test("cross-source disagreement survives assembly without adjudication", () => {
  const output = assemble(makeReadModel());
  const candidate = includedCandidate(output, "morning.cross_source_academic");

  assert.equal(candidate.conflicts.length, 1);
  assert.equal(candidate.conflicts[0].knownValue, 21_000);
  assert.equal(candidate.conflicts[0].candidateValue, 22_000);
  assert.equal(candidate.conflicts[0].reviewRequired, true);
  assert.equal(candidate.conflicts[0].autoResolveAuthorized, false);
  assert.equal(candidate.conflicts[0].externalWriteAuthorized, false);
  assert.equal(output.authorityBoundary.conflictResolutionAllowed, false);
});

test("a zero ContextPack budget excludes content while retaining explicit safety metadata", () => {
  const output = assemble(makeReadModel(), { maxItems: 0, maxContextBytes: 0 });

  assert.equal(output.contextPack.included.length, 0);
  assert.equal(output.contextPack.excluded.length, 11);
  const safety = output.contextPack.safetyLedger.find((entry) => entry.candidateId === "morning.cross_source_academic");
  assert.ok(safety);
  assert.equal(safety.included, false);
  assert.equal(safety.conflicts.length, 1);
});

test("coverageClaim remains scope only and never grants completeness or absence authority", () => {
  const output = assemble(makeReadModel({
    sourceOverrides: {
      moodle: { coverageClaim: "moodle_world_state_bounded_scopes" },
    },
  }));
  const moodle = diagnostic(output);

  assert.equal(moodle.scope, "moodle_world_state_bounded_scopes");
  assert.equal(moodle.coverage, "unknown");
  assert.equal(moodle.absenceAuthority, false);
});

test("assembly fails closed when Morning and top-level source-health snapshots diverge", () => {
  const model = makeReadModel();
  model.morning.sourceHealth = structuredClone(model.morning.sourceHealth);
  model.morning.sourceHealth.moodle.freshnessState = "stale";

  assert.throws(
    () => assemble(model),
    (error) => error instanceof MorningBriefContextAssemblyError
      && error.code === "inconsistent_morning_brief_context_snapshot",
  );
});

test("assembly fails closed on timestamp or version drift before composing", () => {
  const badTime = makeReadModel();
  badTime.sourceHealth.generatedAtUnix += 1;
  assert.throws(
    () => assemble(badTime),
    (error) => error instanceof MorningBriefContextAssemblyError
      && error.code === "inconsistent_morning_brief_context_snapshot",
  );

  const badBriefVersion = makeReadModel();
  badBriefVersion.morning.version = "morning-shadow-v6";
  assert.throws(
    () => assemble(badBriefVersion),
    (error) => error instanceof MorningBriefContextAssemblyError
      && error.code === "unsupported_morning_shadow_brief_version",
  );
});

test("assembly requires no provider, store, LLM, notification, scheduler or write handle", () => {
  assert.doesNotThrow(() => assemble(makeReadModel()));
});
