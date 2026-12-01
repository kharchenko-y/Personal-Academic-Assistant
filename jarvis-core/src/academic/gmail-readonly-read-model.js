import { canonicalJson, sha256 } from "../canonical.js";
import {
  GMAIL_HEALTH_TYPE,
  GMAIL_RECEIPT_TYPE,
  GMAIL_WORLD_STATE_SCOPE,
  GMAIL_WORLD_STATE_SOURCE,
  gmailHealthPromotable,
  validateGmailCheckpoint,
  validateGmailDurableEntity,
  validateGmailHealthCheckpointConsistency,
} from "./gmail-readonly-durable-state-contract.js";

const HOUR = 3_600;

export const GMAIL_MORNING_FRESHNESS_POLICY = Object.freeze({
  id: "gmail-morning-v1",
  maxAgeSeconds: 6 * HOUR,
  coverageClaim: "gmail_query_scope_only",
});

export function buildLocalGmailReadonlyReadModel({
  store,
  account,
  nowUnix,
  policy = GMAIL_MORNING_FRESHNESS_POLICY,
} = {}) {
  if (!store) throw new TypeError("store is required");
  if (!account || typeof account !== "string") throw new TypeError("Gmail account is required");
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");
  validatePolicy(policy);

  const identity = Object.freeze({
    sourceType: GMAIL_WORLD_STATE_SOURCE,
    sourceAccount: account,
    scope: GMAIL_WORLD_STATE_SCOPE,
  });
  const projection = store.getProjectionScope(identity);
  const checkpoint = store.getCheckpoint(identity);
  const rows = store.getCurrentEntities(identity);
  const healthRows = rows.filter((row) => row.entityType === GMAIL_HEALTH_TYPE);
  const receiptRows = rows.filter((row) => row.entityType === GMAIL_RECEIPT_TYPE);
  const health = healthRows.length === 1 && isObject(healthRows[0]?.payload) ? healthRows[0].payload : null;
  const contract = validateDurableSnapshot({ rows, projection, checkpoint, healthRows, health });
  const trustedHealth = contract.valid ? health : null;
  const freshness = evaluateGmailMorningFreshness({
    projection,
    health: trustedHealth,
    nowUnix,
    policy,
  });
  const healthLimitations = buildHealthLimitations({
    projection,
    healthRows,
    health: trustedHealth,
    freshness,
    durableStateValid: contract.valid,
  });
  const capabilityLimitations = Object.freeze([
    Object.freeze({
      source: "gmail",
      code: "gmail_semantic_content_not_materialized",
      message: "Gmail World State currently contains privacy-minimal delivery receipts and health only; message semantics cannot become tasks, deadlines or announcements.",
    }),
  ]);
  const coverageLimitations = buildCoverageLimitations(trustedHealth);

  return Object.freeze({
    version: "gmail-readonly-read-model-v1",
    identity,
    projection,
    checkpoint,
    freshness,
    durableStateValid: contract.valid,
    contractFailureCodes: contract.failureCodes,
    receiptCount: contract.valid ? receiptRows.length : null,
    healthState: safeHealthState(trustedHealth?.state),
    lastSuccessfulPollUnix: optionalUnix(trustedHealth?.lastSuccessfulPollUnix),
    checkedAtUnix: optionalUnix(trustedHealth?.checkedAtUnix),
    currentPollMatchedMessages: optionalNonNegativeInteger(trustedHealth?.matchedMessages),
    currentPollAcquiredMessages: optionalNonNegativeInteger(trustedHealth?.acquiredMessages),
    currentPollDuplicateProviderIds: optionalNonNegativeInteger(trustedHealth?.duplicateProviderIds),
    zeroMatchingMessages: trustedHealth ? trustedHealth.zeroMatchingMessages === true : null,
    scopeComplete: trustedHealth ? trustedHealth.scopeComplete === true : null,
    // Content assessment of the latest completed window only; v1 rows and missing assessments are
    // "unknown" (H2.1 A13). A later complete window never confirms an earlier limited one.
    contentCoverage: trustedHealth?.version === "gmail-readonly-health-v2"
      && ["complete", "limited", "unknown"].includes(trustedHealth.contentCoverage) ? trustedHealth.contentCoverage : "unknown",
    contentLimitedMessages: trustedHealth?.version === "gmail-readonly-health-v2"
      ? optionalNonNegativeInteger(trustedHealth.contentLimitedMessages) : null,
    coverageClaim: trustedHealth?.coverageClaim === policy.coverageClaim ? policy.coverageClaim : null,
    forwardingState: safeForwardingState(trustedHealth?.forwardingState),
    semanticContentAvailable: false,
    semanticRecognitionAuthorized: false,
    contentTrust: "untrusted",
    instructionAuthority: "none",
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
    externalWriteAuthorized: false,
    healthLimitations,
    capabilityLimitations,
    coverageLimitations,
  });
}

export function evaluateGmailMorningFreshness({ projection, health, nowUnix, policy = GMAIL_MORNING_FRESHNESS_POLICY } = {}) {
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");
  validatePolicy(policy);
  const projectionStatus = typeof projection?.status === "string" ? projection.status : "uninitialized";
  const lastVerifiedAtUnix = optionalUnix(health?.lastSuccessfulPollUnix);

  let state;
  if (projectionStatus === "uninitialized") state = "uninitialized";
  else if (projectionStatus === "stale") state = "stale";
  else if (projectionStatus !== "verified") state = "unknown";
  // Receipt freshness follows the enumeration: limited content does not make receipts stale.
  else if (!health || !["healthy", "healthy_content_limited"].includes(health.state) || health.scopeComplete !== true) state = "incomplete";
  else if (!Number.isInteger(lastVerifiedAtUnix) || lastVerifiedAtUnix > nowUnix) state = "unknown";
  else if (nowUnix - lastVerifiedAtUnix > policy.maxAgeSeconds) state = "expired";
  else state = "fresh";

  return Object.freeze({
    policyId: policy.id,
    state,
    evaluatedAtUnix: nowUnix,
    maxAgeSeconds: policy.maxAgeSeconds,
    lastVerifiedAtUnix: Number.isInteger(lastVerifiedAtUnix) && lastVerifiedAtUnix <= nowUnix ? lastVerifiedAtUnix : null,
    ageSeconds: Number.isInteger(lastVerifiedAtUnix) && lastVerifiedAtUnix <= nowUnix ? nowUnix - lastVerifiedAtUnix : null,
  });
}

function validateDurableSnapshot({ rows, projection, checkpoint, healthRows, health }) {
  const failures = new Set();
  if (!projection || !["verified", "stale"].includes(projection.status)
    || typeof projection.lastCompleteRunId !== "string" || projection.lastCompleteRunId.length === 0
    || !isTimestamp(projection.updatedAt)) {
    failures.add("projection_invalid");
  }

  const checkpointResult = validateGmailCheckpoint(checkpoint);
  for (const code of checkpointResult.failures) failures.add(code);

  for (const row of rows) {
    if (!row || typeof row !== "object"
      || typeof row.contentHash !== "string"
      || !isObject(row.payload)
      || sha256(canonicalJson(row.payload)) !== row.contentHash) {
      failures.add("entity_content_hash_invalid");
    }
    if (row?.verificationStatus !== "verified") failures.add("entity_contract_invalid");
    for (const code of validateGmailDurableEntity(row)) failures.add(code);
  }

  if (healthRows.length !== 1) failures.add("health_entity_count_invalid");
  if (health && checkpointResult.valid && projection && ["verified", "stale"].includes(projection.status)) {
    for (const code of validateGmailHealthCheckpointConsistency({
      health,
      healthRow: healthRows[0],
      checkpoint,
      projection,
    })) failures.add(code);
  }
  if (!health || !gmailHealthPromotable(health)) failures.add("health_not_promotable");

  return Object.freeze({
    valid: failures.size === 0,
    failureCodes: Object.freeze([...failures].sort()),
  });
}

function buildHealthLimitations({ projection, healthRows, health, freshness, durableStateValid }) {
  const limitations = [];
  if (!durableStateValid) {
    limitations.push(limitation(
      "gmail_durable_state_invalid",
      "Gmail durable state failed its privacy, integrity, checkpoint or health contract and cannot be treated as verified source health.",
    ));
  }
  if (!projection || projection.status === "uninitialized") {
    limitations.push(limitation("gmail_projection_uninitialized", "Gmail World State has not been verified yet."));
  } else if (projection.status === "stale") {
    limitations.push(limitation("gmail_projection_stale", "The latest Gmail World State refresh failed; retained bounded facts may be outdated."));
  } else if (projection.status !== "verified") {
    limitations.push(limitation("gmail_projection_unknown", "Gmail World State projection status is not verified."));
  }
  if (healthRows.length !== 1) {
    limitations.push(limitation("gmail_health_entity_count_invalid", "Exactly one Gmail acquisition health entity is required for bounded source health."));
  } else if (durableStateValid && (!health || !["healthy", "healthy_content_limited"].includes(health.state))) {
    limitations.push(limitation("gmail_health_not_healthy", "The latest durable Gmail acquisition health is not healthy."));
  }
  if (durableStateValid && health?.contentCoverage === "limited" && Number.isInteger(health.contentLimitedMessages)) {
    limitations.push(limitation(
      "gmail_content_limited",
      `${health.contentLimitedMessages} messages with limited content in the latest Gmail window; their content is unknown.`,
    ));
  }
  if (durableStateValid && health && health.scopeComplete !== true) {
    limitations.push(limitation("gmail_scope_incomplete", "The latest Gmail query scope was not completely acquired."));
  }
  if (freshness.state === "expired") {
    limitations.push(limitation("gmail_freshness_expired", "The last successful Gmail poll is older than the Morning Shadow freshness policy."));
  } else if (freshness.state === "unknown") {
    limitations.push(limitation("gmail_freshness_unknown", "Gmail freshness cannot be established from bounded durable state."));
  }
  return Object.freeze(limitations);
}

function buildCoverageLimitations(health) {
  const limitations = [];
  if (!health || health.forwardingState !== "verified") {
    limitations.push(limitation(
      "gmail_forwarding_coverage_unverified",
      "Gmail query health does not prove complete forwarding or Microsoft 365 / Teams message coverage.",
    ));
  }
  return Object.freeze(limitations);
}

function limitation(code, message) {
  return Object.freeze({ source: "gmail", code, message });
}

function validatePolicy(policy) {
  if (!policy || typeof policy !== "object" || typeof policy.id !== "string"
    || !Number.isInteger(policy.maxAgeSeconds) || policy.maxAgeSeconds <= 0
    || policy.coverageClaim !== "gmail_query_scope_only") {
    throw new TypeError("Gmail Morning Shadow freshness policy is invalid");
  }
}

function safeHealthState(value) {
  return ["healthy", "healthy_content_limited", "degraded", "unavailable", "unknown"].includes(value) ? value : "unknown";
}

function safeForwardingState(value) {
  return ["verified", "unknown", "stale", "unavailable"].includes(value) ? value : "unknown";
}

function optionalUnix(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function optionalNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}
