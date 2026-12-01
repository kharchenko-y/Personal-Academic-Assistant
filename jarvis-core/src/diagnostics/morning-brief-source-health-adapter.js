import {
  SOURCE_HEALTH_DIAGNOSTIC_INPUT_VERSION,
  interpretSourceHealthDiagnostics,
} from "./source-health-diagnostics.js";

const ADAPTER_VERSION = "morning-brief-source-health-adapter-v1";
const MORNING_SOURCE_HEALTH_VERSION = "morning-source-health-v1";
const SOURCE_KEYS = Object.freeze(["moodle", "gmail", "calendar", "manual"]);
const MORNING_STATUSES = new Set([
  "fresh_verified",
  "stale_verified",
  "refresh_unavailable",
  "refresh_failed",
  "incomplete",
  "uninitialized",
  "not_connected",
]);
const MORNING_FRESHNESS_STATES = new Set([
  "fresh",
  "expired",
  "stale",
  "incomplete",
  "unknown",
  "uninitialized",
]);
const OVERALL_HEALTH_STATES = new Set(["healthy", "degraded", "insufficient"]);
const TOP_LEVEL_FIELDS = new Set(["version", "generatedAtUnix", "overallHealth", "sources"]);
const RECORD_FIELDS = new Set([
  "sourceId",
  "status",
  "refreshAttempted",
  "refreshSucceeded",
  "lastVerifiedAtUnix",
  "ageSeconds",
  "freshnessState",
  "coverageClaim",
  "absenceClaimAllowed",
  "teamsAbsenceClaimAllowed",
  "limitations",
]);
const SAFE_SCOPE = /^[a-z0-9][a-z0-9_.-]{0,79}$/;
const SAFE_LIMITATION = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const MAX_MORNING_LIMITATIONS = 20;
const MAX_PRESERVED_LIMITATIONS = 10;

export function buildMorningBriefSourceHealthDiagnostics({ sourceHealth } = {}) {
  validateMorningSourceHealthEnvelope(sourceHealth);

  const diagnostics = {};
  for (const sourceKey of SOURCE_KEYS) {
    const record = sourceHealth.sources[sourceKey];
    if (record.sourceId !== sourceKey) {
      throw invalid(`Morning source key ${sourceKey} disagrees with record.sourceId`, "source_id_mismatch");
    }

    validateRefreshConsistency(record, sourceKey);

    const diagnosticInput = {
      version: SOURCE_HEALTH_DIAGNOSTIC_INPUT_VERSION,
      source: record.sourceId,
      scope: record.coverageClaim ?? null,
      evaluatedAtUnix: sourceHealth.generatedAtUnix,
      health: mapHealth(record.status),
      freshness: mapFreshness(record.freshnessState),
      coverage: mapCoverage(record.status),
      absenceAuthority: record.absenceClaimAllowed === true,
      lastSuccessfulObservation: record.lastVerifiedAtUnix,
      lastRefreshAttempt: null,
      refreshOutcome: mapRefreshOutcome(record),
      failureCode: mapFailureCode(record.status),
      observationCount: null,
      sourceReasons: buildSourceReasons(record),
      evidenceRefs: [],
    };

    diagnostics[sourceKey] = interpretSourceHealthDiagnostics(diagnosticInput);
  }

  return Object.freeze({
    version: ADAPTER_VERSION,
    sourceHealthVersion: MORNING_SOURCE_HEALTH_VERSION,
    generatedAtUnix: sourceHealth.generatedAtUnix,
    diagnostics: Object.freeze(diagnostics),
  });
}

export class MorningBriefSourceHealthAdapterError extends Error {
  constructor(message, code = "invalid_morning_source_health") {
    super(message);
    this.name = "MorningBriefSourceHealthAdapterError";
    this.code = code;
  }
}

function validateMorningSourceHealthEnvelope(sourceHealth) {
  if (!isPlainObject(sourceHealth)) {
    throw invalid("sourceHealth must be a plain morning-source-health-v1 object");
  }
  assertExactFields(sourceHealth, TOP_LEVEL_FIELDS, "sourceHealth");
  if (sourceHealth.version !== MORNING_SOURCE_HEALTH_VERSION) {
    throw invalid("sourceHealth.version must be morning-source-health-v1", "unsupported_morning_source_health");
  }
  assertUnix(sourceHealth.generatedAtUnix, "generatedAtUnix");
  if (!OVERALL_HEALTH_STATES.has(sourceHealth.overallHealth)) {
    throw invalid("sourceHealth.overallHealth is unsupported", "unsupported_morning_source_health");
  }
  if (!isPlainObject(sourceHealth.sources)) {
    throw invalid("sourceHealth.sources must be a plain object");
  }
  assertExactFields(sourceHealth.sources, new Set(SOURCE_KEYS), "sourceHealth.sources");

  for (const sourceKey of SOURCE_KEYS) {
    validateMorningRecord(sourceHealth.sources[sourceKey], sourceKey, sourceHealth.generatedAtUnix);
  }
}

function validateMorningRecord(record, sourceKey, generatedAtUnix) {
  if (!isPlainObject(record)) {
    throw invalid(`sourceHealth.sources.${sourceKey} must be a plain object`);
  }
  assertExactFields(record, RECORD_FIELDS, `sourceHealth.sources.${sourceKey}`);

  if (typeof record.sourceId !== "string") {
    throw invalid(`sourceHealth.sources.${sourceKey}.sourceId must be a string`);
  }
  if (!MORNING_STATUSES.has(record.status)) {
    throw invalid(`sourceHealth.sources.${sourceKey}.status is unsupported`, "unsupported_morning_source_health");
  }
  if (typeof record.refreshAttempted !== "boolean" || typeof record.refreshSucceeded !== "boolean") {
    throw invalid(`sourceHealth.sources.${sourceKey} refresh flags must be boolean`);
  }
  if (!MORNING_FRESHNESS_STATES.has(record.freshnessState)) {
    throw invalid(`sourceHealth.sources.${sourceKey}.freshnessState is unsupported`, "unsupported_morning_source_health");
  }
  if (typeof record.absenceClaimAllowed !== "boolean" || typeof record.teamsAbsenceClaimAllowed !== "boolean") {
    throw invalid(`sourceHealth.sources.${sourceKey} absence flags must be boolean`);
  }

  const lastVerifiedAtUnix = optionalUnix(record.lastVerifiedAtUnix, `sourceHealth.sources.${sourceKey}.lastVerifiedAtUnix`);
  if (lastVerifiedAtUnix !== null && lastVerifiedAtUnix > generatedAtUnix) {
    throw invalid(`sourceHealth.sources.${sourceKey}.lastVerifiedAtUnix cannot be after generatedAtUnix`, "contradictory_morning_source_health");
  }

  if (lastVerifiedAtUnix === null) {
    if (record.ageSeconds !== null) {
      throw invalid(`sourceHealth.sources.${sourceKey}.ageSeconds requires lastVerifiedAtUnix`, "contradictory_morning_source_health");
    }
  } else {
    assertUnix(record.ageSeconds, `sourceHealth.sources.${sourceKey}.ageSeconds`);
    if (record.ageSeconds !== generatedAtUnix - lastVerifiedAtUnix) {
      throw invalid(`sourceHealth.sources.${sourceKey}.ageSeconds disagrees with lastVerifiedAtUnix`, "contradictory_morning_source_health");
    }
  }

  if (record.coverageClaim !== null
    && (typeof record.coverageClaim !== "string" || !SAFE_SCOPE.test(record.coverageClaim))) {
    throw invalid(`sourceHealth.sources.${sourceKey}.coverageClaim is invalid`);
  }

  if (!Array.isArray(record.limitations) || record.limitations.length > MAX_MORNING_LIMITATIONS) {
    throw invalid(`sourceHealth.sources.${sourceKey}.limitations is invalid`);
  }
  const limitationSet = new Set();
  for (const limitation of record.limitations) {
    if (typeof limitation !== "string" || !SAFE_LIMITATION.test(limitation)) {
      throw invalid(`sourceHealth.sources.${sourceKey}.limitations contains an invalid code`);
    }
    if (limitationSet.has(limitation)) {
      throw invalid(`sourceHealth.sources.${sourceKey}.limitations contains a duplicate code`, "contradictory_morning_source_health");
    }
    limitationSet.add(limitation);
  }

  validateStatusEvidenceConsistency(record, sourceKey);
}

function validateRefreshConsistency(record, sourceKey) {
  if (record.refreshSucceeded && !record.refreshAttempted) {
    throw invalid(`sourceHealth.sources.${sourceKey} cannot succeed without an attempted refresh`, "contradictory_morning_source_health");
  }

  if (["not_connected", "uninitialized"].includes(record.status)) {
    if (record.refreshAttempted || record.refreshSucceeded) {
      throw invalid(`sourceHealth.sources.${sourceKey} status=${record.status} cannot carry refresh activity`, "contradictory_morning_source_health");
    }
    return;
  }

  if (record.status === "refresh_failed") {
    if (!record.refreshAttempted || record.refreshSucceeded) {
      throw invalid(`sourceHealth.sources.${sourceKey} refresh_failed status disagrees with refresh flags`, "contradictory_morning_source_health");
    }
    return;
  }

  if (record.status === "refresh_unavailable") {
    if (!record.refreshAttempted || record.refreshSucceeded) {
      throw invalid(`sourceHealth.sources.${sourceKey} refresh_unavailable status disagrees with refresh flags`, "contradictory_morning_source_health");
    }
    return;
  }

  if (record.refreshAttempted && !record.refreshSucceeded) {
    throw invalid(`sourceHealth.sources.${sourceKey} status=${record.status} hides an unsuccessful refresh attempt`, "contradictory_morning_source_health");
  }
}

function validateStatusEvidenceConsistency(record, sourceKey) {
  if (record.status === "fresh_verified"
    && (record.freshnessState !== "fresh" || record.lastVerifiedAtUnix === null)) {
    throw invalid(`sourceHealth.sources.${sourceKey} fresh_verified lacks matching verified freshness evidence`, "contradictory_morning_source_health");
  }

  if (record.status === "stale_verified"
    && (!["stale", "expired"].includes(record.freshnessState) || record.lastVerifiedAtUnix === null)) {
    throw invalid(`sourceHealth.sources.${sourceKey} stale_verified lacks matching verified freshness evidence`, "contradictory_morning_source_health");
  }
}

function mapHealth(status) {
  return ["not_connected", "uninitialized"].includes(status) ? "uninitialized" : "unknown";
}

function mapFreshness(freshnessState) {
  return freshnessState === "incomplete" ? "unknown" : freshnessState;
}

function mapCoverage(status) {
  return ["not_connected", "uninitialized"].includes(status) ? "uninitialized" : "unknown";
}

function mapRefreshOutcome(record) {
  if (!record.refreshAttempted) return "not_attempted";
  if (record.refreshSucceeded) return "success";
  if (record.status === "refresh_failed") return "failed";
  if (record.status === "refresh_unavailable") return "unknown";
  return "unknown";
}

function mapFailureCode(status) {
  if (status === "refresh_failed") return "refresh_failed";
  if (status === "refresh_unavailable") return "refresh_unavailable";
  return null;
}

function buildSourceReasons(record) {
  const limitations = [...record.limitations].sort(compareText);
  const boundedLimitations = limitations.slice(0, MAX_PRESERVED_LIMITATIONS);
  const reasons = [record.status, ...boundedLimitations];
  if (limitations.length > MAX_PRESERVED_LIMITATIONS) {
    reasons.push("limitations_truncated");
  }
  return reasons;
}

function assertExactFields(value, allowed, field) {
  const keys = Object.keys(value);
  if (keys.length !== allowed.size || keys.some((key) => !allowed.has(key))) {
    throw invalid(`${field} does not match the morning-source-health-v1 field set`, "unsupported_morning_source_health");
  }
}

function assertUnix(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalid(`${field} must be a non-negative safe integer`);
  }
}

function optionalUnix(value, field) {
  if (value === null) return null;
  assertUnix(value, field);
  return value;
}

function compareText(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function invalid(message, code = "invalid_morning_source_health") {
  return new MorningBriefSourceHealthAdapterError(message, code);
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
