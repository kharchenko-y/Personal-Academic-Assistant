import { canonicalJson } from "../canonical.js";
import {
  MORNING_BRIEF_CONTEXT_CANDIDATES_VERSION,
  buildMorningBriefContextCandidates,
} from "../context/morning-brief-context-candidates.js";
import {
  CONTEXT_PACK_VERSION,
  buildContextPack,
} from "../context/context-pack.js";
import { buildMorningBriefSourceHealthDiagnostics } from "../diagnostics/morning-brief-source-health-adapter.js";

export const MORNING_BRIEF_REASONING_PROJECTION_VERSION = "morning-brief-reasoning-projection-v1";

export const MORNING_BRIEF_REASONING_PROJECTION_LIMITS = Object.freeze({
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

const READ_MODEL_VERSION = "morning-shadow-read-model-v5";
const BRIEF_VERSION = "morning-shadow-v5";
const SOURCE_HEALTH_VERSION = "morning-source-health-v1";
const SOURCE_HEALTH_ADAPTER_VERSION = "morning-brief-source-health-adapter-v1";
const SOURCE_HEALTH_DIAGNOSTICS_VERSION = "source-health-diagnostics-v1";
const EVIDENCE_SAFETY_DOMAIN_VERSION = "morning-brief-evidence-safety-limitation-code-domain-v1";
const SOURCE_HEALTH_REASON_DOMAIN_VERSION = "morning-brief-source-health-upstream-reason-domain-v1";

const CANDIDATE_PRIORITIES = Object.freeze({
  "morning.conflicts": 100,
  "morning.limitations": 95,
  "morning.urgent_items": 90,
  "morning.next_actions": 85,
  "morning.cross_source_academic": 80,
  "morning.calendar_schedule": 75,
  "morning.manual_commitments": 70,
  "morning.announcements": 60,
  "morning.summary": 50,
  "morning.calendar_reference_schedule": 40,
  "morning.signals": 30,
});
const EVIDENCE_IDS = Object.freeze(Object.keys(CANDIDATE_PRIORITIES));
const SOURCE_IDS = Object.freeze(["calendar", "gmail", "manual", "moodle"]);
const SOURCE_ID_SET = new Set(SOURCE_IDS);
const CONTEXT_PACK_EXCLUSION_REASONS = new Set([
  "budget_item_limit",
  "candidate_exceeds_byte_budget",
  "remaining_byte_budget_insufficient",
]);
const KNOWLEDGE_STATES = new Set(["KNOWN", "UNKNOWN"]);
const FRESHNESS_STATES = new Set(["FRESH", "STALE", "EXPIRED", "UNKNOWN"]);
const COVERAGE_STATES = new Set(["COMPLETE", "PARTIAL", "UNKNOWN"]);

const EVIDENCE_SAFETY_DOMAINS = Object.freeze({
  "morning.limitations": Object.freeze({
    path: "content.items[*].code",
    values: new Set([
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
    ]),
  }),
  "morning.cross_source_academic": Object.freeze({
    path: "content.limitationCodes[*]",
    values: new Set([
      "calendar_correlation_uses_retained_state",
      "manual_correlation_source_not_verified",
    ]),
  }),
});

const SOURCE_HEALTH_REASON_DOMAINS = Object.freeze({
  moodle: Object.freeze({
    status: new Set(["fresh_verified", "stale_verified", "incomplete", "uninitialized"]),
    limitations: new Set([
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
    status: new Set(["fresh_verified", "stale_verified", "incomplete", "uninitialized", "not_connected"]),
    limitations: new Set([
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
    status: new Set(["fresh_verified", "stale_verified", "incomplete", "uninitialized", "not_connected"]),
    limitations: new Set([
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
    status: new Set(["fresh_verified", "stale_verified", "incomplete", "uninitialized", "not_connected"]),
    limitations: new Set([
      "manual_commitments_uninitialized",
      "manual_commitments_stale",
      "verified_state_stale",
      "source_uninitialized",
      "source_not_connected",
    ]),
  }),
});

const AUTHORITY_BOUNDARY = Object.freeze({
  sourceOfTruth: false,
  payloadBudgetAuthority: CONTEXT_PACK_VERSION,
  payloadSelectionAllowed: false,
  excludedPayloadReintroductionAllowed: false,
  providerCallsAllowed: false,
  worldStateAccessAllowed: false,
  worldStateMutationAllowed: false,
  candidateMutationAllowed: false,
  contextPackMutationAllowed: false,
  healthMutationAllowed: false,
  freshnessMutationAllowed: false,
  coverageMutationAllowed: false,
  trustMutationAllowed: false,
  authorityMutationAllowed: false,
  absenceAuthorityMutationAllowed: false,
  absenceProofWithoutExplicitAuthorityAllowed: false,
  semanticDeduplicationAllowed: false,
  conflictResolutionAllowed: false,
  llmCallsAllowed: false,
  livePromptCreationAllowed: false,
  notificationAllowed: false,
  schedulingAllowed: false,
  externalWritesAllowed: false,
});

// This is a Projection-side guard over the already-authorized trusted/materialized
// Morning object. It is deliberately separate from both Package-A producer bounds
// and the final Projection output ceilings below.
const SNAPSHOT_PREFLIGHT_LIMITS = Object.freeze({
  maxDepth: 64,
  maxVisitedNodes: 262_144,
  maxObjectKeys: 256,
  maxArrayLength: 2_048,
  maxStringUtf8Bytes: 16_384,
  maxKeyUtf8Bytes: 1_024,
  maxStructuralCost: 16_777_216,
});

export class MorningBriefReasoningProjectionError extends Error {
  constructor(message, code = "morning_brief_reasoning_projection_error", details = null) {
    super(message);
    this.name = "MorningBriefReasoningProjectionError";
    this.code = code;
    this.details = details === null ? null : Object.freeze({ ...details });
  }
}

export function buildMorningBriefReasoningProjection({ morningShadowReadModel, payloadBudget } = {}) {
  const model = requirePlainObject(morningShadowReadModel, "morningShadowReadModel");

  preflightProjectionReachableSnapshot(model);
  validateSnapshotIntegrity(model);
  validateRawSourceHealthDomains(model.sourceHealth);

  const adaptedCandidates = runCanonicalStage(
    "morning_brief_reasoning_candidate_adapter_failed",
    () => buildMorningBriefContextCandidates({ morningShadowReadModel: model }),
  );
  validateCandidateEnvelope(adaptedCandidates, model.generatedAtUnix);
  validateEvidenceSafetyDomains(adaptedCandidates.candidates);

  const adaptedHealth = runCanonicalStage(
    "morning_brief_reasoning_source_health_adapter_failed",
    () => buildMorningBriefSourceHealthDiagnostics({ sourceHealth: model.sourceHealth }),
  );
  validateSourceHealthEnvelope(adaptedHealth, model.generatedAtUnix);

  // The only payload-selection invocation in this module. No retry, rebudget,
  // fallback selector, or Assembly call is permitted.
  const contextPack = runCanonicalStage(
    "morning_brief_reasoning_context_pack_failed",
    () => buildContextPack({ candidates: adaptedCandidates.candidates, budget: payloadBudget }),
  );
  validateContextPackCorrelation({
    contextPack,
    candidates: adaptedCandidates.candidates,
    payloadBudget,
  });

  const candidateById = new Map(adaptedCandidates.candidates.map((candidate) => [candidate.id, candidate]));
  const evidence = buildEvidenceRecords({ contextPack, candidateById });
  const sources = buildSourceRecords(adaptedHealth.diagnostics);

  const projection = {
    version: MORNING_BRIEF_REASONING_PROJECTION_VERSION,
    generatedAtUnix: model.generatedAtUnix,
    sources,
    evidence,
    authorityBoundary: AUTHORITY_BOUNDARY,
  };

  validateProjectionIdentityCollections(evidence);
  assertProjectionResourceBounds(projection);
  return deepFreeze(projection);
}

function runCanonicalStage(code, operation) {
  try {
    return operation();
  } catch (error) {
    if (error instanceof MorningBriefReasoningProjectionError) throw error;
    fail(code);
  }
}

function preflightProjectionReachableSnapshot(model) {
  const morning = requirePlainObject(model.morning, "morningShadowReadModel.morning");
  const sourceHealth = requirePlainObject(model.sourceHealth, "morningShadowReadModel.sourceHealth");
  preflightJsonLike(
    { morning, sourceHealth },
    "morningShadowReadModel.projectionReachable",
    SNAPSHOT_PREFLIGHT_LIMITS,
  );
}

function validateSnapshotIntegrity(model) {
  if (model.version !== READ_MODEL_VERSION) fail("unsupported_morning_shadow_read_model_version");
  if (!Number.isSafeInteger(model.generatedAtUnix) || model.generatedAtUnix < 0) {
    fail("invalid_morning_brief_reasoning_snapshot");
  }

  const morning = requirePlainObject(model.morning, "morningShadowReadModel.morning");
  if (morning.version !== BRIEF_VERSION) fail("unsupported_morning_shadow_brief_version");
  if (morning.generatedAtUnix !== model.generatedAtUnix) fail("inconsistent_morning_brief_reasoning_snapshot");

  const sourceHealth = requirePlainObject(model.sourceHealth, "morningShadowReadModel.sourceHealth");
  if (sourceHealth.version !== SOURCE_HEALTH_VERSION) fail("unsupported_morning_source_health_version");
  if (sourceHealth.generatedAtUnix !== model.generatedAtUnix) fail("inconsistent_morning_brief_reasoning_snapshot");
  if (morning.sourceHealthVersion !== sourceHealth.version) fail("inconsistent_morning_brief_reasoning_snapshot");

  const mirror = requirePlainObject(morning.sourceHealth, "morningShadowReadModel.morning.sourceHealth");
  const canonicalSources = requirePlainObject(sourceHealth.sources, "morningShadowReadModel.sourceHealth.sources");
  if (canonicalJson(mirror) !== canonicalJson(canonicalSources)) fail("inconsistent_morning_brief_reasoning_snapshot");
}

function validateCandidateEnvelope(adapted, generatedAtUnix) {
  if (!isPlainObject(adapted)
    || adapted.version !== MORNING_BRIEF_CONTEXT_CANDIDATES_VERSION
    || adapted.generatedAtUnix !== generatedAtUnix
    || adapted.sourceReadModelVersion !== READ_MODEL_VERSION
    || adapted.sourceBriefVersion !== BRIEF_VERSION
    || !Array.isArray(adapted.candidates)
    || adapted.candidates.length !== EVIDENCE_IDS.length) {
    fail("inconsistent_morning_brief_reasoning_candidates");
  }

  const seen = new Set();
  for (const candidate of adapted.candidates) {
    if (!isPlainObject(candidate)
      || typeof candidate.id !== "string"
      || candidate.kind !== candidate.id
      || !Object.hasOwn(CANDIDATE_PRIORITIES, candidate.id)
      || candidate.selectionPriority !== CANDIDATE_PRIORITIES[candidate.id]
      || seen.has(candidate.id)) {
      fail("inconsistent_morning_brief_reasoning_candidates");
    }
    validateCandidateEpistemicShape(candidate);
    validateCandidateProvenance(candidate);
    validateCandidateConflicts(candidate);
    seen.add(candidate.id);
  }
  for (const evidenceId of EVIDENCE_IDS) {
    if (!seen.has(evidenceId)) fail("inconsistent_morning_brief_reasoning_candidates");
  }
}

function validateCandidateEpistemicShape(candidate) {
  if (!isPlainObject(candidate.state)
    || !KNOWLEDGE_STATES.has(candidate.state.knowledge)
    || !FRESHNESS_STATES.has(candidate.state.freshness)
    || !COVERAGE_STATES.has(candidate.state.coverage)
    || candidate.trust !== "preserve_upstream_no_new_trust"
    || candidate.authority !== "preserve_upstream_no_new_authority") {
    fail("invalid_morning_brief_reasoning_candidate_state");
  }
}

function validateCandidateProvenance(candidate) {
  if (!Array.isArray(candidate.provenance) || candidate.provenance.length !== 1) {
    fail("invalid_morning_brief_reasoning_provenance");
  }
  const seen = new Set();
  for (const entry of candidate.provenance) {
    if (!isPlainObject(entry)
      || typeof entry.source !== "string"
      || !(entry.section === null || typeof entry.section === "string")) {
      fail("invalid_morning_brief_reasoning_provenance");
    }
    const identity = `${entry.source}\u0000${entry.section ?? ""}`;
    if (seen.has(identity)) fail("duplicate_morning_brief_reasoning_provenance");
    seen.add(identity);
  }
}

function validateCandidateConflicts(candidate) {
  if (!Array.isArray(candidate.conflicts) || candidate.conflicts.length > 24) {
    fail("invalid_morning_brief_reasoning_conflicts");
  }
  const seen = new Set();
  for (const conflict of candidate.conflicts) {
    if (!isPlainObject(conflict) || typeof conflict.id !== "string" || conflict.id.length === 0) {
      fail("invalid_morning_brief_reasoning_conflicts");
    }
    if (seen.has(conflict.id)) fail("duplicate_morning_brief_reasoning_conflict_id");
    seen.add(conflict.id);
  }
}

function validateEvidenceSafetyDomains(candidates) {
  for (const candidate of candidates) {
    if (candidate.id === "morning.limitations") {
      const content = requirePlainObject(candidate.content, "candidate.content");
      if (!Array.isArray(content.items)) fail("invalid_evidence_safety_domain");
      for (const item of content.items) {
        if (!isPlainObject(item) || !evidenceSafetyTupleAccepted({
          domainVersion: EVIDENCE_SAFETY_DOMAIN_VERSION,
          candidateFamily: candidate.id,
          contentPath: "content.items[*].code",
          value: item.code,
        })) fail("unsupported_evidence_safety_code");
      }
      continue;
    }

    if (candidate.id === "morning.cross_source_academic") {
      const content = requirePlainObject(candidate.content, "candidate.content");
      const codes = content.available === false ? [] : content.limitationCodes;
      if (!Array.isArray(codes)) fail("invalid_evidence_safety_domain");
      for (const code of codes) {
        if (!evidenceSafetyTupleAccepted({
          domainVersion: EVIDENCE_SAFETY_DOMAIN_VERSION,
          candidateFamily: candidate.id,
          contentPath: "content.limitationCodes[*]",
          value: code,
        })) fail("unsupported_evidence_safety_code");
      }
    }
  }
}

function evidenceSafetyTupleAccepted({ domainVersion, candidateFamily, contentPath, value }) {
  if (domainVersion !== EVIDENCE_SAFETY_DOMAIN_VERSION) return false;
  const domain = EVIDENCE_SAFETY_DOMAINS[candidateFamily];
  return domain !== undefined
    && domain.path === contentPath
    && typeof value === "string"
    && domain.values.has(value);
}

function validateRawSourceHealthDomains(sourceHealth) {
  const sources = requirePlainObject(sourceHealth.sources, "morningShadowReadModel.sourceHealth.sources");
  const keys = Object.keys(sources).sort(binaryCompare);
  if (keys.length !== SOURCE_IDS.length || keys.some((key, index) => key !== SOURCE_IDS[index])) {
    fail("invalid_source_health_reason_domain");
  }

  for (const sourceId of SOURCE_IDS) {
    const record = requirePlainObject(sources[sourceId], `morningShadowReadModel.sourceHealth.sources.${sourceId}`);
    if (record.sourceId !== sourceId) fail("invalid_source_health_reason_domain");
    if (!sourceHealthReasonTupleAccepted({
      domainVersion: SOURCE_HEALTH_REASON_DOMAIN_VERSION,
      sourceId,
      originPath: canonicalSourceHealthOriginPath(sourceId, "status"),
      rawValue: record.status,
    })) fail("unsupported_source_health_upstream_reason");
    if (!Array.isArray(record.limitations)) fail("invalid_source_health_reason_domain");
    for (const rawValue of record.limitations) {
      if (!sourceHealthReasonTupleAccepted({
        domainVersion: SOURCE_HEALTH_REASON_DOMAIN_VERSION,
        sourceId,
        originPath: canonicalSourceHealthOriginPath(sourceId, "limitations"),
        rawValue,
      })) fail("unsupported_source_health_upstream_reason");
    }
  }
}

function canonicalSourceHealthOriginPath(sourceId, family) {
  if (!SOURCE_ID_SET.has(sourceId)) fail("invalid_source_health_reason_domain");
  if (family === "status") return `morningShadowReadModel.sourceHealth.sources.${sourceId}.status`;
  if (family === "limitations") return `morningShadowReadModel.sourceHealth.sources.${sourceId}.limitations[*]`;
  fail("invalid_source_health_reason_domain");
}

function sourceHealthReasonTupleAccepted({ domainVersion, sourceId, originPath, rawValue }) {
  if (domainVersion !== SOURCE_HEALTH_REASON_DOMAIN_VERSION || !SOURCE_ID_SET.has(sourceId)) return false;
  const domain = SOURCE_HEALTH_REASON_DOMAINS[sourceId];
  if (originPath === canonicalSourceHealthOriginPath(sourceId, "status")) {
    return typeof rawValue === "string" && domain.status.has(rawValue);
  }
  if (originPath === canonicalSourceHealthOriginPath(sourceId, "limitations")) {
    return typeof rawValue === "string" && domain.limitations.has(rawValue);
  }
  return false;
}

function validateSourceHealthEnvelope(adaptedHealth, generatedAtUnix) {
  if (!isPlainObject(adaptedHealth)
    || adaptedHealth.version !== SOURCE_HEALTH_ADAPTER_VERSION
    || adaptedHealth.sourceHealthVersion !== SOURCE_HEALTH_VERSION
    || adaptedHealth.generatedAtUnix !== generatedAtUnix
    || !isPlainObject(adaptedHealth.diagnostics)) {
    fail("inconsistent_morning_brief_reasoning_source_health");
  }

  const keys = Object.keys(adaptedHealth.diagnostics).sort(binaryCompare);
  if (keys.length !== SOURCE_IDS.length || keys.some((key, index) => key !== SOURCE_IDS[index])) {
    fail("inconsistent_morning_brief_reasoning_source_health");
  }

  for (const sourceId of SOURCE_IDS) {
    const diagnostic = adaptedHealth.diagnostics[sourceId];
    if (!isPlainObject(diagnostic)
      || diagnostic.version !== SOURCE_HEALTH_DIAGNOSTICS_VERSION
      || diagnostic.source !== sourceId
      || diagnostic.evaluatedAtUnix !== generatedAtUnix) {
      fail("inconsistent_morning_brief_reasoning_source_health");
    }
    validateProjectedDiagnosticCodes(sourceId, diagnostic);
  }
}

function validateProjectedDiagnosticCodes(sourceId, diagnostic) {
  const raw = SOURCE_HEALTH_REASON_DOMAINS[sourceId];
  const admittedUpstream = new Set([
    ...[...raw.status].map((value) => `upstream_reason:${value}`),
    ...[...raw.limitations].map((value) => `upstream_reason:${value}`),
  ]);
  const arrays = [diagnostic.reasons, diagnostic.warnings, diagnostic.unknowns, diagnostic.notProven];
  for (const entries of arrays) {
    if (!Array.isArray(entries)) fail("invalid_source_health_diagnostic_codes");
    for (const entry of entries) {
      if (!isPlainObject(entry) || typeof entry.code !== "string") fail("invalid_source_health_diagnostic_codes");
      if (entry.code.startsWith("upstream_reason:") && !admittedUpstream.has(entry.code)) {
        fail("unsupported_source_health_upstream_reason");
      }
      if (entry.code.startsWith("failure_code:")) fail("unsupported_source_health_failure_code");
    }
  }
}

function validateContextPackCorrelation({ contextPack, candidates, payloadBudget }) {
  if (!isPlainObject(contextPack) || contextPack.version !== CONTEXT_PACK_VERSION) fail("inconsistent_context_pack_result");
  if (!isPlainObject(contextPack.budget)
    || !isPlainObject(contextPack.usage)
    || contextPack.budget.maxItems !== payloadBudget?.maxItems
    || contextPack.budget.maxContextBytes !== payloadBudget?.maxContextBytes) {
    fail("inconsistent_context_pack_result");
  }
  if (!Array.isArray(contextPack.included) || !Array.isArray(contextPack.excluded)) {
    fail("inconsistent_context_pack_result");
  }

  const candidateById = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const decisions = new Map();
  let includedBytes = 0;

  for (const entry of contextPack.included) {
    if (!isPlainObject(entry) || !isPlainObject(entry.candidate) || !isPlainObject(entry.inclusion)) {
      fail("inconsistent_context_pack_result");
    }
    const source = candidateById.get(entry.candidate.id);
    if (!source || decisions.has(entry.candidate.id)) fail("inconsistent_context_pack_partition");
    if (canonicalJson(entry.candidate) !== canonicalJson(source)) fail("inconsistent_context_pack_candidate");
    const bytes = canonicalUtf8Bytes(source);
    if (entry.inclusion.reason !== "selected_by_priority_within_budget"
      || entry.inclusion.selectionPriority !== source.selectionPriority
      || entry.inclusion.contextBytes !== bytes) fail("inconsistent_context_pack_accounting");
    includedBytes += bytes;
    decisions.set(source.id, { state: "included", entry });
  }

  for (const exclusion of contextPack.excluded) {
    if (!isPlainObject(exclusion) || typeof exclusion.candidateId !== "string") fail("inconsistent_context_pack_result");
    const source = candidateById.get(exclusion.candidateId);
    if (!source || decisions.has(exclusion.candidateId)) fail("inconsistent_context_pack_partition");
    const bytes = canonicalUtf8Bytes(source);
    if (!CONTEXT_PACK_EXCLUSION_REASONS.has(exclusion.reason)
      || exclusion.selectionPriority !== source.selectionPriority
      || exclusion.candidateContextBytes !== bytes
      || !Number.isSafeInteger(exclusion.usedContextBytesAtDecision)
      || exclusion.usedContextBytesAtDecision < 0
      || !isPlainObject(exclusion.state)
      || canonicalJson(exclusion.state) !== canonicalJson(source.state)
      || !Array.isArray(exclusion.conflictIds)
      || canonicalJson(exclusion.conflictIds) !== canonicalJson(source.conflicts.map((conflict) => conflict.id))) {
      fail("inconsistent_context_pack_accounting");
    }
    decisions.set(exclusion.candidateId, { state: "excluded", exclusion });
  }

  if (decisions.size !== candidates.length) fail("inconsistent_context_pack_partition");
  for (const candidate of candidates) if (!decisions.has(candidate.id)) fail("inconsistent_context_pack_partition");

  if (contextPack.usage.includedItems !== contextPack.included.length
    || contextPack.usage.excludedItems !== contextPack.excluded.length
    || contextPack.usage.contextBytes !== includedBytes
    || contextPack.usage.remainingContextBytes !== contextPack.budget.maxContextBytes - includedBytes) {
    fail("inconsistent_context_pack_accounting");
  }

  const ordered = [...candidates].sort(compareContextPackCandidates);
  let usedBytes = 0;
  for (const candidate of ordered) {
    const decision = decisions.get(candidate.id);
    if (decision.state === "included") usedBytes += canonicalUtf8Bytes(candidate);
    else if (decision.exclusion.usedContextBytesAtDecision !== usedBytes) fail("inconsistent_context_pack_accounting");
  }
}

function buildEvidenceRecords({ contextPack, candidateById }) {
  const records = [];
  for (const included of contextPack.included) {
    const candidate = candidateById.get(included.candidate.id);
    records.push(buildEvidenceRecord({
      candidate,
      selection: {
        state: "included",
        reason: included.inclusion.reason,
        selectionPriority: included.inclusion.selectionPriority,
        candidateContextBytes: included.inclusion.contextBytes,
      },
      included: true,
    }));
  }
  for (const exclusion of contextPack.excluded) {
    const candidate = candidateById.get(exclusion.candidateId);
    records.push(buildEvidenceRecord({
      candidate,
      selection: {
        state: "excluded",
        reason: exclusion.reason,
        selectionPriority: exclusion.selectionPriority,
        candidateContextBytes: exclusion.candidateContextBytes,
        usedContextBytesAtDecision: exclusion.usedContextBytesAtDecision,
      },
      included: false,
    }));
  }
  records.sort((left, right) => binaryCompare(left.evidenceId, right.evidenceId));
  return records;
}

function buildEvidenceRecord({ candidate, selection, included }) {
  const record = {
    evidenceId: candidate.id,
    kind: candidate.kind,
    selection,
    epistemic: {
      knowledge: candidate.state.knowledge,
      freshness: candidate.state.freshness,
      coverage: candidate.state.coverage,
      emptiness: deriveEmptiness(candidate),
      absence: "NOT_PROVEN",
    },
    trust: candidate.trust,
    authority: candidate.authority,
    provenance: candidate.provenance.map(({ source, section = null }) => ({ source, section })),
    conflictRefs: candidate.conflicts.map((conflict) => ({ evidenceId: candidate.id, conflictId: conflict.id })),
    safetyLimitationCodes: collectSafetyLimitationCodes(candidate),
  };
  if (included) {
    record.payload = {
      content: candidate.content,
      conflicts: candidate.conflicts,
    };
  } else {
    record.payload = null;
    record.payloadState = "WITHHELD_BY_CONTEXT_PACK";
  }
  return record;
}

function collectSafetyLimitationCodes(candidate) {
  if (candidate.id === "morning.limitations") return candidate.content.items.map((item) => item.code);
  if (candidate.id === "morning.cross_source_academic") {
    return candidate.content.available === false ? [] : [...candidate.content.limitationCodes];
  }
  return [];
}

function deriveEmptiness(candidate) {
  if (["morning.cross_source_academic", "morning.summary", "morning.signals"].includes(candidate.id)) {
    return "NOT_APPLICABLE";
  }
  if (candidate.state.knowledge === "UNKNOWN") return "UNKNOWN";
  if (candidate.state.knowledge !== "KNOWN") fail("invalid_evidence_knowledge_state");

  const content = requirePlainObject(candidate.content, "candidate.content");
  let total;
  if (["morning.conflicts", "morning.limitations", "morning.urgent_items", "morning.next_actions", "morning.announcements"].includes(candidate.id)) {
    total = requiredCount(content.total);
    validateRetainedCollectionAgainstTotal(candidate, total);
  } else if (["morning.calendar_schedule", "morning.calendar_reference_schedule"].includes(candidate.id)) {
    const totalTimed = requiredCount(content.totalTimed);
    const totalAllDay = requiredCount(content.totalAllDay);
    if (!Array.isArray(content.timed) || !Array.isArray(content.allDay)
      || totalTimed < content.timed.length || totalAllDay < content.allDay.length) fail("contradictory_evidence_emptiness");
    total = safeAdd(totalTimed, totalAllDay);
  } else if (candidate.id === "morning.manual_commitments") {
    const totalRequired = requiredCount(content.totalRequired);
    const totalOptional = requiredCount(content.totalOptional);
    const totalUnknown = requiredCount(content.totalUnknownObligation);
    if (totalRequired < retainedManualItems(content.required)
      || totalOptional < retainedManualItems(content.optional)
      || totalUnknown < retainedManualItems(content.unknownObligation)) {
      fail("contradictory_evidence_emptiness");
    }
    total = safeAdd(safeAdd(totalRequired, totalOptional), totalUnknown);
  } else fail("unsupported_evidence_family");
  return total === 0 ? "EXPLICIT_EMPTY" : "NON_EMPTY";
}

function validateRetainedCollectionAgainstTotal(candidate, total) {
  let retained = 0;
  if (candidate.id === "morning.limitations") {
    if (!Array.isArray(candidate.content.items)) fail("contradictory_evidence_emptiness");
    retained = candidate.content.items.length;
  } else if (candidate.id === "morning.conflicts") {
    retained = candidate.conflicts.length;
  } else {
    if (!Array.isArray(candidate.content.items)) fail("contradictory_evidence_emptiness");
    retained = candidate.content.items.length;
  }
  if (total < retained) fail("contradictory_evidence_emptiness");
}

function retainedManualItems(value) {
  if (!isPlainObject(value) || !Array.isArray(value.items)) fail("contradictory_evidence_emptiness");
  return value.items.length;
}

function buildSourceRecords(diagnostics) {
  return SOURCE_IDS.map((sourceId) => {
    const diagnostic = diagnostics[sourceId];
    return {
      sourceId,
      scope: diagnostic.scope,
      health: diagnostic.health,
      freshness: diagnostic.freshness,
      coverage: diagnostic.coverage,
      absenceAuthority: diagnostic.absenceAuthority,
      lastSuccessfulObservation: diagnostic.lastSuccessfulObservation,
      lastRefreshAttempt: diagnostic.lastRefreshAttempt,
      refreshOutcome: diagnostic.refreshOutcome,
      observationCount: diagnostic.observationCount,
      reasonCodes: diagnosticCodes(diagnostic.reasons),
      warningCodes: diagnosticCodes(diagnostic.warnings),
      unknownCodes: diagnosticCodes(diagnostic.unknowns),
      notProvenCodes: diagnosticCodes(diagnostic.notProven),
      evidenceRefs: copyStringArray(diagnostic.evidenceRefs, "invalid_source_health_evidence_refs"),
    };
  });
}

function diagnosticCodes(entries) {
  if (!Array.isArray(entries)) fail("invalid_source_health_diagnostic_codes");
  const values = entries.map((entry) => {
    if (!isPlainObject(entry) || typeof entry.code !== "string") fail("invalid_source_health_diagnostic_codes");
    return entry.code;
  });
  assertNoDuplicates(values, "duplicate_source_health_diagnostic_code");
  return [...values];
}

function copyStringArray(values, code) {
  if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) fail(code);
  assertNoDuplicates(values, code);
  return [...values];
}

function validateProjectionIdentityCollections(evidence) {
  const evidenceIds = new Set();
  const scopedConflicts = new Set();
  for (const item of evidence) {
    if (evidenceIds.has(item.evidenceId)) fail("duplicate_projection_evidence_id");
    evidenceIds.add(item.evidenceId);

    const provenanceIds = new Set();
    for (const provenance of item.provenance) {
      const identity = `${provenance.source}\u0000${provenance.section ?? ""}`;
      if (provenanceIds.has(identity)) fail("duplicate_projection_provenance");
      provenanceIds.add(identity);
    }

    for (const conflictRef of item.conflictRefs) {
      if (conflictRef.evidenceId !== item.evidenceId) fail("invalid_projection_conflict_ref");
      const identity = `${conflictRef.evidenceId}\u0000${conflictRef.conflictId}`;
      if (scopedConflicts.has(identity)) fail("duplicate_projection_conflict_ref");
      scopedConflicts.add(identity);
    }
  }
}

function assertProjectionResourceBounds(projection) {
  const metadata = {
    ...projection,
    evidence: projection.evidence.map((item) => ({ ...item, payload: null })),
  };
  assertJsonBounds(metadata, {
    maxCanonicalUtf8Bytes: MORNING_BRIEF_REASONING_PROJECTION_LIMITS.maxMetadataCanonicalUtf8Bytes,
    maxDepth: MORNING_BRIEF_REASONING_PROJECTION_LIMITS.maxMetadataDepth,
    maxVisitedNodes: MORNING_BRIEF_REASONING_PROJECTION_LIMITS.maxMetadataVisitedNodes,
    maxObjectKeys: MORNING_BRIEF_REASONING_PROJECTION_LIMITS.maxMetadataObjectKeys,
    maxArrayLength: MORNING_BRIEF_REASONING_PROJECTION_LIMITS.maxMetadataArrayLength,
    maxStringUtf8Bytes: MORNING_BRIEF_REASONING_PROJECTION_LIMITS.maxMetadataStringUtf8Bytes,
    maxKeyUtf8Bytes: MORNING_BRIEF_REASONING_PROJECTION_LIMITS.maxKeyUtf8Bytes,
    maxStructuralCost: MORNING_BRIEF_REASONING_PROJECTION_LIMITS.maxMetadataStructuralCost,
  }, "metadata");
  assertJsonBounds(projection, {
    maxCanonicalUtf8Bytes: MORNING_BRIEF_REASONING_PROJECTION_LIMITS.maxProjectionCanonicalUtf8Bytes,
    maxDepth: MORNING_BRIEF_REASONING_PROJECTION_LIMITS.maxDepth,
    maxVisitedNodes: MORNING_BRIEF_REASONING_PROJECTION_LIMITS.maxVisitedNodes,
    maxObjectKeys: MORNING_BRIEF_REASONING_PROJECTION_LIMITS.maxObjectKeys,
    maxArrayLength: MORNING_BRIEF_REASONING_PROJECTION_LIMITS.maxArrayLength,
    maxStringUtf8Bytes: MORNING_BRIEF_REASONING_PROJECTION_LIMITS.maxStringUtf8Bytes,
    maxKeyUtf8Bytes: MORNING_BRIEF_REASONING_PROJECTION_LIMITS.maxKeyUtf8Bytes,
    maxStructuralCost: MORNING_BRIEF_REASONING_PROJECTION_LIMITS.maxStructuralCost,
  }, "projection");
}

function assertJsonBounds(value, limits, scope) {
  measureJsonStructure(value, limits, scope);
  const bytes = Buffer.byteLength(canonicalJson(value), "utf8");
  if (bytes > limits.maxCanonicalUtf8Bytes) resourceFail(scope, "canonical_utf8_bytes", limits.maxCanonicalUtf8Bytes, bytes);
}

function measureJsonStructure(root, limits, scope) {
  const stack = [{ value: root, depth: 0 }];
  const active = new WeakSet();
  let visitedNodes = 0;
  let structuralCost = 0;

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame.exit) {
      active.delete(frame.value);
      continue;
    }
    const { value, depth } = frame;
    if (depth > limits.maxDepth) resourceFail(scope, "depth", limits.maxDepth, depth);
    visitedNodes += 1;
    if (visitedNodes > limits.maxVisitedNodes) resourceFail(scope, "visited_nodes", limits.maxVisitedNodes, visitedNodes);
    structuralCost = boundedCost(structuralCost, 1, limits, scope);

    if (value === null || typeof value === "boolean") continue;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) fail("invalid_projection_json_value");
      continue;
    }
    if (typeof value === "string") {
      const bytes = Buffer.byteLength(value, "utf8");
      if (bytes > limits.maxStringUtf8Bytes) resourceFail(scope, "string_utf8_bytes", limits.maxStringUtf8Bytes, bytes);
      structuralCost = boundedCost(structuralCost, bytes, limits, scope);
      continue;
    }
    if (typeof value !== "object" || (!Array.isArray(value) && !isPlainObject(value))) fail("invalid_projection_json_value");
    if (active.has(value)) fail("projection_cycle_detected");
    active.add(value);
    stack.push({ value, exit: true });

    if (Array.isArray(value)) {
      if (value.length > limits.maxArrayLength) resourceFail(scope, "array_length", limits.maxArrayLength, value.length);
      structuralCost = boundedCost(structuralCost, value.length, limits, scope);
      for (let index = value.length - 1; index >= 0; index -= 1) stack.push({ value: value[index], depth: depth + 1 });
      continue;
    }

    const keys = Object.keys(value);
    if (keys.length > limits.maxObjectKeys) resourceFail(scope, "object_keys", limits.maxObjectKeys, keys.length);
    structuralCost = boundedCost(structuralCost, keys.length, limits, scope);
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      const key = keys[index];
      const keyBytes = Buffer.byteLength(key, "utf8");
      if (keyBytes > limits.maxKeyUtf8Bytes) resourceFail(scope, "key_utf8_bytes", limits.maxKeyUtf8Bytes, keyBytes);
      structuralCost = boundedCost(structuralCost, keyBytes, limits, scope);
      stack.push({ value: value[key], depth: depth + 1 });
    }
  }
}

function boundedCost(current, increment, limits, scope) {
  const next = current + increment;
  if (next > limits.maxStructuralCost) resourceFail(scope, "structural_cost", limits.maxStructuralCost, next);
  return next;
}

function preflightJsonLike(root, rootPath, limits) {
  const active = new WeakSet();
  const stack = [{ value: root, path: rootPath, depth: 0 }];
  let visitedNodes = 0;
  let structuralCost = 0;

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame.exit) {
      active.delete(frame.value);
      continue;
    }
    const { value, path, depth } = frame;
    if (depth > limits.maxDepth) ingressResourceFail("depth", limits.maxDepth, depth);
    visitedNodes += 1;
    if (visitedNodes > limits.maxVisitedNodes) ingressResourceFail("visited_nodes", limits.maxVisitedNodes, visitedNodes);
    structuralCost += 1;
    if (structuralCost > limits.maxStructuralCost) ingressResourceFail("structural_cost", limits.maxStructuralCost, structuralCost);

    if (value === null || typeof value === "boolean") continue;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) fail("invalid_morning_brief_reasoning_snapshot");
      continue;
    }
    if (typeof value === "string") {
      const bytes = Buffer.byteLength(value, "utf8");
      if (bytes > limits.maxStringUtf8Bytes) ingressResourceFail("string_utf8_bytes", limits.maxStringUtf8Bytes, bytes);
      structuralCost += bytes;
      if (structuralCost > limits.maxStructuralCost) ingressResourceFail("structural_cost", limits.maxStructuralCost, structuralCost);
      continue;
    }
    if (typeof value !== "object" || (!Array.isArray(value) && !isPlainObject(value))) fail("invalid_morning_brief_reasoning_snapshot");
    if (active.has(value)) fail("invalid_morning_brief_reasoning_snapshot");
    active.add(value);
    stack.push({ value, exit: true });

    const ownKeys = Reflect.ownKeys(value);
    if (Array.isArray(value)) {
      if (value.length > limits.maxArrayLength) ingressResourceFail("array_length", limits.maxArrayLength, value.length);
      if (ownKeys.some((key) => typeof key === "symbol" || (key !== "length" && !isCanonicalArrayIndex(key, value.length)))) {
        fail("invalid_morning_brief_reasoning_snapshot");
      }
      structuralCost += value.length;
      if (structuralCost > limits.maxStructuralCost) ingressResourceFail("structural_cost", limits.maxStructuralCost, structuralCost);
      for (let index = value.length - 1; index >= 0; index -= 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) fail("invalid_morning_brief_reasoning_snapshot");
        stack.push({ value: descriptor.value, path: `${path}[${index}]`, depth: depth + 1 });
      }
      continue;
    }

    if (ownKeys.length > limits.maxObjectKeys) ingressResourceFail("object_keys", limits.maxObjectKeys, ownKeys.length);
    structuralCost += ownKeys.length;
    if (structuralCost > limits.maxStructuralCost) ingressResourceFail("structural_cost", limits.maxStructuralCost, structuralCost);
    for (let index = ownKeys.length - 1; index >= 0; index -= 1) {
      const key = ownKeys[index];
      if (typeof key === "symbol") fail("invalid_morning_brief_reasoning_snapshot");
      const keyBytes = Buffer.byteLength(key, "utf8");
      if (keyBytes > limits.maxKeyUtf8Bytes) ingressResourceFail("key_utf8_bytes", limits.maxKeyUtf8Bytes, keyBytes);
      structuralCost += keyBytes;
      if (structuralCost > limits.maxStructuralCost) ingressResourceFail("structural_cost", limits.maxStructuralCost, structuralCost);
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) fail("invalid_morning_brief_reasoning_snapshot");
      stack.push({ value: descriptor.value, path: `${path}.${key}`, depth: depth + 1 });
    }
  }
}

function compareContextPackCandidates(left, right) {
  if (left.selectionPriority !== right.selectionPriority) return right.selectionPriority - left.selectionPriority;
  return binaryCompare(left.id, right.id);
}

function binaryCompare(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function canonicalUtf8Bytes(value) {
  return Buffer.byteLength(canonicalJson(value), "utf8");
}

function requiredCount(value) {
  if (!Number.isSafeInteger(value) || value < 0) fail("contradictory_evidence_emptiness");
  return value;
}

function safeAdd(left, right) {
  const total = left + right;
  if (!Number.isSafeInteger(total)) fail("contradictory_evidence_emptiness");
  return total;
}

function assertNoDuplicates(values, code) {
  const seen = new Set();
  for (const value of values) {
    if (seen.has(value)) fail(code);
    seen.add(value);
  }
}

function requirePlainObject(value, path) {
  if (!isPlainObject(value)) fail("invalid_morning_brief_reasoning_snapshot", { path: boundedPath(path) });
  return value;
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isCanonicalArrayIndex(key, length) {
  if (typeof key !== "string" || !/^(0|[1-9]\d*)$/.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key;
}

function boundedPath(path) {
  if (typeof path !== "string") return null;
  return path.length <= 120 ? path : path.slice(0, 120);
}

function ingressResourceFail(resource, limit, actual) {
  fail("morning_brief_reasoning_snapshot_out_of_bounds", { resource, limit, actual });
}

function resourceFail(scope, resource, limit, actual) {
  fail("morning_brief_reasoning_projection_out_of_bounds", { scope, resource, limit, actual });
}

function fail(code, details = null) {
  const messages = {
    unsupported_morning_shadow_read_model_version: "Unsupported Morning Shadow read-model version",
    unsupported_morning_shadow_brief_version: "Unsupported Morning Shadow brief version",
    unsupported_morning_source_health_version: "Unsupported Morning source-health version",
    invalid_morning_brief_reasoning_snapshot: "Invalid Morning Brief reasoning snapshot",
    inconsistent_morning_brief_reasoning_snapshot: "Morning Brief reasoning snapshot is inconsistent",
    morning_brief_reasoning_snapshot_out_of_bounds: "Morning Brief reasoning snapshot exceeds a bounded preflight resource",
    morning_brief_reasoning_candidate_adapter_failed: "Canonical Morning Brief candidate adaptation failed",
    morning_brief_reasoning_source_health_adapter_failed: "Canonical Morning Brief Source Health adaptation failed",
    morning_brief_reasoning_context_pack_failed: "Canonical ContextPack composition failed",
    inconsistent_morning_brief_reasoning_candidates: "Morning Brief reasoning candidates are inconsistent",
    invalid_morning_brief_reasoning_candidate_state: "Morning Brief reasoning candidate state is invalid",
    invalid_morning_brief_reasoning_provenance: "Morning Brief reasoning provenance is invalid",
    duplicate_morning_brief_reasoning_provenance: "Morning Brief reasoning provenance contains a duplicate identity",
    invalid_morning_brief_reasoning_conflicts: "Morning Brief reasoning conflicts are invalid",
    duplicate_morning_brief_reasoning_conflict_id: "Morning Brief reasoning conflict identity is duplicated",
    invalid_evidence_safety_domain: "Evidence safety-code domain material is invalid",
    unsupported_evidence_safety_code: "Evidence safety-code value is outside the v1 finite domain",
    invalid_source_health_reason_domain: "Source Health upstream-reason domain material is invalid",
    unsupported_source_health_upstream_reason: "Source Health upstream reason is outside the v1 finite domain",
    unsupported_source_health_failure_code: "Source Health failure-code wrapper is outside the v1 finite domain",
    inconsistent_morning_brief_reasoning_source_health: "Morning Brief Source Health diagnostics are inconsistent",
    invalid_source_health_diagnostic_codes: "Source Health diagnostic code material is invalid",
    inconsistent_context_pack_result: "ContextPack result is incompatible with the reasoning projection",
    inconsistent_context_pack_partition: "ContextPack decisions do not form an exact candidate partition",
    inconsistent_context_pack_candidate: "ContextPack included candidate differs from the canonical adapter candidate",
    inconsistent_context_pack_accounting: "ContextPack accounting is inconsistent",
    invalid_evidence_knowledge_state: "Evidence knowledge state is invalid",
    contradictory_evidence_emptiness: "Evidence emptiness metadata contradicts represented candidate content",
    unsupported_evidence_family: "Evidence family is unsupported",
    invalid_source_health_evidence_refs: "Source Health evidence refs are invalid",
    duplicate_source_health_diagnostic_code: "Source Health diagnostic code identity is duplicated",
    duplicate_projection_evidence_id: "Projection evidence identity is duplicated",
    duplicate_projection_provenance: "Projection provenance identity is duplicated",
    invalid_projection_conflict_ref: "Projection conflict ref is invalid",
    duplicate_projection_conflict_ref: "Projection scoped conflict ref is duplicated",
    morning_brief_reasoning_projection_out_of_bounds: "Morning Brief reasoning projection exceeds a hard resource ceiling",
    invalid_projection_json_value: "Projection contains an invalid JSON value",
    projection_cycle_detected: "Projection contains a cycle",
  };
  throw new MorningBriefReasoningProjectionError(messages[code] ?? "Morning Brief reasoning projection failed", code, details);
}

function deepFreeze(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}
