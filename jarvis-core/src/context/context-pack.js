import { canonicalJson } from "../canonical.js";

export const CONTEXT_PACK_VERSION = "context-pack-v1";
export const CONTEXT_PACK_BUDGET_UNIT = "canonical_utf8_bytes";
export const CONTEXT_PACK_STRUCTURAL_LIMITS = Object.freeze({
  maxCandidates: 64,
  maxProvenanceEntriesPerCandidate: 32,
  maxConflictEntriesPerCandidate: 32,
  maxMetadataEntriesPerCandidate: 48,
  maxDepth: 32,
  maxVisitedNodes: 10_000,
  maxObjectKeys: 128,
  maxArrayLength: 256,
  maxStringUtf8Bytes: 16_384,
  maxKeyUtf8Bytes: 256,
  maxStructuralCost: 262_144,
});

const KNOWLEDGE_STATES = new Set(["KNOWN", "UNKNOWN"]);
const FRESHNESS_STATES = new Set(["FRESH", "STALE", "EXPIRED", "UNKNOWN"]);
const COVERAGE_STATES = new Set(["COMPLETE", "PARTIAL", "UNKNOWN"]);

export function buildContextPack({ candidates = [], budget } = {}) {
  if (!Array.isArray(candidates)) {
    throw invalid("candidates must be an array", "invalid_context_pack_candidates");
  }

  const normalizedBudget = normalizeBudget(budget);
  preflightCandidates(candidates);
  const normalizedCandidates = candidates.map((candidate, index) => normalizeCandidate(candidate, index));
  assertUniqueCandidateIds(normalizedCandidates);

  const ordered = [...normalizedCandidates].sort(compareCandidates);
  const included = [];
  const excluded = [];
  let usedContextBytes = 0;

  for (const candidate of ordered) {
    const candidateContextBytes = contextBytes(candidate);

    if (included.length >= normalizedBudget.maxItems) {
      excluded.push(exclusion(candidate, "budget_item_limit", candidateContextBytes, usedContextBytes));
      continue;
    }

    if (candidateContextBytes > normalizedBudget.maxContextBytes) {
      excluded.push(exclusion(candidate, "candidate_exceeds_byte_budget", candidateContextBytes, usedContextBytes));
      continue;
    }

    if (usedContextBytes + candidateContextBytes > normalizedBudget.maxContextBytes) {
      excluded.push(exclusion(candidate, "remaining_byte_budget_insufficient", candidateContextBytes, usedContextBytes));
      continue;
    }

    included.push(Object.freeze({
      candidate,
      inclusion: Object.freeze({
        reason: "selected_by_priority_within_budget",
        selectionPriority: candidate.selectionPriority,
        contextBytes: candidateContextBytes,
      }),
    }));
    usedContextBytes += candidateContextBytes;
  }

  const includedIds = new Set(included.map((entry) => entry.candidate.id));
  const safetyLedger = ordered
    .filter(hasExplicitSafetySignal)
    .map((candidate) => Object.freeze({
      candidateId: candidate.id,
      included: includedIds.has(candidate.id),
      knowledgeState: candidate.state.knowledge,
      freshnessState: candidate.state.freshness,
      coverageState: candidate.state.coverage,
      conflicts: candidate.conflicts,
    }));

  const pack = {
    version: CONTEXT_PACK_VERSION,
    sourceOfTruth: false,
    authorityMutationAllowed: false,
    freshnessMutationAllowed: false,
    budget: Object.freeze({
      unit: CONTEXT_PACK_BUDGET_UNIT,
      maxItems: normalizedBudget.maxItems,
      maxContextBytes: normalizedBudget.maxContextBytes,
      scope: "included_candidate_payload_only",
      tokenizerAdapter: null,
      tokenBudgetClaimed: false,
      diagnosticsBudgeted: false,
    }),
    usage: Object.freeze({
      includedItems: included.length,
      excludedItems: excluded.length,
      contextBytes: usedContextBytes,
      remainingContextBytes: normalizedBudget.maxContextBytes - usedContextBytes,
    }),
    included,
    excluded,
    safetyLedger,
  };

  return deepFreeze(pack);
}

export class ContextPackError extends Error {
  constructor(message, code = "context_pack_error", cause, details = null) {
    super(message, { cause });
    this.name = "ContextPackError";
    this.code = code;
    this.details = details === null ? null : Object.freeze({ ...details });
  }
}

function normalizeBudget(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalid("budget must be an object", "invalid_context_pack_budget");
  }
  const maxItems = requiredNonNegativeSafeInteger(value.maxItems, "budget.maxItems");
  const maxContextBytes = requiredNonNegativeSafeInteger(value.maxContextBytes, "budget.maxContextBytes");
  return Object.freeze({ maxItems, maxContextBytes });
}

function preflightCandidates(candidates) {
  if (candidates.length > CONTEXT_PACK_STRUCTURAL_LIMITS.maxCandidates) {
    throw resourceLimit({
      resource: "candidate_count",
      path: "candidates",
      limit: CONTEXT_PACK_STRUCTURAL_LIMITS.maxCandidates,
      actual: candidates.length,
      unit: "entries",
    });
  }

  const tracker = { visitedNodes: 0, structuralCost: 0 };
  for (let index = 0; index < candidates.length; index += 1) {
    preflightCandidateCollections(candidates[index], index);
    assertBoundedJsonValue(candidates[index], `candidate[${index}]`, tracker);
  }
}

function preflightCandidateCollections(candidate, index) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return;
  if (Object.getPrototypeOf(candidate) !== Object.prototype) return;

  const provenance = ownDataProperty(candidate, "provenance", `candidate[${index}].provenance`);
  const conflicts = ownDataProperty(candidate, "conflicts", `candidate[${index}].conflicts`);

  const provenanceCount = provenance.present && Array.isArray(provenance.value)
    ? provenance.value.length
    : null;
  const conflictCount = conflicts.present && Array.isArray(conflicts.value)
    ? conflicts.value.length
    : 0;

  if (provenanceCount !== null && provenanceCount > CONTEXT_PACK_STRUCTURAL_LIMITS.maxProvenanceEntriesPerCandidate) {
    throw resourceLimit({
      resource: "provenance_entry_count",
      path: `candidate[${index}].provenance`,
      limit: CONTEXT_PACK_STRUCTURAL_LIMITS.maxProvenanceEntriesPerCandidate,
      actual: provenanceCount,
      unit: "entries",
    });
  }

  if (conflictCount > CONTEXT_PACK_STRUCTURAL_LIMITS.maxConflictEntriesPerCandidate) {
    throw resourceLimit({
      resource: "conflict_entry_count",
      path: `candidate[${index}].conflicts`,
      limit: CONTEXT_PACK_STRUCTURAL_LIMITS.maxConflictEntriesPerCandidate,
      actual: conflictCount,
      unit: "entries",
    });
  }

  if (provenanceCount !== null) {
    const metadataEntries = provenanceCount + conflictCount;
    if (metadataEntries > CONTEXT_PACK_STRUCTURAL_LIMITS.maxMetadataEntriesPerCandidate) {
      throw resourceLimit({
        resource: "metadata_entry_count",
        path: `candidate[${index}]`,
        limit: CONTEXT_PACK_STRUCTURAL_LIMITS.maxMetadataEntriesPerCandidate,
        actual: metadataEntries,
        unit: "provenance_plus_conflict_entries",
      });
    }
  }
}

function ownDataProperty(value, key, path) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) return { present: false, value: undefined };
  if (!("value" in descriptor) || !descriptor.enumerable) {
    throw invalid(
      `${path} must be an enumerable own data property`,
      "invalid_context_pack_json",
      undefined,
      { reason: "accessor_or_non_enumerable_property", path },
    );
  }
  return { present: true, value: descriptor.value };
}

function assertBoundedJsonValue(root, rootPath, tracker) {
  const active = new WeakSet();
  const stack = [{ kind: "enter", value: root, path: rootPath, depth: 0 }];

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame.kind === "exit") {
      active.delete(frame.value);
      continue;
    }

    const { value, path, depth } = frame;
    if (depth > CONTEXT_PACK_STRUCTURAL_LIMITS.maxDepth) {
      throw resourceLimit({
        resource: "structural_depth",
        path,
        limit: CONTEXT_PACK_STRUCTURAL_LIMITS.maxDepth,
        actual: depth,
        unit: "edges_from_candidate_root",
      });
    }

    tracker.visitedNodes += 1;
    if (tracker.visitedNodes > CONTEXT_PACK_STRUCTURAL_LIMITS.maxVisitedNodes) {
      throw resourceLimit({
        resource: "visited_node_count",
        path,
        limit: CONTEXT_PACK_STRUCTURAL_LIMITS.maxVisitedNodes,
        actual: tracker.visitedNodes,
        unit: "value_nodes",
      });
    }
    addStructuralCost(tracker, 1, path);

    if (value === null || typeof value === "boolean") continue;

    if (typeof value === "string") {
      const stringBytes = boundedUtf8Bytes(
        value,
        CONTEXT_PACK_STRUCTURAL_LIMITS.maxStringUtf8Bytes,
        "string_utf8_bytes",
        path,
      );
      addStructuralCost(tracker, stringBytes, path);
      continue;
    }

    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw invalid(
          `${path} must contain only finite JSON numbers`,
          "invalid_context_pack_json",
          undefined,
          { reason: "non_finite_number", path },
        );
      }
      continue;
    }

    if (typeof value !== "object") {
      throw invalid(
        `${path} must be JSON-safe`,
        "invalid_context_pack_json",
        undefined,
        { reason: "unsupported_type", path, valueType: typeof value },
      );
    }

    if (active.has(value)) {
      throw invalid(
        `${path} must not contain cycles`,
        "context_pack_cycle_detected",
        undefined,
        { reason: "cycle_detected", path },
      );
    }

    active.add(value);
    stack.push({ kind: "exit", value });

    if (Array.isArray(value)) {
      pushArrayChildren(value, path, depth, tracker, stack);
      continue;
    }

    if (Object.getPrototypeOf(value) !== Object.prototype) {
      throw invalid(
        `${path} must be a plain JSON object`,
        "invalid_context_pack_json",
        undefined,
        { reason: "unsupported_object_prototype", path },
      );
    }

    pushObjectChildren(value, path, depth, tracker, stack);
  }
}

function pushArrayChildren(value, path, depth, tracker, stack) {
  if (value.length > CONTEXT_PACK_STRUCTURAL_LIMITS.maxArrayLength) {
    throw resourceLimit({
      resource: "array_length",
      path,
      limit: CONTEXT_PACK_STRUCTURAL_LIMITS.maxArrayLength,
      actual: value.length,
      unit: "entries",
    });
  }

  addStructuralCost(tracker, value.length, path);

  const ownKeys = Reflect.ownKeys(value);
  for (const key of ownKeys) {
    if (typeof key === "symbol") {
      throw invalid(
        `${path} must not contain symbol properties`,
        "invalid_context_pack_json",
        undefined,
        { reason: "symbol_property", path },
      );
    }
    if (key === "length") continue;
    boundedUtf8Bytes(
      key,
      CONTEXT_PACK_STRUCTURAL_LIMITS.maxKeyUtf8Bytes,
      "key_utf8_bytes",
      `${path}.[array-key]`,
    );
    if (!isCanonicalArrayIndex(key, value.length)) {
      throw invalid(
        `${path} must not contain non-index array properties`,
        "invalid_context_pack_json",
        undefined,
        { reason: "non_index_array_property", path: `${path}.${key}` },
      );
    }
  }

  for (let index = value.length - 1; index >= 0; index -= 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    const childPath = `${path}[${index}]`;
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      throw invalid(
        `${childPath} must be a dense enumerable data element`,
        "invalid_context_pack_json",
        undefined,
        { reason: "sparse_or_accessor_array_element", path: childPath },
      );
    }
    stack.push({ kind: "enter", value: descriptor.value, path: childPath, depth: depth + 1 });
  }
}

function pushObjectChildren(value, path, depth, tracker, stack) {
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length > CONTEXT_PACK_STRUCTURAL_LIMITS.maxObjectKeys) {
    throw resourceLimit({
      resource: "object_key_count",
      path,
      limit: CONTEXT_PACK_STRUCTURAL_LIMITS.maxObjectKeys,
      actual: ownKeys.length,
      unit: "own_properties",
    });
  }

  const keys = [];
  for (const key of ownKeys) {
    if (typeof key === "symbol") {
      throw invalid(
        `${path} must not contain symbol properties`,
        "invalid_context_pack_json",
        undefined,
        { reason: "symbol_property", path },
      );
    }
    const keyBytes = boundedUtf8Bytes(
      key,
      CONTEXT_PACK_STRUCTURAL_LIMITS.maxKeyUtf8Bytes,
      "key_utf8_bytes",
      `${path}.[object-key]`,
    );
    keys.push({ key, keyBytes });
  }
  keys.sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0);

  addStructuralCost(tracker, keys.length, path);

  const children = [];
  for (const { key, keyBytes } of keys) {
    const keyPath = `${path}.${key}`;
    addStructuralCost(tracker, keyBytes, keyPath);

    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      throw invalid(
        `${keyPath} must be an enumerable own data property`,
        "invalid_context_pack_json",
        undefined,
        { reason: "accessor_or_non_enumerable_property", path: keyPath },
      );
    }
    children.push({ value: descriptor.value, path: keyPath });
  }

  for (let index = children.length - 1; index >= 0; index -= 1) {
    stack.push({ kind: "enter", ...children[index], depth: depth + 1 });
  }
}

function isCanonicalArrayIndex(key, length) {
  if (!/^(0|[1-9]\d*)$/.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key;
}

function boundedUtf8Bytes(value, limit, resource, path) {
  if (value.length > limit) {
    throw resourceLimit({
      resource,
      path,
      limit,
      actual: value.length,
      unit: "utf8_bytes_at_least",
      measurement: "code_unit_lower_bound",
    });
  }

  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes > limit) {
    throw resourceLimit({
      resource,
      path,
      limit,
      actual: bytes,
      unit: "utf8_bytes",
      measurement: "exact",
    });
  }
  return bytes;
}

function addStructuralCost(tracker, amount, path) {
  tracker.structuralCost += amount;
  if (tracker.structuralCost > CONTEXT_PACK_STRUCTURAL_LIMITS.maxStructuralCost) {
    throw resourceLimit({
      resource: "total_structural_cost",
      path,
      limit: CONTEXT_PACK_STRUCTURAL_LIMITS.maxStructuralCost,
      actual: tracker.structuralCost,
      unit: "preflight_units",
    });
  }
}

function normalizeCandidate(value, index) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`candidate at index ${index} must be an object`, "invalid_context_pack_candidate");
  }

  const id = requiredText(value.id, 240, `candidate[${index}].id`);
  const kind = requiredText(value.kind, 120, `candidate[${index}].kind`);
  const selectionPriority = requiredNonNegativeSafeInteger(
    value.selectionPriority,
    `candidate[${index}].selectionPriority`,
  );

  const state = normalizeState(value.state, index);
  const trust = requiredText(value.trust, 160, `candidate[${index}].trust`);
  const authority = requiredText(value.authority, 160, `candidate[${index}].authority`);
  const provenance = normalizeProvenance(value.provenance, index);
  const conflicts = normalizeConflicts(value.conflicts ?? [], index);
  const content = cloneJsonValue(value.content, `candidate[${index}].content`);

  return deepFreeze({
    id,
    kind,
    selectionPriority,
    state,
    trust,
    authority,
    provenance,
    conflicts,
    content,
  });
}

function normalizeState(value, index) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`candidate[${index}].state must be an object`, "invalid_context_pack_state");
  }

  const knowledge = requiredEnum(value.knowledge, KNOWLEDGE_STATES, `candidate[${index}].state.knowledge`);
  const freshness = requiredEnum(value.freshness, FRESHNESS_STATES, `candidate[${index}].state.freshness`);
  const coverage = requiredEnum(value.coverage, COVERAGE_STATES, `candidate[${index}].state.coverage`);

  return Object.freeze({ knowledge, freshness, coverage });
}

function normalizeProvenance(value, index) {
  if (!Array.isArray(value) || value.length === 0) {
    throw invalid(`candidate[${index}].provenance must be a non-empty array`, "invalid_context_pack_provenance");
  }

  return value.map((entry, provenanceIndex) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw invalid(
        `candidate[${index}].provenance[${provenanceIndex}] must be an object`,
        "invalid_context_pack_provenance",
      );
    }
    requiredText(entry.source, 200, `candidate[${index}].provenance[${provenanceIndex}].source`);
    return deepFreeze(cloneJsonValue(entry, `candidate[${index}].provenance[${provenanceIndex}]`));
  });
}

function normalizeConflicts(value, index) {
  if (!Array.isArray(value)) {
    throw invalid(`candidate[${index}].conflicts must be an array`, "invalid_context_pack_conflicts");
  }

  const seen = new Set();
  return value.map((entry, conflictIndex) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw invalid(
        `candidate[${index}].conflicts[${conflictIndex}] must be an object`,
        "invalid_context_pack_conflicts",
      );
    }
    const id = requiredText(entry.id, 240, `candidate[${index}].conflicts[${conflictIndex}].id`);
    if (seen.has(id)) {
      throw invalid(`duplicate conflict id ${id} for candidate at index ${index}`, "duplicate_context_pack_conflict_id");
    }
    seen.add(id);
    return deepFreeze(cloneJsonValue(entry, `candidate[${index}].conflicts[${conflictIndex}]`));
  });
}

function assertUniqueCandidateIds(candidates) {
  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate.id)) {
      throw invalid(`duplicate candidate id ${candidate.id}`, "duplicate_context_pack_candidate_id");
    }
    seen.add(candidate.id);
  }
}

function compareCandidates(left, right) {
  if (left.selectionPriority !== right.selectionPriority) {
    return right.selectionPriority - left.selectionPriority;
  }
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

function contextBytes(candidate) {
  return Buffer.byteLength(canonicalJson(candidate), "utf8");
}

function exclusion(candidate, reason, candidateContextBytes, usedContextBytes) {
  return Object.freeze({
    candidateId: candidate.id,
    reason,
    selectionPriority: candidate.selectionPriority,
    candidateContextBytes,
    usedContextBytesAtDecision: usedContextBytes,
    state: candidate.state,
    conflictIds: candidate.conflicts.map((conflict) => conflict.id),
  });
}

function hasExplicitSafetySignal(candidate) {
  return candidate.state.knowledge === "UNKNOWN"
    || candidate.state.freshness === "STALE"
    || candidate.state.freshness === "EXPIRED"
    || candidate.state.freshness === "UNKNOWN"
    || candidate.state.coverage === "PARTIAL"
    || candidate.state.coverage === "UNKNOWN"
    || candidate.conflicts.length > 0;
}

function cloneJsonValue(value, label) {
  try {
    const serialized = canonicalJson(value);
    if (typeof serialized !== "string") {
      throw invalid(`${label} must be JSON-safe`, "invalid_context_pack_json");
    }
    return JSON.parse(serialized);
  } catch (error) {
    if (error instanceof ContextPackError) throw error;
    throw invalid(`${label} must be JSON-safe`, "invalid_context_pack_json", error);
  }
}

function requiredText(value, maxLength, label) {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw invalid(`${label} must be a non-empty string up to ${maxLength} characters`, "invalid_context_pack_text");
  }
  return value;
}

function requiredEnum(value, allowed, label) {
  if (!allowed.has(value)) {
    throw invalid(`${label} is invalid`, "invalid_context_pack_state");
  }
  return value;
}

function requiredNonNegativeSafeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalid(`${label} must be a non-negative safe integer`, "invalid_context_pack_integer");
  }
  return value;
}

function deepFreeze(root) {
  if (!root || typeof root !== "object") return root;
  const seen = new WeakSet();
  const stack = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    for (const entry of Object.values(value)) {
      if (entry && typeof entry === "object" && !seen.has(entry)) stack.push(entry);
    }
    Object.freeze(value);
  }
  return root;
}

function resourceLimit({ resource, path, limit, actual, unit, measurement = "exact" }) {
  return invalid(
    `${path} exceeds ContextPack structural limit ${resource}: ${actual} ${unit} > ${limit}`,
    "context_pack_resource_limit",
    undefined,
    { reason: "resource_limit_exceeded", resource, path, limit, actual, unit, measurement },
  );
}

function invalid(message, code, cause, details = null) {
  return new ContextPackError(message, code, cause, details);
}
