import { sha256 } from "../canonical.js";

const REVIEW_DECISIONS = new Set(["approve", "reject", "supersede"]);
const REVIEW_SCOPES = new Set(["none", "semantic_reference", "academic_correlation"]);
const COMMITMENT_KINDS = new Set([
  "deadline",
  "required_action",
  "schedule_change",
  "location_change",
  "cancellation",
  "announcement",
]);
const MAX_REVIEWER = 240;
const MAX_REASON = 600;
const SHA256_RE = /^[a-f0-9]{64}$/;

export function fingerprintEmailSemanticCandidate(candidate) {
  return sha256(describeCandidate(candidate).fingerprintInput);
}

export function createEmailSemanticReviewDecision({
  candidate,
  decision,
  scope = "none",
  reviewedBy,
  reviewedUnix,
  reason = null,
} = {}) {
  const descriptor = describeCandidate(candidate);
  const normalizedDecision = normalizeEnum(decision, REVIEW_DECISIONS, "decision");
  const normalizedScope = normalizeEnum(scope, REVIEW_SCOPES, "scope");
  validateDecisionScope(normalizedDecision, normalizedScope, descriptor.maxScope);
  const reviewer = boundedText(reviewedBy, MAX_REVIEWER, "reviewedBy", true);
  const when = requiredUnix(reviewedUnix, "reviewedUnix");
  const why = boundedText(reason, MAX_REASON, "reason", false);
  const candidateFingerprint = sha256(descriptor.fingerprintInput);
  const identity = {
    version: "email-semantic-review-decision-v1",
    candidateFamily: descriptor.family,
    candidateKey: descriptor.key,
    candidateFingerprint,
    decision: normalizedDecision,
    scope: normalizedScope,
    reviewedBy: reviewer,
    reviewedUnix: when,
    reason: why,
  };
  const reviewDecisionKey = `email-review:${sha256(identity).slice(0, 48)}`;
  return Object.freeze({
    ...identity,
    reviewDecisionKey,
    contentTrust: "untrusted",
    instructionAuthority: "none",
    semanticReferenceAuthorized: normalizedDecision === "approve" && normalizedScope !== "none",
    academicCorrelationAuthorized: normalizedDecision === "approve" && normalizedScope === "academic_correlation",
    taskCreationAuthorized: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  });
}

export function normalizeEmailSemanticReviewDecision(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("Review decision is invalid", "invalid_email_semantic_review");
  rejectAuthorityEscalation(value);
  if (value.version !== "email-semantic-review-decision-v1") throw invalid("Review decision version is invalid", "invalid_email_semantic_review");
  const candidateFamily = boundedText(value.candidateFamily, 80, "candidateFamily", true);
  const candidateKey = boundedText(value.candidateKey, 600, "candidateKey", true);
  const candidateFingerprint = boundedText(value.candidateFingerprint, 64, "candidateFingerprint", true);
  if (!SHA256_RE.test(candidateFingerprint)) throw invalid("Candidate fingerprint is invalid", "invalid_email_semantic_review_fingerprint");
  const decision = normalizeEnum(value.decision, REVIEW_DECISIONS, "decision");
  const scope = normalizeEnum(value.scope, REVIEW_SCOPES, "scope");
  if (decision === "approve" && scope === "none") throw invalid("Approval requires a semantic scope", "invalid_email_semantic_review_scope");
  if (decision !== "approve" && scope !== "none") throw invalid("Non-approval review must use scope none", "invalid_email_semantic_review_scope");
  const reviewedBy = boundedText(value.reviewedBy, MAX_REVIEWER, "reviewedBy", true);
  const reviewedUnix = requiredUnix(value.reviewedUnix, "reviewedUnix");
  const reason = boundedText(value.reason, MAX_REASON, "reason", false);
  const identity = {
    version: "email-semantic-review-decision-v1",
    candidateFamily,
    candidateKey,
    candidateFingerprint,
    decision,
    scope,
    reviewedBy,
    reviewedUnix,
    reason,
  };
  const expectedKey = `email-review:${sha256(identity).slice(0, 48)}`;
  if (value.reviewDecisionKey !== expectedKey) throw invalid("Review decision fingerprint does not match content", "email_semantic_review_integrity_mismatch");
  return Object.freeze({
    ...identity,
    reviewDecisionKey: expectedKey,
    contentTrust: "untrusted",
    instructionAuthority: "none",
    semanticReferenceAuthorized: decision === "approve" && scope !== "none",
    academicCorrelationAuthorized: decision === "approve" && scope === "academic_correlation",
    taskCreationAuthorized: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  });
}

export function resolveEmailSemanticReview({ candidate, reviewDecisions = [] } = {}) {
  if (!Array.isArray(reviewDecisions)) throw new TypeError("reviewDecisions must be an array");
  const descriptor = describeCandidate(candidate);
  const candidateFingerprint = sha256(descriptor.fingerprintInput);
  const normalized = reviewDecisions.map(normalizeEmailSemanticReviewDecision);
  const relevant = dedupeDecisions(normalized.filter((item) => item.candidateFamily === descriptor.family && item.candidateKey === descriptor.key));
  if (relevant.length === 0) return resolution(descriptor, candidateFingerprint, "pending_review", null, ["explicit_review_required"]);

  relevant.sort((a, b) => b.reviewedUnix - a.reviewedUnix || b.reviewDecisionKey.localeCompare(a.reviewDecisionKey));
  const latestUnix = relevant[0].reviewedUnix;
  const latest = relevant.filter((item) => item.reviewedUnix === latestUnix);
  if (latest.length !== 1) return resolution(descriptor, candidateFingerprint, "ambiguous_review", null, ["ambiguous_latest_review"]);

  const chosen = latest[0];
  if (chosen.candidateFingerprint !== candidateFingerprint) {
    return resolution(descriptor, candidateFingerprint, "stale_review", chosen, ["candidate_changed_since_review"]);
  }
  if (chosen.decision === "reject") return resolution(descriptor, candidateFingerprint, "rejected", chosen, ["review_rejected"]);
  if (chosen.decision === "supersede") return resolution(descriptor, candidateFingerprint, "superseded", chosen, ["review_superseded"]);
  if (scopeRank(chosen.scope) > scopeRank(descriptor.maxScope)) {
    return resolution(descriptor, candidateFingerprint, "invalid_review_scope", chosen, ["review_scope_exceeds_candidate_authority"]);
  }
  return resolution(
    descriptor,
    candidateFingerprint,
    chosen.scope === "academic_correlation" ? "approved_for_correlation" : "approved_for_reference",
    chosen,
    [],
  );
}

export function selectEmailSemanticCandidatesForAcademicCorrelation({ candidates = [], reviewDecisions = [] } = {}) {
  if (!Array.isArray(candidates)) throw new TypeError("candidates must be an array");
  if (!Array.isArray(reviewDecisions)) throw new TypeError("reviewDecisions must be an array");
  const normalizedDecisions = reviewDecisions.map(normalizeEmailSemanticReviewDecision);
  const authorized = [];
  const blocked = [];
  for (const candidate of candidates) {
    const outcome = resolveEmailSemanticReview({ candidate, reviewDecisions: normalizedDecisions });
    if (outcome.academicCorrelationAuthorized) {
      const decision = normalizedDecisions.find((item) => item.reviewDecisionKey === outcome.reviewDecisionKey);
      if (!decision) {
        throw invalid(
          "Authorized review resolution has no matching integrity-valid decision",
          "email_semantic_review_resolution_inconsistent",
        );
      }
      authorized.push(Object.freeze({ candidate, reviewDecision: decision, review: outcome }));
    } else {
      blocked.push(Object.freeze({
        candidateFamily: outcome.candidateFamily,
        candidateKey: outcome.candidateKey,
        state: outcome.state,
        limitationCodes: outcome.limitationCodes,
      }));
    }
  }
  return Object.freeze({
    version: "email-semantic-correlation-selection-v1",
    authorized: Object.freeze(authorized),
    blocked: Object.freeze(blocked),
    summary: Object.freeze({
      candidates: candidates.length,
      authorized: authorized.length,
      blocked: blocked.length,
    }),
    taskCreationAuthorized: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  });
}

export class EmailSemanticReviewError extends Error {
  constructor(message, code = "email_semantic_review_error") {
    super(message);
    this.name = "EmailSemanticReviewError";
    this.code = code;
  }
}

function describeCandidate(candidate) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) throw invalid("Email semantic candidate is invalid", "invalid_email_semantic_candidate");
  rejectAuthorityEscalation(candidate);
  if (candidate.reviewState !== "needs_review") throw invalid("Email semantic candidate is not awaiting review", "email_semantic_candidate_not_reviewable");
  if (candidate.contentTrust !== "untrusted") throw invalid("Email semantic candidate trust state is invalid", "email_semantic_candidate_trust_invalid");
  if (candidate.instructionAuthority !== "none") throw invalid("Email semantic candidate instruction authority is invalid", "email_semantic_candidate_authority_invalid");
  if (candidate.externalWriteAuthorized !== false || candidate.taskCreated !== false) {
    throw invalid("Email semantic candidate contains forbidden action authority", "email_semantic_candidate_authority_invalid");
  }

  if (candidate.version === "email-notice-v1" && typeof candidate.noticeKey === "string") {
    return Object.freeze({
      family: "email_notice",
      key: requiredKey(candidate.noticeKey, "noticeKey"),
      maxScope: "semantic_reference",
      fingerprintInput: Object.freeze({
        family: "email_notice",
        version: candidate.version,
        noticeKey: candidate.noticeKey,
        account: textOrNull(candidate.account),
        receivedUnix: optionalUnix(candidate.receivedUnix),
        subjectHash: hashOrNull(candidate.subjectHash),
        senderDomain: textOrNull(candidate.senderDomain),
        senderAddressHash: hashOrNull(candidate.senderAddressHash),
        noticeClass: textOrNull(candidate.noticeClass),
        attentionClass: textOrNull(candidate.attentionClass),
        title: textOrNull(candidate.title),
        dueUnix: optionalUnix(candidate.dueUnix),
        startsUnix: optionalUnix(candidate.startsUnix),
        endsUnix: optionalUnix(candidate.endsUnix),
        happenedUnix: optionalUnix(candidate.happenedUnix),
        pointInTime: candidate.pointInTime === true,
        evidenceHash: hashOrNull(candidate.evidenceHash),
        sourceBodyHash: hashOrNull(candidate.sourceBodyHash),
        sourceUrls: stringArray(candidate.sourceUrls),
        obligation: textOrNull(candidate.obligation),
        contentTrust: candidate.contentTrust,
        instructionAuthority: candidate.instructionAuthority,
      }),
    });
  }

  if (candidate.version === "teams-missed-activity-email-v1" && typeof candidate.deliveryKey === "string") {
    if (!candidate.academicChangeCandidate || candidate.academicChangeCandidate.reviewState !== "needs_review") {
      throw invalid("Teams mail candidate lacks a reviewable academic change", "email_semantic_candidate_not_reviewable");
    }
    if (candidate.academicChangeCandidate.contentTrust !== "untrusted" || candidate.academicChangeCandidate.externalWriteAuthorized !== false) {
      throw invalid("Teams academic change authority is invalid", "email_semantic_candidate_authority_invalid");
    }
    return Object.freeze({
      family: "teams_missed_activity_email",
      key: requiredKey(candidate.deliveryKey, "deliveryKey"),
      maxScope: "academic_correlation",
      fingerprintInput: Object.freeze({
        family: "teams_missed_activity_email",
        version: candidate.version,
        deliveryKey: candidate.deliveryKey,
        noticeFingerprint: hashOrNull(candidate.noticeFingerprint),
        academicChangeFingerprint: hashOrNull(candidate.academicChangeFingerprint),
        receivedUnix: optionalUnix(candidate.receivedUnix),
        subjectHash: hashOrNull(candidate.subjectHash),
        senderDomain: textOrNull(candidate.senderDomain),
        senderAddressHash: hashOrNull(candidate.senderAddressHash),
        forwardingMarkerObserved: candidate.forwardingMarkerObserved === true,
        teamsSignalKey: textOrNull(candidate.teamsSignal?.signalKey),
        teamsSignalFingerprint: hashOrNull(candidate.teamsSignal?.contentFingerprint),
        changeCandidateKey: textOrNull(candidate.academicChangeCandidate?.candidateKey),
        changeType: textOrNull(candidate.academicChangeCandidate?.changeType),
        courseName: textOrNull(candidate.academicChangeCandidate?.courseName),
        title: textOrNull(candidate.academicChangeCandidate?.title),
        newStartsUnix: optionalUnix(candidate.academicChangeCandidate?.newStartsUnix),
        newEndsUnix: optionalUnix(candidate.academicChangeCandidate?.newEndsUnix),
        newDeadlineUnix: optionalUnix(candidate.academicChangeCandidate?.newDeadlineUnix),
        newLocation: textOrNull(candidate.academicChangeCandidate?.newLocation),
        evidenceRef: textOrNull(candidate.academicChangeCandidate?.evidenceRef),
        evidenceHash: hashOrNull(candidate.evidenceHash),
        sourceBodyHash: hashOrNull(candidate.sourceBodyHash),
        sourceHtmlHash: hashOrNull(candidate.sourceHtmlHash),
        contentTrust: candidate.contentTrust,
        instructionAuthority: candidate.instructionAuthority,
      }),
    });
  }

  if (candidate.version === "teams-mail-semantic-candidate-v1" && typeof candidate.candidateKey === "string") {
    if (candidate.bridge !== "mail_bridge"
        || candidate.sourceSemanticFamily !== "teams-missed-activity-email-v1"
        || candidate.originState !== "unproven"
        || candidate.pathIndependentOriginFingerprint !== null
        || candidate.crossPathOriginIdentityStatus !== "unproven"
        || candidate.independentOriginCorroborationAuthorized !== false) {
      throw invalid("Teams mail semantic candidate source binding is invalid", "email_semantic_candidate_authority_invalid");
    }
    return Object.freeze({
      family: "teams_mail_semantic_candidate",
      key: requiredKey(candidate.candidateKey, "candidateKey"),
      maxScope: "academic_correlation",
      fingerprintInput: Object.freeze({
        family: "teams_mail_semantic_candidate",
        version: candidate.version,
        candidateKey: candidate.candidateKey,
        normalizerIdentity: textOrNull(candidate.normalizerIdentity),
        sourceSemanticFamily: candidate.sourceSemanticFamily,
        bridge: candidate.bridge,
        deliveryKey: textOrNull(candidate.deliveryKey),
        noticeFingerprint: hashOrNull(candidate.noticeFingerprint),
        internetMessageIdHash: hashOrNull(candidate.internetMessageIdHash),
        receivedUnix: optionalUnix(candidate.receivedUnix),
        publishedUnix: optionalUnix(candidate.publishedUnix),
        originState: candidate.originState,
        queryFamilyFingerprint: hashOrNull(candidate.queryFamilyFingerprint),
        semanticObservationFingerprint: hashOrNull(candidate.semanticObservationFingerprint),
        pathIndependentOriginFingerprint: candidate.pathIndependentOriginFingerprint,
        crossPathOriginIdentityStatus: candidate.crossPathOriginIdentityStatus,
        independentOriginCorroborationAuthorized: false,
        kind: textOrNull(candidate.kind),
        title: textOrNull(candidate.title),
        courseHint: textOrNull(candidate.courseHint),
        teamName: textOrNull(candidate.teamName),
        channelName: textOrNull(candidate.channelName),
        dueUnix: optionalUnix(candidate.dueUnix),
        startsUnix: optionalUnix(candidate.startsUnix),
        endsUnix: optionalUnix(candidate.endsUnix),
        location: textOrNull(candidate.location),
        optional: candidate.optional === true,
        evidenceHash: hashOrNull(candidate.evidenceHash),
        sourceBodyHash: hashOrNull(candidate.sourceBodyHash),
        teamsSignalKey: textOrNull(candidate.teamsSignalKey),
        teamsSignalFingerprint: hashOrNull(candidate.teamsSignalFingerprint),
        contentTrust: candidate.contentTrust,
        instructionAuthority: candidate.instructionAuthority,
      }),
    });
  }

  if (candidate.version === "academic-email-commitment-v1"
      && typeof candidate.candidateKey === "string" && COMMITMENT_KINDS.has(candidate.kind)) {
    for (const teamsOnlyField of [
      "bridge",
      "sourceSemanticFamily",
      "deliveryKey",
      "noticeFingerprint",
      "teamsSignalKey",
      "teamsSignalFingerprint",
      "originState",
      "queryFamilyFingerprint",
      "semanticObservationFingerprint",
      "crossPathOriginIdentityStatus",
      "independentOriginCorroborationAuthorized",
    ]) {
      if (Object.prototype.hasOwnProperty.call(candidate, teamsOnlyField)) {
        throw invalid("Cross-family Teams candidate relabeling is forbidden", "email_semantic_candidate_family_mismatch");
      }
    }
    return Object.freeze({
      family: "academic_email_commitment",
      key: requiredKey(candidate.candidateKey, "candidateKey"),
      maxScope: "academic_correlation",
      fingerprintInput: Object.freeze({
        family: "academic_email_commitment",
        version: candidate.version,
        candidateKey: candidate.candidateKey,
        account: textOrNull(candidate.account),
        receivedUnix: optionalUnix(candidate.receivedUnix),
        subjectHash: hashOrNull(candidate.subjectHash),
        senderDomain: textOrNull(candidate.senderDomain),
        senderAddressHash: hashOrNull(candidate.senderAddressHash),
        kind: candidate.kind,
        title: textOrNull(candidate.title),
        courseHint: textOrNull(candidate.courseHint),
        location: textOrNull(candidate.location),
        dueUnix: optionalUnix(candidate.dueUnix),
        startsUnix: optionalUnix(candidate.startsUnix),
        endsUnix: optionalUnix(candidate.endsUnix),
        evidenceHash: hashOrNull(candidate.evidenceHash),
        sourceBodyHash: hashOrNull(candidate.sourceBodyHash),
        sourceUrls: stringArray(candidate.sourceUrls),
        extractionReason: textOrNull(candidate.extractionReason),
        contentTrust: candidate.contentTrust,
        instructionAuthority: candidate.instructionAuthority,
      }),
    });
  }

  throw invalid("Unsupported email semantic candidate family", "unsupported_email_semantic_candidate");
}

function resolution(descriptor, candidateFingerprint, state, decision, limitationCodes) {
  const approvedReference = state === "approved_for_reference" || state === "approved_for_correlation";
  const approvedCorrelation = state === "approved_for_correlation";
  return Object.freeze({
    version: "email-semantic-review-resolution-v1",
    candidateFamily: descriptor.family,
    candidateKey: descriptor.key,
    candidateFingerprint,
    state,
    reviewDecisionKey: decision?.reviewDecisionKey ?? null,
    reviewedBy: decision?.reviewedBy ?? null,
    reviewedUnix: decision?.reviewedUnix ?? null,
    semanticReferenceAuthorized: approvedReference,
    academicCorrelationAuthorized: approvedCorrelation,
    contentTrust: "untrusted",
    instructionAuthority: "none",
    limitationCodes: Object.freeze([...limitationCodes]),
    taskCreationAuthorized: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  });
}

function dedupeDecisions(values) {
  const map = new Map();
  for (const item of values) map.set(item.reviewDecisionKey, item);
  return [...map.values()];
}

function validateDecisionScope(decision, scope, maxScope) {
  if (decision === "approve") {
    if (scope === "none") throw invalid("Approval requires a semantic scope", "invalid_email_semantic_review_scope");
    if (scopeRank(scope) > scopeRank(maxScope)) throw invalid("Review scope exceeds candidate authority", "email_semantic_review_scope_exceeded");
    return;
  }
  if (scope !== "none") throw invalid("Reject/supersede review must use scope none", "invalid_email_semantic_review_scope");
}

function scopeRank(value) {
  if (value === "academic_correlation") return 2;
  if (value === "semantic_reference") return 1;
  return 0;
}

function rejectAuthorityEscalation(value) {
  for (const field of [
    "externalWriteAuthorized",
    "gmailWriteAuthorized",
    "taskCreationAuthorized",
    "absenceClaimAllowed",
    "teamsAbsenceClaimAllowed",
  ]) {
    if (value?.[field] === true) throw invalid(`Forbidden authority field ${field}`, "email_semantic_authority_escalation");
  }
}

function normalizeEnum(value, allowed, field) {
  if (typeof value !== "string" || !allowed.has(value)) throw invalid(`${field} is invalid`, "invalid_email_semantic_review");
  return value;
}

function requiredKey(value, field) {
  return boundedText(value, 600, field, true);
}

function boundedText(value, maxLength, field, required) {
  if (value === undefined || value === null || value === "") {
    if (required) throw invalid(`${field} is required`, "invalid_email_semantic_review");
    return null;
  }
  if (typeof value !== "string") throw invalid(`${field} must be text`, "invalid_email_semantic_review");
  const normalized = value.normalize("NFKC").replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > maxLength) throw invalid(`${field} is empty or too large`, "invalid_email_semantic_review");
  return normalized;
}

function textOrNull(value) {
  if (typeof value !== "string") return null;
  const normalized = value.normalize("NFKC").replace(/\s+/g, " ").trim();
  return normalized || null;
}

function requiredUnix(value, field) {
  if (!Number.isInteger(value) || value < 0) throw invalid(`${field} must be a non-negative integer`, "invalid_email_semantic_review_time");
  return value;
}

function optionalUnix(value) {
  if (value === undefined || value === null) return null;
  return requiredUnix(value, "candidate timestamp");
}

function hashOrNull(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !SHA256_RE.test(value)) throw invalid("Candidate hash is invalid", "invalid_email_semantic_candidate_hash");
  return value;
}

function stringArray(value) {
  if (value === undefined || value === null) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > 20) throw invalid("Candidate string list is invalid", "invalid_email_semantic_candidate");
  return Object.freeze(value.map((item) => boundedText(item, 2_000, "candidate list item", true)));
}

function invalid(message, code) {
  return new EmailSemanticReviewError(message, code);
}