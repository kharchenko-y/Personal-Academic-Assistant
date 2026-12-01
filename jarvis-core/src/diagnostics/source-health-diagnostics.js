export const SOURCE_HEALTH_DIAGNOSTICS_VERSION = "source-health-diagnostics-v1";
export const SOURCE_HEALTH_DIAGNOSTIC_INPUT_VERSION = "source-health-diagnostic-input-v1";

export const SOURCE_HEALTH_DIAGNOSTICS_LIMITS = Object.freeze({
  maxSourceIdLength: 80,
  maxScopeIdLength: 120,
  maxReasonCodes: 12,
  maxEvidenceRefs: 16,
  maxCodeLength: 120,
  maxEvidenceRefLength: 160,
  maxObservationCount: 1_000_000_000,
  futureClockSkewSeconds: 300,
});

const HEALTH_STATES = new Set([
  "healthy",
  "degraded",
  "failed",
  "unavailable",
  "unknown",
  "uninitialized",
]);
const FRESHNESS_STATES = new Set([
  "fresh",
  "stale",
  "expired",
  "unknown",
  "uninitialized",
]);
const COVERAGE_STATES = new Set([
  "complete",
  "partial",
  "unknown",
  "uninitialized",
]);
const REFRESH_OUTCOMES = new Set([
  "success",
  "failed",
  "partial",
  "unknown",
  "not_attempted",
]);
const ALLOWED_FIELDS = new Set([
  "version",
  "source",
  "scope",
  "evaluatedAtUnix",
  "health",
  "freshness",
  "coverage",
  "absenceAuthority",
  "lastSuccessfulObservation",
  "lastRefreshAttempt",
  "refreshOutcome",
  "failureCode",
  "observationCount",
  "sourceReasons",
  "evidenceRefs",
]);
const SAFE_ID = /^[a-z0-9][a-z0-9._:-]*$/i;
const SAFE_CODE = /^[a-z0-9][a-z0-9._:-]*$/i;
const SAFE_REF = /^[a-z0-9][a-z0-9._:#-]*$/i;

export function interpretSourceHealthDiagnostics(input) {
  const value = normalizeInput(input);
  validateSemanticConsistency(value);

  const reasons = [];
  const warnings = [];
  const unknowns = [];
  const notProven = [];

  add(reasons, `health_${value.health}_supplied`, "health", `Upstream metadata reports health=${value.health}.`);
  add(reasons, `freshness_${value.freshness}_supplied`, "freshness", `Upstream metadata reports freshness=${value.freshness}.`);
  add(reasons, `coverage_${value.coverage}_supplied`, "coverage", `Upstream metadata reports coverage=${value.coverage}.`);
  add(
    reasons,
    value.absenceAuthority ? "absence_authority_supplied_true" : "absence_authority_supplied_false",
    "absenceAuthority",
    `Upstream metadata reports absenceAuthority=${value.absenceAuthority}; diagnostics did not derive or elevate it.`,
  );
  add(reasons, `refresh_${value.refreshOutcome}_supplied`, "refreshOutcome", `Upstream metadata reports refreshOutcome=${value.refreshOutcome}.`);

  if (value.observationCount !== null) {
    add(reasons, "observation_count_supplied", "observationCount", `Upstream metadata reports observationCount=${value.observationCount}.`);
  }

  for (const code of value.sourceReasons) {
    add(reasons, `upstream_reason:${code}`, "upstream", `Upstream metadata supplied bounded reason code ${code}.`);
  }

  if (value.health === "degraded") {
    add(warnings, "health_degraded", "health", "The supplied health state is degraded; current source operation is not fully healthy.");
  } else if (value.health === "failed") {
    add(warnings, "health_failed", "health", "The supplied health state is failed.");
  } else if (value.health === "unavailable") {
    add(warnings, "health_unavailable", "health", "The supplied health state is unavailable.");
  } else if (value.health === "unknown") {
    add(unknowns, "health_unknown", "health", "Current source health is unknown in the supplied metadata.");
  } else if (value.health === "uninitialized") {
    add(unknowns, "health_uninitialized", "health", "Source health has not been initialized in the supplied metadata.");
  }

  if (value.freshness === "stale") {
    add(warnings, "freshness_stale", "freshness", "The supplied freshness state is stale; retained observations are not fresh evidence.");
    add(notProven, "current_provider_state_not_proven", "freshness", "Stale metadata does not prove the provider's current real state.");
  } else if (value.freshness === "expired") {
    add(warnings, "freshness_expired", "freshness", "The supplied freshness state is expired; retained observations may be outdated.");
    add(notProven, "current_provider_state_not_proven", "freshness", "Expired metadata does not prove the provider's current real state.");
  } else if (value.freshness === "unknown") {
    add(unknowns, "freshness_unknown", "freshness", "Freshness cannot be established from the supplied metadata.");
    add(notProven, "current_provider_state_not_proven", "freshness", "Unknown freshness does not prove the provider's current real state.");
  } else if (value.freshness === "uninitialized") {
    add(unknowns, "freshness_uninitialized", "freshness", "Freshness has not been initialized in the supplied metadata.");
    add(notProven, "current_provider_state_not_proven", "freshness", "Uninitialized freshness does not prove the provider's current real state.");
  }

  if (value.coverage === "partial") {
    add(warnings, "coverage_partial", "coverage", "The supplied coverage is partial; unobserved items may exist outside the checked scope.");
    add(notProven, "complete_coverage_not_proven", "coverage", "Partial coverage does not prove complete enumeration.");
  } else if (value.coverage === "unknown") {
    add(unknowns, "coverage_unknown", "coverage", "Coverage completeness is unknown in the supplied metadata.");
    add(notProven, "complete_coverage_not_proven", "coverage", "Unknown coverage does not prove complete enumeration.");
  } else if (value.coverage === "uninitialized") {
    add(unknowns, "coverage_uninitialized", "coverage", "Coverage has not been initialized in the supplied metadata.");
    add(notProven, "complete_coverage_not_proven", "coverage", "Uninitialized coverage does not prove complete enumeration.");
  }

  if (!value.absenceAuthority) {
    add(notProven, "absence_not_authorized", "absenceAuthority", "Absence is not proven because upstream metadata does not grant absence authority.");
  }

  if (value.observationCount === 0 && (value.coverage !== "complete" || !value.absenceAuthority)) {
    add(
      notProven,
      "zero_observations_do_not_prove_absence",
      "observationCount",
      "Zero observations do not prove absence when coverage is incomplete/unknown or absence authority is false.",
    );
  }

  if (value.observationCount === null) {
    add(unknowns, "observation_count_unknown", "observationCount", "The supplied metadata does not state an observation count.");
  }

  if (value.lastSuccessfulObservation === null) {
    if (["fresh", "stale", "expired"].includes(value.freshness) || ["success", "failed", "partial"].includes(value.refreshOutcome)) {
      add(unknowns, "last_successful_observation_missing", "lastSuccessfulObservation", "No last successful observation timestamp was supplied.");
    }
  } else if (isMateriallyFuture(value.lastSuccessfulObservation, value.evaluatedAtUnix)) {
    add(warnings, "last_successful_observation_in_future", "lastSuccessfulObservation", "The last successful observation timestamp is materially in the future relative to evaluation time.");
    add(unknowns, "successful_observation_time_reliability_unknown", "lastSuccessfulObservation", "The future timestamp prevents reliable temporal interpretation of the successful observation.");
  }

  if (value.refreshOutcome !== "not_attempted" && value.lastRefreshAttempt === null) {
    add(unknowns, "last_refresh_attempt_missing", "lastRefreshAttempt", "A refresh outcome was supplied without a last refresh attempt timestamp.");
  } else if (value.lastRefreshAttempt !== null && isMateriallyFuture(value.lastRefreshAttempt, value.evaluatedAtUnix)) {
    add(warnings, "last_refresh_attempt_in_future", "lastRefreshAttempt", "The last refresh attempt timestamp is materially in the future relative to evaluation time.");
    add(unknowns, "refresh_attempt_time_reliability_unknown", "lastRefreshAttempt", "The future timestamp prevents reliable temporal interpretation of the refresh attempt.");
  }

  if (value.refreshOutcome === "failed") {
    add(warnings, "last_refresh_failed", "refreshOutcome", "The latest supplied refresh attempt failed; that attempt did not produce new successful evidence.");
    add(notProven, "nothing_changed_not_proven", "refreshOutcome", "A failed refresh does not prove that nothing changed at the provider.");
    if (value.lastSuccessfulObservation !== null) {
      add(reasons, "historical_success_retained", "lastSuccessfulObservation", "The earlier successful observation remains historical evidence and was not advanced by the failed refresh.");
    }
  } else if (value.refreshOutcome === "partial") {
    add(warnings, "last_refresh_partial", "refreshOutcome", "The latest supplied refresh attempt was partial and must not be treated as complete evidence.");
    add(notProven, "complete_refresh_not_proven", "refreshOutcome", "A partial refresh does not prove complete current source state.");
  } else if (value.refreshOutcome === "unknown") {
    add(unknowns, "refresh_outcome_unknown", "refreshOutcome", "The latest refresh outcome is unknown in the supplied metadata.");
  }

  if (value.failureCode !== null) {
    add(reasons, `failure_code:${value.failureCode}`, "failureCode", `Upstream metadata supplied bounded failure code ${value.failureCode}.`);
  }

  const output = {
    version: SOURCE_HEALTH_DIAGNOSTICS_VERSION,
    source: value.source,
    scope: value.scope,
    evaluatedAtUnix: value.evaluatedAtUnix,
    health: value.health,
    freshness: value.freshness,
    coverage: value.coverage,
    absenceAuthority: value.absenceAuthority,
    lastSuccessfulObservation: value.lastSuccessfulObservation,
    lastRefreshAttempt: value.lastRefreshAttempt,
    refreshOutcome: value.refreshOutcome,
    observationCount: value.observationCount,
    reasons: finalize(reasons),
    warnings: finalize(warnings),
    unknowns: finalize(unknowns),
    notProven: finalize(notProven),
    evidenceRefs: Object.freeze([...value.evidenceRefs]),
    authorityBoundary: Object.freeze({
      sourceOfTruth: false,
      freshnessAuthority: false,
      healthAuthority: false,
      coverageAuthority: false,
      absenceAuthorityMutationAllowed: false,
      trustMutationAllowed: false,
      repairAllowed: false,
      providerCallsAllowed: false,
      worldStateMutationAllowed: false,
      checkpointMutationAllowed: false,
    }),
  };

  return deepFreeze(output);
}

export class SourceHealthDiagnosticError extends Error {
  constructor(message, code = "source_health_diagnostic_error") {
    super(message);
    this.name = "SourceHealthDiagnosticError";
    this.code = code;
  }
}

function normalizeInput(input) {
  if (!isPlainObject(input)) throw invalid("Source health diagnostic input must be a plain object", "invalid_source_health_metadata");
  for (const key of Object.keys(input)) {
    if (!ALLOWED_FIELDS.has(key)) {
      throw invalid(`Unsupported source health metadata field: ${key}`, "unsupported_source_health_metadata");
    }
  }

  if (input.version !== SOURCE_HEALTH_DIAGNOSTIC_INPUT_VERSION) {
    throw invalid("Unsupported source health diagnostic input version", "unsupported_source_health_metadata");
  }

  const source = requiredSafeText(input.source, SOURCE_HEALTH_DIAGNOSTICS_LIMITS.maxSourceIdLength, "source", SAFE_ID);
  const scope = input.scope === undefined || input.scope === null
    ? null
    : requiredSafeText(input.scope, SOURCE_HEALTH_DIAGNOSTICS_LIMITS.maxScopeIdLength, "scope", SAFE_ID);
  const evaluatedAtUnix = requiredUnix(input.evaluatedAtUnix, "evaluatedAtUnix");
  const health = requiredEnum(input.health, HEALTH_STATES, "health");
  const freshness = requiredEnum(input.freshness, FRESHNESS_STATES, "freshness");
  const coverage = requiredEnum(input.coverage, COVERAGE_STATES, "coverage");
  if (typeof input.absenceAuthority !== "boolean") throw invalid("absenceAuthority must be boolean", "invalid_source_health_metadata");
  const lastSuccessfulObservation = optionalUnix(input.lastSuccessfulObservation, "lastSuccessfulObservation");
  const lastRefreshAttempt = optionalUnix(input.lastRefreshAttempt, "lastRefreshAttempt");
  const refreshOutcome = requiredEnum(input.refreshOutcome, REFRESH_OUTCOMES, "refreshOutcome");
  const failureCode = optionalSafeText(input.failureCode, SOURCE_HEALTH_DIAGNOSTICS_LIMITS.maxCodeLength, "failureCode", SAFE_CODE);
  const observationCount = optionalBoundedCount(input.observationCount);
  const sourceReasons = normalizeCodeArray(input.sourceReasons ?? [], "sourceReasons", SOURCE_HEALTH_DIAGNOSTICS_LIMITS.maxReasonCodes, SAFE_CODE, SOURCE_HEALTH_DIAGNOSTICS_LIMITS.maxCodeLength);
  const evidenceRefs = normalizeCodeArray(input.evidenceRefs ?? [], "evidenceRefs", SOURCE_HEALTH_DIAGNOSTICS_LIMITS.maxEvidenceRefs, SAFE_REF, SOURCE_HEALTH_DIAGNOSTICS_LIMITS.maxEvidenceRefLength);

  if (failureCode !== null && !["failed", "partial", "unknown"].includes(refreshOutcome)) {
    throw invalid("failureCode is inconsistent with refreshOutcome", "contradictory_source_health_metadata");
  }

  return Object.freeze({
    version: input.version,
    source,
    scope,
    evaluatedAtUnix,
    health,
    freshness,
    coverage,
    absenceAuthority: input.absenceAuthority,
    lastSuccessfulObservation,
    lastRefreshAttempt,
    refreshOutcome,
    failureCode,
    observationCount,
    sourceReasons,
    evidenceRefs,
  });
}

function validateSemanticConsistency(value) {
  if (value.refreshOutcome === "not_attempted" && value.lastRefreshAttempt !== null) {
    throw invalid("not_attempted refreshOutcome cannot carry a refresh-attempt timestamp", "contradictory_source_health_metadata");
  }
  if (value.absenceAuthority && value.coverage !== "complete") {
    throw invalid("Absence authority conflicts with non-complete coverage", "contradictory_source_health_metadata");
  }
  if (value.lastSuccessfulObservation !== null && value.lastRefreshAttempt !== null
    && value.lastSuccessfulObservation > value.lastRefreshAttempt) {
    throw invalid("lastSuccessfulObservation cannot be after lastRefreshAttempt", "contradictory_source_health_metadata");
  }
}

function normalizeCodeArray(value, field, maxItems, pattern, maxLength) {
  if (!Array.isArray(value)) throw invalid(`${field} must be an array`, "invalid_source_health_metadata");
  if (value.length > maxItems) throw invalid(`${field} exceeds the v1 bound of ${maxItems}`, "source_health_metadata_too_large");
  const normalized = value.map((item, index) => requiredSafeText(item, maxLength, `${field}[${index}]`, pattern));
  return Object.freeze([...new Set(normalized)].sort(compareText));
}

function optionalBoundedCount(value) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0 || value > SOURCE_HEALTH_DIAGNOSTICS_LIMITS.maxObservationCount) {
    throw invalid("observationCount is outside the v1 bound", "source_health_metadata_too_large");
  }
  return value;
}

function requiredEnum(value, allowed, field) {
  if (typeof value !== "string" || !allowed.has(value)) {
    throw invalid(`${field} contains an unsupported enum value`, "unsupported_source_health_metadata");
  }
  return value;
}

function requiredUnix(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) throw invalid(`${field} must be a non-negative safe integer`, "invalid_source_health_metadata");
  return value;
}

function optionalUnix(value, field) {
  if (value === undefined || value === null) return null;
  return requiredUnix(value, field);
}

function optionalSafeText(value, maxLength, field, pattern) {
  if (value === undefined || value === null || value === "") return null;
  return requiredSafeText(value, maxLength, field, pattern);
}

function requiredSafeText(value, maxLength, field, pattern) {
  if (typeof value !== "string" || value.length < 1 || value.length > maxLength || !pattern.test(value)) {
    throw invalid(`${field} is invalid or exceeds its v1 bound`, "invalid_source_health_metadata");
  }
  return value;
}

function isMateriallyFuture(value, evaluatedAtUnix) {
  return value > evaluatedAtUnix + SOURCE_HEALTH_DIAGNOSTICS_LIMITS.futureClockSkewSeconds;
}

function add(target, code, axis, message) {
  target.push(Object.freeze({ code, axis, message }));
}

function finalize(items) {
  const unique = new Map();
  for (const item of items) {
    unique.set(`${item.code}\u0000${item.axis}`, item);
  }
  return Object.freeze([...unique.values()].sort((left, right) => {
    const codeOrder = compareText(left.code, right.code);
    return codeOrder !== 0 ? codeOrder : compareText(left.axis, right.axis);
  }));
}

function compareText(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function invalid(message, code) {
  return new SourceHealthDiagnosticError(message, code);
}
