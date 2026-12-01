import { sha256 } from "../canonical.js";

const HEALTH_STATES = new Set(["healthy", "healthy_content_limited", "degraded", "unavailable", "unknown"]);
const CONTENT_COVERAGES = new Set(["complete", "limited", "unknown"]);
const CREDENTIAL_STATES = new Set(["present", "absent", "unknown"]);
const FORWARDING_STATES = new Set(["verified", "unknown", "stale", "unavailable"]);
const RETRYABLE_ERRORS = new Set([
  "rate_limited",
  "transient_provider_error",
  "network_error",
]);
const KNOWN_ERROR_CODES = new Set([
  "authentication_required",
  "permission_denied",
  "rate_limited",
  "transient_provider_error",
  "network_error",
  "response_too_large",
  "transport_response_too_large",
  "malformed_provider_response",
  "pagination_limit_reached",
  "external_body_part_unavailable",
  "read_contract_violation",
  "configuration_error",
]);
const RATE_LIMIT_REASONS = new Set([
  "ratelimitexceeded",
  "userratelimitexceeded",
  "dailylimitexceeded",
  "quotaexceeded",
]);
const MAX_RETRY_DELAY_MS = 5_000;

export function classifyGmailReadError(error) {
  if (typeof error?.code === "string" && KNOWN_ERROR_CODES.has(error.code)) return error.code;

  const status = numericStatus(error);
  const reason = providerReason(error);
  if (status === 401) return "authentication_required";
  if ((status === 403 || status === 429) && RATE_LIMIT_REASONS.has(reason)) return "rate_limited";
  if (status === 429) return "rate_limited";
  if (status === 403) return "permission_denied";
  if ([500, 502, 503, 504].includes(status)) return "transient_provider_error";
  if (error?.name === "AbortError" || error?.name === "TimeoutError" || error?.network === true) return "network_error";
  return "malformed_provider_response";
}

export function gmailReadonlyRetryDecision({
  errorCode,
  attempt,
  maxRetries = 2,
  baseDelayMs = 500,
} = {}) {
  if (typeof errorCode !== "string") throw new TypeError("errorCode is required");
  if (!Number.isInteger(attempt) || attempt < 0) throw new TypeError("attempt must be a non-negative integer");
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 4) {
    throw new RangeError("maxRetries must be between 0 and 4");
  }
  if (!Number.isInteger(baseDelayMs) || baseDelayMs < 0 || baseDelayMs > MAX_RETRY_DELAY_MS) {
    throw new RangeError("baseDelayMs must be between 0 and 5000");
  }

  const retry = RETRYABLE_ERRORS.has(errorCode) && attempt < maxRetries;
  return Object.freeze({
    retry,
    delayMs: retry ? Math.min(baseDelayMs * (2 ** attempt), MAX_RETRY_DELAY_MS) : 0,
    reason: retry ? "bounded_read_retry" : "do_not_retry",
  });
}

export function buildGmailAcquisitionHeartbeat({
  checkedAtUnix,
  credentialsState = "unknown",
  forwardingState = "unknown",
  poll = null,
  lastSuccessfulPollUnix = null,
} = {}) {
  assertUnix(checkedAtUnix, "checkedAtUnix");
  if (!CREDENTIAL_STATES.has(credentialsState)) throw new TypeError("credentialsState is invalid");
  if (!FORWARDING_STATES.has(forwardingState)) throw new TypeError("forwardingState is invalid");
  if (lastSuccessfulPollUnix !== null) assertUnix(lastSuccessfulPollUnix, "lastSuccessfulPollUnix");

  const normalizedPoll = normalizePollSummary(poll);
  const state = deriveHealthState({ credentialsState, poll: normalizedPoll });
  if (!HEALTH_STATES.has(state)) throw new Error("Internal Gmail health state is invalid");

  const successfulUnix = normalizedPoll?.pollSucceeded && normalizedPoll.scopeComplete
    ? normalizedPoll.pollStartedUnix
    : lastSuccessfulPollUnix;

  // Enumeration coverage (receipts + checkpoint) and content coverage (bodies) are separate
  // (H2.1). A content assessment exists only for a completed enumeration of this window.
  const enumerationComplete = normalizedPoll !== null
    && normalizedPoll.pollSucceeded && normalizedPoll.scopeComplete
    && !normalizedPoll.paginationTruncated && !normalizedPoll.responseTruncated;
  const contentCoverage = enumerationComplete ? normalizedPoll.contentCoverage : "unknown";
  const contentLimitedMessages = enumerationComplete ? normalizedPoll.contentLimitedMessages : null;

  const durable = {
    version: "gmail-readonly-health-v2",
    state,
    checkedAtUnix,
    lastSuccessfulPollUnix: successfulUnix,
    credentialsState,
    forwardingState,
    pollSucceeded: normalizedPoll?.pollSucceeded ?? false,
    zeroMatchingMessages: normalizedPoll?.zeroMatchingMessages ?? false,
    scopeComplete: normalizedPoll?.scopeComplete ?? false,
    bodyCoverageLimited: normalizedPoll?.bodyCoverageLimited ?? false,
    paginationTruncated: normalizedPoll?.paginationTruncated ?? false,
    responseTruncated: normalizedPoll?.responseTruncated ?? false,
    matchedMessages: normalizedPoll?.matchedMessages ?? 0,
    acquiredMessages: normalizedPoll?.acquiredMessages ?? 0,
    duplicateProviderIds: normalizedPoll?.duplicateProviderIds ?? 0,
    queryFamilyIds: Object.freeze(normalizedPoll?.queryFamilyIds ?? []),
    queryPlanFingerprint: normalizedPoll?.queryPlanFingerprint ?? null,
    previousCheckpointUnix: normalizedPoll?.previousCheckpointUnix ?? null,
    nextCheckpointUnix: normalizedPoll?.nextCheckpointUnix ?? null,
    checkpointAdvanced: normalizedPoll?.checkpointAdvanced ?? false,
    enumerationComplete,
    contentCoverage,
    contentLimitedMessages,
    failureCode: normalizedPoll?.errorCode ?? (credentialsState === "absent" ? "authentication_required" : null),
    coverageClaim: "gmail_query_scope_only",
    providerContentTrust: "untrusted",
    instructionAuthority: "none",
    externalWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  };

  return Object.freeze({
    ...durable,
    healthFingerprint: sha256(durable),
  });
}

function deriveHealthState({ credentialsState, poll }) {
  if (credentialsState === "absent") return "unavailable";
  if (!poll) return credentialsState === "unknown" ? "unknown" : "unknown";
  if (!poll.pollSucceeded) {
    if (["authentication_required", "permission_denied"].includes(poll.errorCode)) return "unavailable";
    return "degraded";
  }
  if (!poll.scopeComplete || poll.paginationTruncated || poll.responseTruncated) return "degraded";
  if (poll.contentCoverage === "complete") return "healthy";
  if (poll.contentCoverage === "limited") return "healthy_content_limited";
  return "degraded";
}

function normalizePollSummary(poll) {
  if (poll === null || poll === undefined) return null;
  if (!poll || typeof poll !== "object") throw new TypeError("poll must be an object or null");
  if (poll.version !== "gmail-readonly-poll-v1") throw new TypeError("Unsupported Gmail poll version");
  if (typeof poll.pollSucceeded !== "boolean") throw new TypeError("pollSucceeded must be boolean");
  if (typeof poll.scopeComplete !== "boolean") throw new TypeError("scopeComplete must be boolean");
  if (typeof poll.zeroMatchingMessages !== "boolean") throw new TypeError("zeroMatchingMessages must be boolean");
  if (typeof poll.paginationTruncated !== "boolean") throw new TypeError("paginationTruncated must be boolean");
  if (typeof poll.responseTruncated !== "boolean") throw new TypeError("responseTruncated must be boolean");
  if (typeof poll.bodyCoverageLimited !== "boolean") throw new TypeError("bodyCoverageLimited must be boolean");
  assertUnix(poll.pollStartedUnix, "poll.pollStartedUnix");
  optionalUnix(poll.previousCheckpointUnix, "poll.previousCheckpointUnix");
  optionalUnix(poll.nextCheckpointUnix, "poll.nextCheckpointUnix");
  if (typeof poll.checkpointAdvanced !== "boolean") throw new TypeError("checkpointAdvanced must be boolean");
  if (!Number.isInteger(poll.matchedMessages) || poll.matchedMessages < 0) throw new TypeError("matchedMessages is invalid");
  if (!Number.isInteger(poll.acquiredMessages) || poll.acquiredMessages < 0) throw new TypeError("acquiredMessages is invalid");
  if (!Number.isInteger(poll.duplicateProviderIds) || poll.duplicateProviderIds < 0) throw new TypeError("duplicateProviderIds is invalid");
  if (!Array.isArray(poll.queryFamilyIds) || poll.queryFamilyIds.some((value) => typeof value !== "string")) {
    throw new TypeError("queryFamilyIds is invalid");
  }
  if (poll.queryPlanFingerprint !== null && typeof poll.queryPlanFingerprint !== "string") {
    throw new TypeError("queryPlanFingerprint is invalid");
  }
  if (poll.errorCode !== null && typeof poll.errorCode !== "string") throw new TypeError("errorCode is invalid");
  // Content assessment of the window. A poll object without it (older shape) is "unknown" unless it
  // proves complete content, so it can never become healthy_content_limited by default.
  let contentCoverage;
  let contentLimitedMessages;
  if (poll.contentCoverage === undefined && poll.contentLimitedMessages === undefined) {
    // Older poll shape. It can be represented only when it proves complete content; a complete
    // enumeration with limited content but no count cannot be written as v2 (the v2 validator would
    // reject it), so it is refused explicitly before any row is formed.
    const enumerationComplete = poll.pollSucceeded && poll.scopeComplete && !poll.paginationTruncated && !poll.responseTruncated;
    if (enumerationComplete && poll.bodyCoverageLimited) {
      throw new TypeError("Legacy Gmail poll without a content count cannot be represented in health v2");
    }
    contentCoverage = enumerationComplete ? "complete" : "unknown";
    contentLimitedMessages = enumerationComplete ? 0 : null;
  } else {
    contentCoverage = poll.contentCoverage;
    contentLimitedMessages = poll.contentLimitedMessages;
    if (!CONTENT_COVERAGES.has(contentCoverage)) throw new TypeError("contentCoverage is invalid");
    if (contentCoverage === "unknown" ? contentLimitedMessages !== null
      : !Number.isInteger(contentLimitedMessages) || contentLimitedMessages < 0
        || (contentCoverage === "complete") !== (contentLimitedMessages === 0)
        || contentLimitedMessages > poll.acquiredMessages) {
      throw new TypeError("contentLimitedMessages is inconsistent with contentCoverage");
    }
  }

  return {
    pollSucceeded: poll.pollSucceeded,
    scopeComplete: poll.scopeComplete,
    zeroMatchingMessages: poll.zeroMatchingMessages,
    paginationTruncated: poll.paginationTruncated,
    responseTruncated: poll.responseTruncated,
    bodyCoverageLimited: poll.bodyCoverageLimited,
    pollStartedUnix: poll.pollStartedUnix,
    previousCheckpointUnix: poll.previousCheckpointUnix,
    nextCheckpointUnix: poll.nextCheckpointUnix,
    checkpointAdvanced: poll.checkpointAdvanced,
    matchedMessages: poll.matchedMessages,
    acquiredMessages: poll.acquiredMessages,
    duplicateProviderIds: poll.duplicateProviderIds,
    queryFamilyIds: [...new Set(poll.queryFamilyIds)].sort(),
    queryPlanFingerprint: poll.queryPlanFingerprint,
    errorCode: poll.errorCode,
    contentCoverage,
    contentLimitedMessages,
  };
}

function numericStatus(error) {
  const candidates = [error?.status, error?.response?.status, error?.response?.data?.error?.code];
  for (const candidate of candidates) {
    const value = Number(candidate);
    if (Number.isInteger(value) && value >= 100 && value <= 599) return value;
  }
  return null;
}

function providerReason(error) {
  const candidates = [
    error?.reason,
    error?.response?.data?.error?.errors?.[0]?.reason,
    error?.errors?.[0]?.reason,
  ];
  const value = candidates.find((candidate) => typeof candidate === "string" && candidate.length > 0);
  return value ? value.replace(/[^a-z]/gi, "").toLowerCase() : "";
}

function assertUnix(value, field) {
  if (!Number.isInteger(value) || value < 0) throw new TypeError(`${field} must be a non-negative integer`);
}

function optionalUnix(value, field) {
  if (value === null || value === undefined) return null;
  assertUnix(value, field);
  return value;
}
