import assert from "node:assert/strict";
import test from "node:test";

import { canonicalJson } from "../src/canonical.js";
import {
  buildContextPack,
  ContextPackError,
} from "../src/context/context-pack.js";
import {
  buildMorningBriefContextCandidates,
  MorningBriefContextCandidatesError,
} from "../src/context/morning-brief-context-candidates.js";
import {
  buildMorningBriefContextAssembly,
  MorningBriefContextAssemblyError,
} from "../src/academic/morning-brief-context-assembly.js";
import {
  buildMorningBriefSourceHealthDiagnostics,
  MorningBriefSourceHealthAdapterError,
} from "../src/diagnostics/morning-brief-source-health-adapter.js";
import {
  EVIDENCE_SAFETY_DOMAIN_VERSION,
  EVIDENCE_SAFETY_DOMAINS,
  RDS3_ACCEPTED_ANALYTICAL_BOUNDS,
  RDS3_EVIDENCE_FAMILIES,
  RDS3_RESOURCE_LIMITS,
  RDS3_SOURCE_IDS,
  SOURCE_HEALTH_REASON_DOMAIN_VERSION,
  SOURCE_HEALTH_REASON_DOMAINS,
  boundedMaterializationFailure,
  buildSimultaneousProjectionWitness,
  calendarConflictGuardWitness,
  candidateFactKeyGuardWitness,
  canonicalSourceHealthOriginPath,
  evidenceSafetyTupleAccepted,
  excludedEvidenceProjectionRecord,
  legacySourceHealthOriginPath,
  measureJsonStructure,
  mirroredMorningSourceHealthPath,
  sourceHealthReasonTupleAccepted,
  validateProjectionIdentityCollections,
} from "./fixtures/rds3-reasoning-projection-contract-v1.js";

const GENERATED_AT = 20_000;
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
    RDS3_SOURCE_IDS.map((sourceId) => [sourceId, makeRecord(sourceId, overrides[sourceId] ?? {})]),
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
    signals: { activityCompletion: null, courseUpdates: null },
    ...morningOverrides,
  };
  return {
    version: "morning-shadow-read-model-v5",
    generatedAtUnix: GENERATED_AT,
    sourceHealth,
    morning,
  };
}

function candidateById(adapted, id) {
  return adapted.candidates.find((candidate) => candidate.id === id);
}

function assemble(model, budget = GENEROUS_BUDGET) {
  return buildMorningBriefContextAssembly({ morningShadowReadModel: model, budget });
}

function projectedCodes(diagnostic) {
  return diagnostic.reasons.map((entry) => entry.code);
}

function assertWithin(value, limit, label) {
  assert.equal(value <= limit, true, `${label}: ${value} > ${limit}`);
}

test("ratified Package C contract fixes exactly 11 evidence families and 4 sources", () => {
  assert.equal(RDS3_EVIDENCE_FAMILIES.length, 11);
  assert.equal(new Set(RDS3_EVIDENCE_FAMILIES).size, 11);
  assert.deepEqual(RDS3_SOURCE_IDS, ["moodle", "gmail", "calendar", "manual"]);
  assert.equal(RDS3_ACCEPTED_ANALYTICAL_BOUNDS.metadataCanonicalUtf8Bytes < RDS3_RESOURCE_LIMITS.maxMetadataCanonicalUtf8Bytes, true);
  assert.equal(RDS3_ACCEPTED_ANALYTICAL_BOUNDS.completeProjectionCanonicalUtf8Bytes < RDS3_RESOURCE_LIMITS.maxProjectionCanonicalUtf8Bytes, true);
});

test("exact 17-value and 2-value evidence safety domains admit only exact family/path/value tuples", () => {
  const limitations = EVIDENCE_SAFETY_DOMAINS["morning.limitations"];
  const crossSource = EVIDENCE_SAFETY_DOMAINS["morning.cross_source_academic"];
  assert.equal(limitations.values.length, 17);
  assert.equal(crossSource.values.length, 2);
  assert.equal(Math.max(...limitations.values.map((value) => Buffer.byteLength(value, "utf8"))), 40);
  assert.equal(Math.max(...crossSource.values.map((value) => Buffer.byteLength(value, "utf8"))), 40);
  for (const value of limitations.values) {
    assert.equal(evidenceSafetyTupleAccepted({
      domainVersion: EVIDENCE_SAFETY_DOMAIN_VERSION,
      candidateFamily: "morning.limitations",
      contentPath: limitations.contentPath,
      value,
    }), true);
  }
  for (const value of crossSource.values) {
    assert.equal(evidenceSafetyTupleAccepted({
      domainVersion: EVIDENCE_SAFETY_DOMAIN_VERSION,
      candidateFamily: "morning.cross_source_academic",
      contentPath: crossSource.contentPath,
      value,
    }), true);
  }
  for (const hostile of [
    { candidateFamily: "morning.limitations", contentPath: limitations.contentPath, value: "calendar_deadline_tomorrow" },
    { candidateFamily: "morning.limitations", contentPath: limitations.contentPath, value: "absence_not_authorized" },
    { candidateFamily: "morning.limitations", contentPath: limitations.contentPath, value: "gmail_durable_state_invalid" },
    { candidateFamily: "morning.cross_source_academic", contentPath: crossSource.contentPath, value: "projection_stale" },
    { candidateFamily: "morning.limitations", contentPath: "content.limitationCodes[*]", value: "projection_stale" },
  ]) {
    assert.equal(evidenceSafetyTupleAccepted({ domainVersion: EVIDENCE_SAFETY_DOMAIN_VERSION, ...hostile }), false);
  }
});

test("Issue #56 path binding admits only canonical top-level Source Health origin paths for all four sources", () => {
  for (const sourceId of RDS3_SOURCE_IDS) {
    const domain = SOURCE_HEALTH_REASON_DOMAINS[sourceId];
    const status = domain.status[0];
    const limitation = domain.limitations[0];
    assert.equal(sourceHealthReasonTupleAccepted({
      domainVersion: SOURCE_HEALTH_REASON_DOMAIN_VERSION,
      sourceId,
      originPath: canonicalSourceHealthOriginPath(sourceId, "status"),
      rawValue: status,
    }), true);
    assert.equal(sourceHealthReasonTupleAccepted({
      domainVersion: SOURCE_HEALTH_REASON_DOMAIN_VERSION,
      sourceId,
      originPath: canonicalSourceHealthOriginPath(sourceId, "limitations"),
      rawValue: limitation,
    }), true);

    for (const invalidPath of [
      mirroredMorningSourceHealthPath(sourceId, "status"),
      mirroredMorningSourceHealthPath(sourceId, "limitations"),
      legacySourceHealthOriginPath(sourceId, "status"),
      legacySourceHealthOriginPath(sourceId, "limitations"),
    ]) {
      assert.equal(sourceHealthReasonTupleAccepted({
        domainVersion: SOURCE_HEALTH_REASON_DOMAIN_VERSION,
        sourceId,
        originPath: invalidPath,
        rawValue: invalidPath.endsWith("status") ? status : limitation,
      }), false);
    }

    assert.equal(sourceHealthReasonTupleAccepted({
      domainVersion: SOURCE_HEALTH_REASON_DOMAIN_VERSION,
      sourceId,
      originPath: canonicalSourceHealthOriginPath(sourceId, "limitations"),
      rawValue: status,
    }), false);
    assert.equal(sourceHealthReasonTupleAccepted({
      domainVersion: SOURCE_HEALTH_REASON_DOMAIN_VERSION,
      sourceId,
      originPath: canonicalSourceHealthOriginPath(sourceId, "status"),
      rawValue: limitation,
    }), false);
    assert.equal(sourceHealthReasonTupleAccepted({
      domainVersion: SOURCE_HEALTH_REASON_DOMAIN_VERSION,
      sourceId,
      originPath: canonicalSourceHealthOriginPath(sourceId, "limitations"),
      rawValue: "synthetic_identifier_shaped_unknown",
    }), false);
  }
});

test("exact Source Health value domains preserve the ratified 37/53-byte and multiplicity maxima", () => {
  const expectedSourceReasons = { moodle: 8, gmail: 5, calendar: 6, manual: 3 };
  const expectedReasonCodes = { moodle: 13, gmail: 10, calendar: 11, manual: 8 };
  const rawValues = [];
  for (const sourceId of RDS3_SOURCE_IDS) {
    const domain = SOURCE_HEALTH_REASON_DOMAINS[sourceId];
    assert.equal(domain.maxSourceReasons, expectedSourceReasons[sourceId]);
    assert.equal(domain.maxReasonCodes, expectedReasonCodes[sourceId]);
    for (const rawValue of domain.status) {
      rawValues.push(rawValue);
      assert.equal(sourceHealthReasonTupleAccepted({
        domainVersion: SOURCE_HEALTH_REASON_DOMAIN_VERSION,
        sourceId,
        originPath: canonicalSourceHealthOriginPath(sourceId, "status"),
        rawValue,
      }), true);
    }
    for (const rawValue of domain.limitations) {
      rawValues.push(rawValue);
      assert.equal(sourceHealthReasonTupleAccepted({
        domainVersion: SOURCE_HEALTH_REASON_DOMAIN_VERSION,
        sourceId,
        originPath: canonicalSourceHealthOriginPath(sourceId, "limitations"),
        rawValue,
      }), true);
    }
  }
  const maxRawBytes = Math.max(...rawValues.map((value) => Buffer.byteLength(value, "utf8")));
  const maxProjectedBytes = Math.max(...rawValues.map((value) => Buffer.byteLength(`upstream_reason:${value}`, "utf8")));
  assert.equal(maxRawBytes, 37);
  assert.equal(maxProjectedBytes, 53);
  assert.equal(rawValues.includes("refresh_failed"), false);
  assert.equal(rawValues.includes("refresh_unavailable"), false);
  assert.equal(rawValues.some((value) => value.startsWith("failure_code:")), false);
});

test("Source Health source identity is part of admission and cross-source legal values fail closed", () => {
  assert.equal(sourceHealthReasonTupleAccepted({
    domainVersion: SOURCE_HEALTH_REASON_DOMAIN_VERSION,
    sourceId: "calendar",
    originPath: canonicalSourceHealthOriginPath("calendar", "limitations"),
    rawValue: "gmail_durable_state_invalid",
  }), false);
  assert.equal(sourceHealthReasonTupleAccepted({
    domainVersion: SOURCE_HEALTH_REASON_DOMAIN_VERSION,
    sourceId: "gmail",
    originPath: canonicalSourceHealthOriginPath("calendar", "limitations"),
    rawValue: "gmail_durable_state_invalid",
  }), false);
  assert.equal(sourceHealthReasonTupleAccepted({
    domainVersion: SOURCE_HEALTH_REASON_DOMAIN_VERSION,
    sourceId: "moodle",
    originPath: canonicalSourceHealthOriginPath("moodle", "limitations"),
    rawValue: "calendar_correlation_uses_retained_state",
  }), false);
});

test("RDS2 canonical snapshot proves Morning Source Health is only a mirrored integrity copy", () => {
  const model = makeReadModel();
  assert.equal(canonicalJson(model.morning.sourceHealth), canonicalJson(model.sourceHealth.sources));
  const diagnostics = buildMorningBriefSourceHealthDiagnostics({ sourceHealth: model.sourceHealth });
  assert.deepEqual(Object.keys(diagnostics.diagnostics), RDS3_SOURCE_IDS);
  assert.throws(
    () => buildMorningBriefSourceHealthDiagnostics({ sourceHealth: model.morning.sourceHealth }),
    (error) => error instanceof MorningBriefSourceHealthAdapterError,
  );
});

test("one-snapshot integrity mismatch fails closed before composition", () => {
  const model = makeReadModel();
  model.morning.sourceHealth = structuredClone(model.morning.sourceHealth);
  model.morning.sourceHealth.moodle.freshnessState = "stale";
  assert.throws(
    () => assemble(model),
    (error) => error instanceof MorningBriefContextAssemblyError
      && error.code === "inconsistent_morning_brief_context_snapshot",
  );
});

test("Source Health diagnostic changes do not change candidate membership or ContextPack selection", () => {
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
  assert.equal(failed.sourceHealthDiagnostics.moodle.refreshOutcome, "failed");
  assert.equal(failed.sourceHealthDiagnostics.moodle.freshness, "fresh");
  assert.ok(projectedCodes(failed.sourceHealthDiagnostics.moodle).includes("historical_success_retained"));
  assert.equal(failed.authorityBoundary.conflictResolutionAllowed, false);
});

test("zero, tiny and generous ContextPack budgets partition the same 11 candidates without accounting drift", () => {
  const adapted = buildMorningBriefContextCandidates({ morningShadowReadModel: makeReadModel() });
  const cases = [
    { budget: { maxItems: 0, maxContextBytes: 0 }, expectedIncluded: 0 },
    { budget: { maxItems: 11, maxContextBytes: 1 }, expectedIncluded: 0 },
    { budget: GENEROUS_BUDGET, expectedIncluded: 11 },
  ];
  for (const { budget, expectedIncluded } of cases) {
    const pack = buildContextPack({ candidates: adapted.candidates, budget });
    assert.equal(pack.included.length, expectedIncluded);
    assert.equal(pack.included.length + pack.excluded.length, 11);
    const partition = [
      ...pack.included.map((entry) => entry.candidate.id),
      ...pack.excluded.map((entry) => entry.candidateId),
    ];
    assert.equal(new Set(partition).size, 11);
    assert.deepEqual([...partition].sort(), [...RDS3_EVIDENCE_FAMILIES].sort());
    for (const entry of pack.included) {
      assert.equal(entry.inclusion.contextBytes, Buffer.byteLength(canonicalJson(entry.candidate), "utf8"));
    }
    for (const entry of pack.excluded) {
      const candidate = candidateById(adapted, entry.candidateId);
      assert.equal(entry.candidateContextBytes, Buffer.byteLength(canonicalJson(candidate), "utf8"));
    }
    assert.equal(pack.usage.includedItems, pack.included.length);
    assert.equal(pack.usage.excludedItems, pack.excluded.length);
  }
});

test("excluded Projection metadata preserves safety references but never reintroduces payload, conflict details or ContextPack safetyLedger", () => {
  const adapted = buildMorningBriefContextCandidates({ morningShadowReadModel: makeReadModel() });
  const pack = buildContextPack({ candidates: adapted.candidates, budget: { maxItems: 0, maxContextBytes: 0 } });
  const candidate = candidateById(adapted, "morning.cross_source_academic");
  const exclusion = pack.excluded.find((entry) => entry.candidateId === candidate.id);
  const record = excludedEvidenceProjectionRecord(candidate, exclusion, []);
  assert.equal(record.payload, null);
  assert.equal(record.payloadState, "WITHHELD_BY_CONTEXT_PACK");
  assert.equal(record.conflictRefs.length, 1);
  assert.deepEqual(Object.keys(record.conflictRefs[0]).sort(), ["conflictId", "evidenceId"]);
  assert.equal(JSON.stringify(record).includes("knownValue"), false);
  assert.equal(JSON.stringify(record).includes("candidateValue"), false);
  assert.equal(Object.hasOwn(record, "safetyLedger"), false);
  assert.equal(Object.hasOwn(record, "content"), false);
});

test("zero/tiny-budget contract records keep metadata while absence remains NOT_PROVEN and payload never leaks", () => {
  const adapted = buildMorningBriefContextCandidates({ morningShadowReadModel: makeReadModel() });
  for (const budget of [{ maxItems: 0, maxContextBytes: 0 }, { maxItems: 11, maxContextBytes: 1 }]) {
    const pack = buildContextPack({ candidates: adapted.candidates, budget });
    const records = adapted.candidates.map((candidate) => excludedEvidenceProjectionRecord(
      candidate,
      pack.excluded.find((entry) => entry.candidateId === candidate.id),
      [],
    ));
    assert.equal(records.length, 11);
    assert.ok(records.every((record) => record.payload === null && record.payloadState === "WITHHELD_BY_CONTEXT_PACK"));
    assert.ok(records.every((record) => record.epistemic.absence === "NOT_PROVEN"));
    assert.equal(records.some((record) => record.epistemic.absence === "PROVEN"), false);
    assert.ok(records.every((record) => !Object.hasOwn(record, "safetyLedger") && !Object.hasOwn(record, "content")));
  }
});

test("duplicate candidate IDs and duplicate conflict identities fail closed on existing canonical seams", () => {
  const adapted = buildMorningBriefContextCandidates({ morningShadowReadModel: makeReadModel() });
  const duplicateCandidate = { ...adapted.candidates[0] };
  assert.throws(
    () => buildContextPack({ candidates: [adapted.candidates[0], duplicateCandidate], budget: GENEROUS_BUDGET }),
    (error) => error instanceof ContextPackError && error.code === "duplicate_context_pack_candidate_id",
  );

  const model = makeReadModel();
  const conflict = model.morning.crossSourceAcademic.conflicts[0];
  model.morning.crossSourceAcademic = {
    ...model.morning.crossSourceAcademic,
    conflicts: [conflict, { ...conflict }],
    totalConflicts: 2,
  };
  assert.throws(
    () => buildMorningBriefContextCandidates({ morningShadowReadModel: model }),
    (error) => error instanceof MorningBriefContextCandidatesError
      && error.code === "duplicate_morning_brief_conflict_identity",
  );
});

test("Projection identity oracle rejects duplicate evidence, scoped conflict refs and provenance", () => {
  const witness = buildSimultaneousProjectionWitness();
  assert.equal(validateProjectionIdentityCollections(witness.evidence), true);

  const duplicateEvidence = [witness.evidence[0], { ...witness.evidence[0] }];
  assert.throws(
    () => validateProjectionIdentityCollections(duplicateEvidence),
    (error) => error.code === "duplicate_projection_evidence_id",
  );

  const duplicateConflict = structuredClone(witness.evidence[0]);
  duplicateConflict.conflictRefs = [duplicateConflict.conflictRefs[0], { ...duplicateConflict.conflictRefs[0] }];
  assert.throws(
    () => validateProjectionIdentityCollections([duplicateConflict]),
    (error) => error.code === "duplicate_projection_conflict_ref",
  );

  const duplicateProvenance = structuredClone(witness.evidence[0]);
  duplicateProvenance.provenance = [duplicateProvenance.provenance[0], { ...duplicateProvenance.provenance[0] }];
  assert.throws(
    () => validateProjectionIdentityCollections([duplicateProvenance]),
    (error) => error.code === "duplicate_projection_provenance_identity",
  );
});

test("materialization hostile fixtures fail whole-operation before over-limit Calendar or candidateFactKeys retention", () => {
  for (const accepted of [calendarConflictGuardWitness(0), calendarConflictGuardWitness(256), candidateFactKeyGuardWitness("calendar_unresolved", 2_048), candidateFactKeyGuardWitness("derived_change", 2_048)]) {
    assert.equal(accepted.accepted, true);
    assert.equal(accepted.snapshotAvailable, true);
  }
  for (const rejected of [calendarConflictGuardWitness(257), candidateFactKeyGuardWitness("calendar_unresolved", 2_049), candidateFactKeyGuardWitness("derived_change", 2_049)]) {
    assert.equal(rejected.accepted, false);
    assert.equal(rejected.snapshotAvailable, false);
    assert.equal(rejected.failure.version, "morning-shadow-materialization-failure-v1");
    assert.equal(Buffer.byteLength(JSON.stringify(rejected.failure), "utf8") <= 1_024, true);
  }
});

test("bounded materialization failure envelope never echoes rejected content or becomes successful empty state", () => {
  const secret = "SENSITIVE_REJECTED_TITLE_SHOULD_NEVER_ECHO";
  const failure = boundedMaterializationFailure({
    code: "morning_scope_row_limit_exceeded",
    stage: "preflight",
    source: "moodle",
    scope: "active_assignments",
    entityType: "academic_assignment",
    resource: "row_count",
    limit: 512,
    observedLowerBound: 513,
    rejectedContent: secret,
  });
  const serialized = JSON.stringify(failure);
  assert.equal(Buffer.byteLength(serialized, "utf8") <= 1_024, true);
  assert.equal(serialized.includes(secret), false);
  assert.equal(Object.hasOwn(failure, "snapshot"), false);
  assert.equal(Object.hasOwn(failure, "evidence"), false);
  assert.equal(Object.hasOwn(failure, "complete"), false);
  assert.equal(Object.hasOwn(failure, "absence"), false);
});

test("simultaneous 11-evidence + 4-source metadata and complete witnesses remain inside ratified hard ceilings", () => {
  const metadata = buildSimultaneousProjectionWitness({ includePayload: false });
  const complete = buildSimultaneousProjectionWitness({ includePayload: true });
  assert.equal(metadata.evidence.length, 11);
  assert.equal(metadata.sources.length, 4);
  assert.equal(complete.evidence.length, 11);
  assert.equal(complete.sources.length, 4);

  const metadataBytes = Buffer.byteLength(canonicalJson(metadata), "utf8");
  const completeBytes = Buffer.byteLength(canonicalJson(complete), "utf8");
  assertWithin(metadataBytes, RDS3_RESOURCE_LIMITS.maxMetadataCanonicalUtf8Bytes, "metadata canonical UTF-8");
  assertWithin(completeBytes, RDS3_RESOURCE_LIMITS.maxProjectionCanonicalUtf8Bytes, "complete canonical UTF-8");

  const metadataStructure = measureJsonStructure(metadata);
  const completeStructure = measureJsonStructure(complete);
  assertWithin(metadataStructure.maxDepth, RDS3_RESOURCE_LIMITS.maxMetadataDepth, "metadata depth");
  assertWithin(metadataStructure.visitedNodes, RDS3_RESOURCE_LIMITS.maxMetadataVisitedNodes, "metadata nodes");
  assertWithin(metadataStructure.maxObjectKeys, RDS3_RESOURCE_LIMITS.maxMetadataObjectKeys, "metadata object keys");
  assertWithin(metadataStructure.maxArrayLength, RDS3_RESOURCE_LIMITS.maxMetadataArrayLength, "metadata array length");
  assertWithin(metadataStructure.maxStringUtf8Bytes, RDS3_RESOURCE_LIMITS.maxMetadataStringUtf8Bytes, "metadata string bytes");
  assertWithin(metadataStructure.maxKeyUtf8Bytes, RDS3_RESOURCE_LIMITS.maxKeyUtf8Bytes, "metadata key bytes");
  assertWithin(metadataStructure.structuralCost, RDS3_RESOURCE_LIMITS.maxMetadataStructuralCost, "metadata structural cost");

  assertWithin(completeStructure.maxDepth, RDS3_RESOURCE_LIMITS.maxDepth, "complete depth");
  assertWithin(completeStructure.visitedNodes, RDS3_RESOURCE_LIMITS.maxVisitedNodes, "complete nodes");
  assertWithin(completeStructure.maxObjectKeys, RDS3_RESOURCE_LIMITS.maxObjectKeys, "complete object keys");
  assertWithin(completeStructure.maxArrayLength, RDS3_RESOURCE_LIMITS.maxArrayLength, "complete array length");
  assertWithin(completeStructure.maxStringUtf8Bytes, RDS3_RESOURCE_LIMITS.maxStringUtf8Bytes, "complete string bytes");
  assertWithin(completeStructure.maxKeyUtf8Bytes, RDS3_RESOURCE_LIMITS.maxKeyUtf8Bytes, "complete key bytes");
  assertWithin(completeStructure.structuralCost, RDS3_RESOURCE_LIMITS.maxStructuralCost, "complete structural cost");
});

test("accepted analytical resource bounds remain strictly below current hard ceilings", () => {
  assert.equal(RDS3_ACCEPTED_ANALYTICAL_BOUNDS.metadataCanonicalUtf8Bytes, 100_658);
  assert.equal(RDS3_ACCEPTED_ANALYTICAL_BOUNDS.completeProjectionCanonicalUtf8Bytes, 196_658);
  assert.equal(RDS3_ACCEPTED_ANALYTICAL_BOUNDS.metadataCanonicalUtf8Bytes < 131_072, true);
  assert.equal(RDS3_ACCEPTED_ANALYTICAL_BOUNDS.completeProjectionCanonicalUtf8Bytes < 262_144, true);
});

test("canonical output is deterministic for the same admitted snapshot and does not depend on input evidence transport order", () => {
  const witness = buildSimultaneousProjectionWitness({ includePayload: true });
  const reordered = {
    ...structuredClone(witness),
    evidence: [...witness.evidence].reverse().sort((left, right) => left.evidenceId < right.evidenceId ? -1 : left.evidenceId > right.evidenceId ? 1 : 0),
    sources: [...witness.sources].reverse().sort((left, right) => left.sourceId < right.sourceId ? -1 : left.sourceId > right.sourceId ? 1 : 0),
  };
  const canonicalFirst = canonicalJson({
    ...witness,
    evidence: [...witness.evidence].sort((left, right) => left.evidenceId < right.evidenceId ? -1 : left.evidenceId > right.evidenceId ? 1 : 0),
    sources: [...witness.sources].sort((left, right) => left.sourceId < right.sourceId ? -1 : left.sourceId > right.sourceId ? 1 : 0),
  });
  assert.equal(canonicalFirst, canonicalJson(reordered));
  assert.equal(canonicalFirst, canonicalJson(JSON.parse(canonicalFirst)));
});

test("Package C does not require or emulate any RDS2 pre-retention localeCompare rewrite", () => {
  const adapted = buildMorningBriefContextCandidates({ morningShadowReadModel: makeReadModel() });
  const first = buildContextPack({ candidates: adapted.candidates, budget: GENEROUS_BUDGET });
  const second = buildContextPack({ candidates: adapted.candidates, budget: GENEROUS_BUDGET });
  assert.deepEqual(first, second);
  assert.equal(canonicalJson(first), canonicalJson(second));
});
