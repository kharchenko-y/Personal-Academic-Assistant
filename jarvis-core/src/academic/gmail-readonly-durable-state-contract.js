import { canonicalJson, sha256 } from "../canonical.js";

export const GMAIL_WORLD_STATE_SOURCE = "gmail";
export const GMAIL_WORLD_STATE_SCOPE = "academic_mail_receipts";
export const GMAIL_RECEIPT_TYPE = "gmail_delivery_receipt";
export const GMAIL_HEALTH_TYPE = "gmail_acquisition_health";
export const GMAIL_HEALTH_KEY = "gmail-readonly-health";
export const GMAIL_CURSOR_VERSION = "gmail-readonly-receipts-cursor-v2";

const SHA256 = /^[a-f0-9]{64}$/;
const QUERY_FAMILY = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const EMAIL = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
const URL = /(?:\b(?:https?|ftp):\/\/|\bwww\.)/i;
const HEALTH_FAILURE_CODES = new Set([
  "authentication_required", "configuration_error", "external_body_part_unavailable",
  "malformed_provider_response", "network_error", "pagination_limit_reached", "permission_denied",
  "rate_limited", "read_contract_violation", "response_too_large", "transient_provider_error",
]);

const HEALTH_FAILURE_CODES_V2 = new Set([...HEALTH_FAILURE_CODES, "transport_response_too_large"]);

const RECEIPT_KEYS_V2 = [
  "absenceClaimAllowed", "attachmentsDownloaded", "contentTrust", "deliveryKey",
  "externalWriteAuthorized", "instructionAuthority", "provider", "rawAddressesPersisted",
  "rawBodyPersisted", "rawHeadersPersisted", "rawHtmlPersisted", "receivedUnix",
  "recognitionAuthority", "semanticContentPersisted", "teamsAbsenceClaimAllowed", "urlsPersisted", "version",
];
const RECEIPT_EVIDENCE_KEYS_V2 = [
  "absenceClaimAllowed", "acquisitionWindowEndUnix", "acquisitionWindowStartUnix", "contentTrust",
  "contract", "coverageClaim", "externalWriteAuthorized", "instructionAuthority", "provider",
  "queryPlanFingerprint", "routingFamilyEvidencePersisted", "semanticRecognitionPerformed", "teamsAbsenceClaimAllowed",
];
const HEALTH_KEYS_V1 = [
  "absenceClaimAllowed", "acquiredMessages", "bodyCoverageLimited", "checkedAtUnix", "checkpointAdvanced", "coverageClaim",
  "credentialsState", "duplicateProviderIds", "externalWriteAuthorized", "failureCode",
  "forwardingState", "healthFingerprint", "instructionAuthority", "lastSuccessfulPollUnix", "matchedMessages",
  "nextCheckpointUnix", "paginationTruncated", "pollSucceeded", "previousCheckpointUnix", "providerContentTrust",
  "queryFamilyIds", "queryPlanFingerprint", "responseTruncated", "scopeComplete", "state",
  "teamsAbsenceClaimAllowed", "version", "zeroMatchingMessages",
];
const HEALTH_KEYS_V2 = [...HEALTH_KEYS_V1, "contentCoverage", "contentLimitedMessages", "enumerationComplete"];
const HEALTH_EVIDENCE_KEYS_V1 = [
  "absenceClaimAllowed", "contentTrust", "contract", "coverageClaim", "externalWriteAuthorized",
  "instructionAuthority", "provider", "queryPlanFingerprint", "teamsAbsenceClaimAllowed",
];
const CURSOR_KEYS_V2 = [
  "absence_claim_allowed", "bootstrap_window_end_unix", "bootstrap_window_start_unix", "coverage_claim",
  "gmail_checkpoint_unix", "query_contract_fingerprint", "teams_absence_claim_allowed", "version",
];
const DEPRECATED_RECEIPT_HASH_FIELDS = ["providerMessageIdHash", "threadIdHash", "subjectHash", "internetMessageIdHash"];

export function validateGmailDurableEntity(row) {
  const failures = new Set();
  if (!row || typeof row !== "object") return ["entity_contract_invalid"];
  addLeakFailures(row.payload, failures);
  addLeakFailures(row.evidence, failures);
  if (row.entityType === GMAIL_RECEIPT_TYPE) validateReceiptV2(row, failures);
  else if (row.entityType === GMAIL_HEALTH_TYPE) {
    // v1 rows keep their exact v1 validation and fingerprints (replay); v2 is validated separately.
    if (row.payload?.version === "gmail-readonly-health-v2") validateHealthV2(row, failures);
    else validateHealthV1(row, failures);
  }
  else failures.add("unexpected_entity_type");
  return [...failures].sort();
}

export function validateGmailCheckpoint(checkpoint) {
  const failures = new Set();
  if (!checkpoint) return { valid: false, failures: ["checkpoint_missing"] };
  const cursor = checkpoint.cursor;
  const valid = exactKeys(cursor, CURSOR_KEYS_V2)
    && cursor.version === GMAIL_CURSOR_VERSION
    && nonNegativeInteger(cursor.gmail_checkpoint_unix)
    && SHA256.test(cursor.query_contract_fingerprint)
    && nonNegativeInteger(cursor.bootstrap_window_start_unix)
    && nonNegativeInteger(cursor.bootstrap_window_end_unix)
    && cursor.bootstrap_window_start_unix <= cursor.bootstrap_window_end_unix
    && cursor.bootstrap_window_end_unix <= cursor.gmail_checkpoint_unix
    && cursor.coverage_claim === "gmail_query_scope_only"
    && cursor.absence_claim_allowed === false
    && cursor.teams_absence_claim_allowed === false
    && typeof checkpoint.lastCompleteRunId === "string"
    && typeof checkpoint.updatedAt === "string";
  if (!valid) failures.add("checkpoint_invalid");
  return { valid, failures: [...failures].sort() };
}

export function validateGmailHealthCheckpointConsistency({ health, healthRow, checkpoint, projection } = {}) {
  if (!health || !healthRow || !checkpoint || !projection) return ["checkpoint_health_inconsistent"];
  const cursor = checkpoint.cursor;
  const failures = new Set();
  if (health.nextCheckpointUnix !== cursor.gmail_checkpoint_unix
    || health.lastSuccessfulPollUnix !== cursor.gmail_checkpoint_unix
    || healthRow.lastRunId !== checkpoint.lastCompleteRunId
    || projection.lastCompleteRunId !== checkpoint.lastCompleteRunId
    || projection.updatedAt !== checkpoint.updatedAt) {
    failures.add("checkpoint_health_inconsistent");
  }
  return [...failures].sort();
}

export function gmailHealthPromotable(health) {
  if (health?.version === "gmail-readonly-health-v2") {
    return ["healthy", "healthy_content_limited"].includes(health.state)
      && health.pollSucceeded === true
      && health.scopeComplete === true
      && health.paginationTruncated === false
      && health.responseTruncated === false
      && health.enumerationComplete === true
      && ["complete", "limited"].includes(health.contentCoverage)
      && health.checkpointAdvanced === true;
  }
  return health !== null
    && health?.state === "healthy"
    && health.pollSucceeded === true
    && health.scopeComplete === true
    && health.paginationTruncated === false
    && health.responseTruncated === false
    && health.bodyCoverageLimited === false
    && health.checkpointAdvanced === true;
}

function validateReceiptV2(row, failures) {
  const value = row.payload;
  if (!exactKeys(value, RECEIPT_KEYS_V2)) failures.add("receipt_schema_invalid");
  if (value?.version !== "gmail-readonly-delivery-receipt-v2" || value?.provider !== "gmail") failures.add("receipt_schema_invalid");
  if (!SHA256.test(value?.deliveryKey)) failures.add("receipt_hash_invalid");
  if (!nonNegativeInteger(value?.receivedUnix)) failures.add("receipt_schema_invalid");
  if (row.entityKey !== `receipt:${value?.deliveryKey}`) failures.add("receipt_identity_invalid");
  if (!authorityIsSafe(value) || value?.recognitionAuthority !== "none") failures.add("receipt_authority_invalid");
  for (const field of [
    "semanticContentPersisted", "rawBodyPersisted", "rawHtmlPersisted", "rawHeadersPersisted",
    "rawAddressesPersisted", "urlsPersisted", "attachmentsDownloaded",
  ]) {
    if (value?.[field] !== false) failures.add("receipt_privacy_flags_invalid");
  }

  for (const field of DEPRECATED_RECEIPT_HASH_FIELDS) {
    if (!(field in (value || {}))) continue;
    failures.add("receipt_metadata_not_minimal");
    if (value[field] !== null && !SHA256.test(value[field])) failures.add("receipt_hash_invalid");
  }
  if ("senderDomain" in (value || {})) {
    failures.add("receipt_metadata_not_minimal");
    if (value.senderDomain !== null && (
      typeof value.senderDomain !== "string"
      || value.senderDomain !== value.senderDomain.toLowerCase()
      || !DOMAIN.test(value.senderDomain)
      || value.senderDomain.includes("@")
    )) failures.add("sender_domain_invalid");
  }

  const evidence = row.evidence;
  if (!exactKeys(evidence, RECEIPT_EVIDENCE_KEYS_V2)
    || evidence?.provider !== "gmail"
    || evidence?.contract !== "gmail-readonly-delivery-receipt-v2"
    || evidence?.coverageClaim !== "gmail_query_scope_only"
    || evidence?.semanticRecognitionPerformed !== false
    || evidence?.routingFamilyEvidencePersisted !== false
    || !authorityIsSafe(evidence)
    || !SHA256.test(evidence?.queryPlanFingerprint)
    || !nonNegativeInteger(evidence?.acquisitionWindowStartUnix)
    || !nonNegativeInteger(evidence?.acquisitionWindowEndUnix)
    || evidence.acquisitionWindowStartUnix > evidence.acquisitionWindowEndUnix) {
    failures.add("receipt_evidence_invalid");
  }
}

function validateHealthV1(row, failures) {
  const value = row.payload;
  if (!exactKeys(value, HEALTH_KEYS_V1)
    || value?.version !== "gmail-readonly-health-v1"
    || !["healthy", "degraded", "unavailable", "unknown"].includes(value?.state)
    || !["present", "absent", "unknown"].includes(value?.credentialsState)
    || !["verified", "unknown", "stale", "unavailable"].includes(value?.forwardingState)
    || value?.coverageClaim !== "gmail_query_scope_only"
    || value?.providerContentTrust !== "untrusted"
    || value?.contentTrust !== undefined
    || !authorityIsSafe(value)
    || !SHA256.test(value?.queryPlanFingerprint)
    || !validQueryFamilies(value?.queryFamilyIds)
    || !nonNegativeInteger(value?.checkedAtUnix)
    || !optionalUnix(value?.lastSuccessfulPollUnix)
    || !optionalUnix(value?.previousCheckpointUnix)
    || !optionalUnix(value?.nextCheckpointUnix)
    || !["pollSucceeded", "zeroMatchingMessages", "scopeComplete", "bodyCoverageLimited", "paginationTruncated", "responseTruncated", "checkpointAdvanced"].every((field) => typeof value?.[field] === "boolean")
    || !["matchedMessages", "acquiredMessages", "duplicateProviderIds"].every((field) => nonNegativeInteger(value?.[field]))
    || (value?.failureCode !== null && !HEALTH_FAILURE_CODES.has(value?.failureCode))) {
    failures.add("health_schema_invalid");
  }
  const { healthFingerprint, ...core } = value || {};
  if (!SHA256.test(healthFingerprint) || sha256(core) !== healthFingerprint) failures.add("health_fingerprint_invalid");
  if (row.entityKey !== GMAIL_HEALTH_KEY) failures.add("health_identity_invalid");
  if (value?.zeroMatchingMessages === true && (value.matchedMessages !== 0 || value.acquiredMessages !== 0)) failures.add("health_consistency_invalid");
  if (value?.previousCheckpointUnix !== null && value?.nextCheckpointUnix !== null
    && value.previousCheckpointUnix > value.nextCheckpointUnix) failures.add("health_consistency_invalid");
  if (value?.lastSuccessfulPollUnix !== null && value?.checkedAtUnix < value.lastSuccessfulPollUnix) failures.add("health_consistency_invalid");
  if (value?.state === "healthy" && (
    value.credentialsState !== "present"
    || value.failureCode !== null
    || value.pollSucceeded !== true
    || value.scopeComplete !== true
    || value.paginationTruncated !== false
    || value.responseTruncated !== false
    || value.bodyCoverageLimited !== false
    || value.checkpointAdvanced !== true
    || value.matchedMessages !== value.acquiredMessages
    || value.zeroMatchingMessages !== (value.matchedMessages === 0)
  )) failures.add("health_consistency_invalid");
  const evidence = row.evidence;
  if (!exactKeys(evidence, HEALTH_EVIDENCE_KEYS_V1)
    || evidence?.provider !== "gmail"
    || evidence?.contract !== "gmail-readonly-health-v1"
    || evidence?.coverageClaim !== "gmail_query_scope_only"
    || !authorityIsSafe(evidence)
    || evidence?.queryPlanFingerprint !== value?.queryPlanFingerprint) {
    failures.add("health_evidence_invalid");
  }
}

function validateHealthV2(row, failures) {
  const value = row.payload;
  const states = ["healthy", "healthy_content_limited", "degraded", "unavailable", "unknown"];
  if (!exactKeys(value, HEALTH_KEYS_V2)
    || value?.version !== "gmail-readonly-health-v2"
    || !states.includes(value?.state)
    || !["present", "absent", "unknown"].includes(value?.credentialsState)
    || !["verified", "unknown", "stale", "unavailable"].includes(value?.forwardingState)
    || value?.coverageClaim !== "gmail_query_scope_only"
    || value?.providerContentTrust !== "untrusted"
    || value?.contentTrust !== undefined
    || !authorityIsSafe(value)
    || !SHA256.test(value?.queryPlanFingerprint)
    || !validQueryFamilies(value?.queryFamilyIds)
    || !nonNegativeInteger(value?.checkedAtUnix)
    || !optionalUnix(value?.lastSuccessfulPollUnix)
    || !optionalUnix(value?.previousCheckpointUnix)
    || !optionalUnix(value?.nextCheckpointUnix)
    || !["pollSucceeded", "zeroMatchingMessages", "scopeComplete", "bodyCoverageLimited", "paginationTruncated", "responseTruncated", "checkpointAdvanced", "enumerationComplete"].every((field) => typeof value?.[field] === "boolean")
    || !["matchedMessages", "acquiredMessages", "duplicateProviderIds"].every((field) => nonNegativeInteger(value?.[field]))
    || !["complete", "limited", "unknown"].includes(value?.contentCoverage)
    || !(value?.contentLimitedMessages === null || nonNegativeInteger(value?.contentLimitedMessages))
    || (value?.failureCode !== null && !HEALTH_FAILURE_CODES_V2.has(value?.failureCode))) {
    failures.add("health_schema_invalid");
  }
  const { healthFingerprint, ...core } = value || {};
  if (!SHA256.test(healthFingerprint) || sha256(core) !== healthFingerprint) failures.add("health_fingerprint_invalid");
  if (row.entityKey !== GMAIL_HEALTH_KEY) failures.add("health_identity_invalid");
  if (value?.zeroMatchingMessages === true && (value.matchedMessages !== 0 || value.acquiredMessages !== 0)) failures.add("health_consistency_invalid");
  if (value?.previousCheckpointUnix !== null && value?.nextCheckpointUnix !== null
    && value.previousCheckpointUnix > value.nextCheckpointUnix) failures.add("health_consistency_invalid");
  if (value?.lastSuccessfulPollUnix !== null && value?.checkedAtUnix < value.lastSuccessfulPollUnix) failures.add("health_consistency_invalid");
  // Enumeration vs content (H2.1 A12): an assessment exists only for a completed enumeration.
  const enumerationComplete = value?.pollSucceeded === true && value?.scopeComplete === true
    && value?.paginationTruncated === false && value?.responseTruncated === false;
  if (value?.enumerationComplete !== enumerationComplete) failures.add("health_consistency_invalid");
  if (value?.enumerationComplete === true) {
    if (value.contentCoverage === "unknown"
      || (value.contentCoverage === "complete" && value.contentLimitedMessages !== 0)
      || (value.contentCoverage === "limited" && !(value.contentLimitedMessages > 0 && value.contentLimitedMessages <= value.acquiredMessages))
      || value.bodyCoverageLimited !== (value.contentCoverage === "limited")) {
      failures.add("health_consistency_invalid");
    }
  } else if (value?.contentCoverage !== "unknown" || value?.contentLimitedMessages !== null) {
    failures.add("health_consistency_invalid");
  }
  if (["healthy", "healthy_content_limited"].includes(value?.state) && (
    value.credentialsState !== "present"
    || value.failureCode !== null
    || value.enumerationComplete !== true
    || value.checkpointAdvanced !== true
    || value.matchedMessages !== value.acquiredMessages
    || value.zeroMatchingMessages !== (value.matchedMessages === 0)
    || value.contentCoverage !== (value.state === "healthy" ? "complete" : "limited")
  )) failures.add("health_consistency_invalid");
  const evidence = row.evidence;
  if (!exactKeys(evidence, HEALTH_EVIDENCE_KEYS_V1)
    || evidence?.provider !== "gmail"
    || evidence?.contract !== "gmail-readonly-health-v2"
    || evidence?.coverageClaim !== "gmail_query_scope_only"
    || !authorityIsSafe(evidence)
    || evidence?.queryPlanFingerprint !== value?.queryPlanFingerprint) {
    failures.add("health_evidence_invalid");
  }
}

function authorityIsSafe(value) {
  return value?.instructionAuthority === "none"
    && value?.externalWriteAuthorized === false
    && value?.absenceClaimAllowed === false
    && value?.teamsAbsenceClaimAllowed === false
    && (value.contentTrust === "untrusted" || value.providerContentTrust === "untrusted");
}

function validQueryFamilies(values) {
  return Array.isArray(values)
    && values.length <= 8
    && values.every((value) => typeof value === "string" && QUERY_FAMILY.test(value))
    && new Set(values).size === values.length
    && canonicalJson(values) === canonicalJson([...values].sort());
}

function addLeakFailures(value, failures) {
  visitStrings(value, (text) => {
    if (EMAIL.test(text)) failures.add("email_address_leak_detected");
    if (URL.test(text)) failures.add("url_leak_detected");
  });
}

function visitStrings(value, visitor) {
  if (typeof value === "string") visitor(value);
  else if (Array.isArray(value)) value.forEach((item) => visitStrings(item, visitor));
  else if (isObject(value)) Object.values(value).forEach((item) => visitStrings(item, visitor));
}

function exactKeys(value, expected) {
  return isObject(value) && canonicalJson(Object.keys(value).sort()) === canonicalJson([...expected].sort());
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

function optionalUnix(value) {
  return value === null || nonNegativeInteger(value);
}
