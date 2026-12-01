export const RDS3_REASONING_PROJECTION_FIXTURE_VERSION = "rds3-reasoning-projection-contract-fixture-v1";
export const EVIDENCE_SAFETY_DOMAIN_VERSION = "morning-brief-evidence-safety-limitation-code-domain-v1";
export const SOURCE_HEALTH_REASON_DOMAIN_VERSION = "morning-brief-source-health-upstream-reason-domain-v1";

export const RDS3_EVIDENCE_FAMILIES = Object.freeze([
  "morning.conflicts",
  "morning.limitations",
  "morning.urgent_items",
  "morning.next_actions",
  "morning.cross_source_academic",
  "morning.calendar_schedule",
  "morning.manual_commitments",
  "morning.announcements",
  "morning.summary",
  "morning.calendar_reference_schedule",
  "morning.signals",
]);

export const RDS3_SOURCE_IDS = Object.freeze(["moodle", "gmail", "calendar", "manual"]);

export const RDS3_RESOURCE_LIMITS = Object.freeze({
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

export const RDS3_ACCEPTED_ANALYTICAL_BOUNDS = Object.freeze({
  metadataCanonicalUtf8Bytes: 100_658,
  completeProjectionCanonicalUtf8Bytes: 196_658,
});

export const EVIDENCE_SAFETY_DOMAINS = Object.freeze({
  "morning.limitations": Object.freeze({
    contentPath: "content.items[*].code",
    values: Object.freeze([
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
    contentPath: "content.limitationCodes[*]",
    values: Object.freeze([
      "calendar_correlation_uses_retained_state",
      "manual_correlation_source_not_verified",
    ]),
  }),
});

export const SOURCE_HEALTH_REASON_DOMAINS = Object.freeze({
  moodle: Object.freeze({
    status: Object.freeze(["fresh_verified", "stale_verified", "incomplete", "uninitialized"]),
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
    maxSourceReasons: 8,
    maxReasonCodes: 13,
  }),
  gmail: Object.freeze({
    status: Object.freeze(["fresh_verified", "stale_verified", "incomplete", "uninitialized", "not_connected"]),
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
    maxSourceReasons: 5,
    maxReasonCodes: 10,
  }),
  calendar: Object.freeze({
    status: Object.freeze(["fresh_verified", "stale_verified", "incomplete", "uninitialized", "not_connected"]),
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
    maxSourceReasons: 6,
    maxReasonCodes: 11,
  }),
  manual: Object.freeze({
    status: Object.freeze(["fresh_verified", "stale_verified", "incomplete", "uninitialized", "not_connected"]),
    limitations: Object.freeze([
      "manual_commitments_uninitialized",
      "manual_commitments_stale",
      "verified_state_stale",
      "source_uninitialized",
      "source_not_connected",
    ]),
    maxSourceReasons: 3,
    maxReasonCodes: 8,
  }),
});

export const MATERIALIZATION_FAILURE_CODES = Object.freeze([
  "world_state_encoding_invalid",
  "morning_input_out_of_bounds",
  "morning_scope_contract_violation",
  "morning_scope_row_limit_exceeded",
  "morning_store_scalar_limit_exceeded",
  "morning_payload_json_limit_exceeded",
  "morning_evidence_json_limit_exceeded",
  "morning_checkpoint_json_limit_exceeded",
  "morning_run_stats_json_limit_exceeded",
  "morning_read_bytes_limit_exceeded",
  "morning_json_invalid",
  "morning_json_structure_limit_exceeded",
  "morning_calendar_conflict_limit_exceeded",
  "morning_cross_source_ref_limit_exceeded",
  "morning_read_snapshot_mismatch",
  "morning_read_failed",
]);

export function evidenceSafetyTupleAccepted({ domainVersion, candidateFamily, contentPath, value } = {}) {
  if (domainVersion !== EVIDENCE_SAFETY_DOMAIN_VERSION) return false;
  const domain = EVIDENCE_SAFETY_DOMAINS[candidateFamily];
  return domain !== undefined && domain.contentPath === contentPath && domain.values.includes(value);
}

export function canonicalSourceHealthOriginPath(sourceId, fieldFamily) {
  requireSource(sourceId);
  if (fieldFamily === "status") return `morningShadowReadModel.sourceHealth.sources.${sourceId}.status`;
  if (fieldFamily === "limitations") return `morningShadowReadModel.sourceHealth.sources.${sourceId}.limitations[*]`;
  throw new RangeError("fieldFamily must be status or limitations");
}

export function mirroredMorningSourceHealthPath(sourceId, fieldFamily) {
  requireSource(sourceId);
  if (fieldFamily === "status") return `morningShadowReadModel.morning.sourceHealth.${sourceId}.status`;
  if (fieldFamily === "limitations") return `morningShadowReadModel.morning.sourceHealth.${sourceId}.limitations[*]`;
  throw new RangeError("fieldFamily must be status or limitations");
}

export function legacySourceHealthOriginPath(sourceId, fieldFamily) {
  requireSource(sourceId);
  if (fieldFamily === "status") return `morning.sourceHealth.sources.${sourceId}.status`;
  if (fieldFamily === "limitations") return `morning.sourceHealth.sources.${sourceId}.limitations[*]`;
  throw new RangeError("fieldFamily must be status or limitations");
}

export function sourceHealthReasonTupleAccepted({ domainVersion, sourceId, originPath, rawValue } = {}) {
  if (domainVersion !== SOURCE_HEALTH_REASON_DOMAIN_VERSION || !RDS3_SOURCE_IDS.includes(sourceId)) return false;
  const domain = SOURCE_HEALTH_REASON_DOMAINS[sourceId];
  if (originPath === canonicalSourceHealthOriginPath(sourceId, "status")) return domain.status.includes(rawValue);
  if (originPath === canonicalSourceHealthOriginPath(sourceId, "limitations")) return domain.limitations.includes(rawValue);
  return false;
}

export function boundedMaterializationFailure({ code, stage = "preflight", source = "morning", scope = "enabled_plan", entityType = null, resource = "unknown", limit = null, observedLowerBound = null } = {}) {
  if (!MATERIALIZATION_FAILURE_CODES.includes(code)) throw new RangeError("unsupported materialization failure code");
  const record = {
    version: "morning-shadow-materialization-failure-v1",
    code,
    stage,
    source,
    scope,
    entityType,
    resource,
    limit,
    observedLowerBound,
  };
  for (const value of Object.values(record)) {
    if (typeof value === "string" && Buffer.byteLength(value, "utf8") > 96) {
      throw new RangeError("failure string exceeds 96 UTF-8 bytes");
    }
  }
  if (Buffer.byteLength(JSON.stringify(record), "utf8") > 1_024) throw new RangeError("failure envelope exceeds 1024 bytes");
  return Object.freeze(record);
}

export function calendarConflictGuardWitness(conflictCount) {
  if (!Number.isSafeInteger(conflictCount) || conflictCount < 0) throw new TypeError("conflictCount must be a non-negative safe integer");
  if (conflictCount <= 256) return Object.freeze({ accepted: true, conflictCount, snapshotAvailable: true });
  return Object.freeze({
    accepted: false,
    snapshotAvailable: false,
    failure: boundedMaterializationFailure({
      code: "morning_calendar_conflict_limit_exceeded",
      stage: "derived_preallocation",
      source: "calendar",
      scope: "role_partition",
      resource: "timed_conflicts",
      limit: 256,
      observedLowerBound: 257,
    }),
  });
}

export function candidateFactKeyGuardWitness(kind, retainedRefCount) {
  if (!Number.isSafeInteger(retainedRefCount) || retainedRefCount < 0) throw new TypeError("retainedRefCount must be a non-negative safe integer");
  if (!["calendar_unresolved", "derived_change"].includes(kind)) throw new RangeError("unsupported candidateFactKeys guard kind");
  if (retainedRefCount <= 2_048) return Object.freeze({ accepted: true, retainedRefCount, snapshotAvailable: true });
  return Object.freeze({
    accepted: false,
    snapshotAvailable: false,
    failure: boundedMaterializationFailure({
      code: "morning_cross_source_ref_limit_exceeded",
      stage: "derived_preallocation",
      source: "cross_source",
      scope: kind,
      resource: "candidateFactKeys",
      limit: 2_048,
      observedLowerBound: 2_049,
    }),
  });
}

export function excludedEvidenceProjectionRecord(candidate, exclusion, safetyLimitationCodes = []) {
  const conflictRefs = (candidate.conflicts ?? []).map((conflict) => Object.freeze({
    evidenceId: candidate.id,
    conflictId: conflict.id,
  }));
  return deepFreeze({
    evidenceId: candidate.id,
    kind: candidate.kind,
    selection: {
      state: "excluded",
      reason: exclusion.reason,
      selectionPriority: candidate.selectionPriority,
      candidateContextBytes: exclusion.candidateContextBytes,
    },
    epistemic: {
      knowledge: candidate.state.knowledge,
      emptiness: candidate.state.knowledge === "UNKNOWN" ? "UNKNOWN" : "NOT_APPLICABLE",
      freshness: candidate.state.freshness,
      coverage: candidate.state.coverage,
      absence: "NOT_PROVEN",
    },
    trust: candidate.trust,
    authority: candidate.authority,
    provenance: (candidate.provenance ?? []).map(({ source, section = null }) => Object.freeze({ source, section })),
    conflictRefs,
    safetyLimitationCodes: [...safetyLimitationCodes],
    payload: null,
    payloadState: "WITHHELD_BY_CONTEXT_PACK",
  });
}

export function buildSimultaneousProjectionWitness({ includePayload = false } = {}) {
  const evidence = RDS3_EVIDENCE_FAMILIES.map((evidenceId, index) => {
    const familyDomain = EVIDENCE_SAFETY_DOMAINS[evidenceId];
    const safetyLimitationCodes = familyDomain
      ? Array.from({ length: 24 }, (_, codeIndex) => familyDomain.values[codeIndex % familyDomain.values.length])
      : [];
    const conflictRefs = index < 6
      ? Array.from({ length: 24 }, (_, conflictIndex) => ({ evidenceId, conflictId: `${evidenceId}:${String(conflictIndex).padStart(2, "0")}` }))
      : [];
    return {
      evidenceId,
      kind: "morning_section",
      selection: {
        state: includePayload ? "included" : "excluded",
        reason: includePayload ? "selected_by_priority_within_budget" : "budget_item_limit",
        selectionPriority: 100 - index,
        candidateContextBytes: 8_192,
      },
      epistemic: {
        knowledge: "KNOWN",
        emptiness: ["morning.cross_source_academic", "morning.summary", "morning.signals"].includes(evidenceId) ? "NOT_APPLICABLE" : "NON_EMPTY",
        freshness: "UNKNOWN",
        coverage: "UNKNOWN",
        absence: "NOT_PROVEN",
      },
      trust: "preserve_upstream_no_new_trust",
      authority: "preserve_upstream_no_new_authority",
      provenance: [{ source: "morning-shadow-read-model-v5", section: evidenceId }],
      conflictRefs,
      safetyLimitationCodes,
      payload: includePayload ? { text: "x".repeat(7_000) } : null,
      payloadState: includePayload ? "INCLUDED_BY_CONTEXT_PACK" : "WITHHELD_BY_CONTEXT_PACK",
    };
  });

  const sources = RDS3_SOURCE_IDS.map((sourceId) => {
    const domain = SOURCE_HEALTH_REASON_DOMAINS[sourceId];
    const longest = [...domain.status, ...domain.limitations].sort((a, b) => Buffer.byteLength(b, "utf8") - Buffer.byteLength(a, "utf8"))[0];
    return {
      sourceId,
      health: "unknown",
      freshness: "unknown",
      coverage: "unknown",
      absenceAuthority: false,
      reasonCodes: Array.from({ length: domain.maxReasonCodes }, () => `upstream_reason:${longest}`),
      failureCodes: [],
    };
  });

  return deepFreeze({
    version: "morning-brief-reasoning-projection-v1",
    generatedAtUnix: 2_000_000_000,
    sources,
    evidence,
    authorityBoundary: {
      sourceOfTruth: false,
      trustMutationAllowed: false,
      authorityMutationAllowed: false,
      freshnessMutationAllowed: false,
      coverageMutationAllowed: false,
      absenceAuthorityMutationAllowed: false,
      conflictResolutionAllowed: false,
      payloadBudgetAuthority: "context-pack-v1",
    },
  });
}

export function measureJsonStructure(root) {
  const stack = [{ value: root, depth: 0 }];
  let visitedNodes = 0;
  let maxDepth = 0;
  let maxObjectKeys = 0;
  let maxArrayLength = 0;
  let maxStringUtf8Bytes = 0;
  let maxKeyUtf8Bytes = 0;
  let structuralCost = 0;
  while (stack.length > 0) {
    const { value, depth } = stack.pop();
    visitedNodes += 1;
    maxDepth = Math.max(maxDepth, depth);
    structuralCost += 1;
    if (value === null || typeof value === "boolean" || typeof value === "number") continue;
    if (typeof value === "string") {
      const bytes = Buffer.byteLength(value, "utf8");
      maxStringUtf8Bytes = Math.max(maxStringUtf8Bytes, bytes);
      structuralCost += bytes;
      continue;
    }
    if (Array.isArray(value)) {
      maxArrayLength = Math.max(maxArrayLength, value.length);
      structuralCost += value.length;
      for (let index = value.length - 1; index >= 0; index -= 1) stack.push({ value: value[index], depth: depth + 1 });
      continue;
    }
    const keys = Object.keys(value);
    maxObjectKeys = Math.max(maxObjectKeys, keys.length);
    structuralCost += keys.length;
    for (const key of keys) {
      const keyBytes = Buffer.byteLength(key, "utf8");
      maxKeyUtf8Bytes = Math.max(maxKeyUtf8Bytes, keyBytes);
      structuralCost += keyBytes;
      stack.push({ value: value[key], depth: depth + 1 });
    }
  }
  return Object.freeze({ visitedNodes, maxDepth, maxObjectKeys, maxArrayLength, maxStringUtf8Bytes, maxKeyUtf8Bytes, structuralCost });
}

export function validateProjectionIdentityCollections(evidenceRecords) {
  if (!Array.isArray(evidenceRecords)) throw new TypeError("evidenceRecords must be an array");
  const evidenceIds = new Set();
  for (const evidence of evidenceRecords) {
    if (evidenceIds.has(evidence.evidenceId)) throw contractError("duplicate_projection_evidence_id");
    evidenceIds.add(evidence.evidenceId);

    const provenanceIds = new Set();
    for (const provenance of evidence.provenance ?? []) {
      const id = `${provenance.source}\u0000${provenance.section ?? ""}`;
      if (provenanceIds.has(id)) throw contractError("duplicate_projection_provenance_identity");
      provenanceIds.add(id);
    }

    const conflictIds = new Set();
    for (const conflict of evidence.conflictRefs ?? []) {
      const id = `${evidence.evidenceId}\u0000${conflict.conflictId}`;
      if (conflictIds.has(id)) throw contractError("duplicate_projection_conflict_ref");
      conflictIds.add(id);
    }
  }
  return true;
}

function contractError(code) {
  const error = new TypeError(code);
  error.code = code;
  return error;
}

function requireSource(sourceId) {
  if (!RDS3_SOURCE_IDS.includes(sourceId)) throw new RangeError("unsupported sourceId");
}

function deepFreeze(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const nested of Object.values(value)) deepFreeze(nested);
  return value;
}
