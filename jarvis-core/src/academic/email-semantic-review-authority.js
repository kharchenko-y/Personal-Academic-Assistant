import { canonicalJson, sha256 } from "../canonical.js";
import {
  findEmailSemanticCandidateProvenance,
  normalizeEmailSemanticCandidateProvenanceRecord,
} from "./email-semantic-candidate-provenance.js";
import { TEAMS_MAIL_CANDIDATE_FAMILY } from "./teams-mail-semantic-candidate-provenance.js";
import {
  normalizeEmailSemanticReviewDecision,
  resolveEmailSemanticReview,
} from "./email-semantic-review.js";

export const EMAIL_REVIEW_AUTHORITY_EVENT_VERSION = "email-semantic-review-authority-event-v2";
export const EMAIL_REVIEW_AUTHORITY_ORIGIN = "local_operator_gate_v2";

const SHA256_RE = /^[a-f0-9]{64}$/;
const LEGACY_TRUSTED_CANDIDATE_FAMILIES = new Set([
  "email_notice",
  "teams_missed_activity_email",
  "academic_email_commitment",
]);

export function createEmailSemanticReviewAuthorityEvent({
  reviewDecision,
  candidateProvenance,
  recordedUnix,
} = {}) {
  const decision = normalizeEmailSemanticReviewDecision(reviewDecision);
  if (decision.candidateFamily === TEAMS_MAIL_CANDIDATE_FAMILY) {
    throw invalid(
      "Trusted Teams mail review authority is unavailable in TEAMS-1M-A",
      "teams_mail_trusted_authority_unavailable",
    );
  }
  const provenance = normalizeEmailSemanticCandidateProvenanceRecord(candidateProvenance);
  assertDecisionProvenanceBinding(decision, provenance);
  const when = requiredUnix(recordedUnix, "recordedUnix");
  const reviewDecisionHash = sha256(canonicalJson(decision));
  const binding = Object.freeze({
    version: EMAIL_REVIEW_AUTHORITY_EVENT_VERSION,
    authorityOrigin: EMAIL_REVIEW_AUTHORITY_ORIGIN,
    reviewDecisionKey: decision.reviewDecisionKey,
    reviewDecisionHash,
    candidateFamily: decision.candidateFamily,
    candidateKeyHash: sha256(decision.candidateKey),
    candidateFingerprint: decision.candidateFingerprint,
    candidateProvenanceEventKey: provenance.provenanceEventKey,
    candidateProvenanceSequence: provenance.provenanceSequence,
    decision: decision.decision,
    scope: decision.scope,
  });
  const authorityEventKey = `email-review-authority:${sha256(binding).slice(0, 48)}`;
  return Object.freeze({
    ...binding,
    authorityEventKey,
    recordedUnix: when,
    authorityTrust: "trusted_local_operator_journal",
    candidateProvenanceTrust: "trusted_local_normalizer_journal",
    instructionAuthority: "none",
    taskCreationAuthorized: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  });
}

export function normalizeEmailSemanticReviewAuthorityEvent(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalid("Email semantic review authority event is invalid", "invalid_email_semantic_review_authority");
  }
  rejectAuthorityEscalation(value);
  if (value.version !== EMAIL_REVIEW_AUTHORITY_EVENT_VERSION
      || value.authorityOrigin !== EMAIL_REVIEW_AUTHORITY_ORIGIN) {
    throw invalid("Email semantic review authority event version/origin is invalid", "invalid_email_semantic_review_authority");
  }
  const candidateFamily = requiredText(value.candidateFamily, 80, "candidateFamily");
  if (candidateFamily === TEAMS_MAIL_CANDIDATE_FAMILY) {
    throw invalid(
      "Trusted Teams mail review authority is unavailable in TEAMS-1M-A",
      "teams_mail_trusted_authority_unavailable",
    );
  }
  if (!LEGACY_TRUSTED_CANDIDATE_FAMILIES.has(candidateFamily)) {
    throw invalid(
      "Email semantic review authority candidate family is unsupported",
      "invalid_email_semantic_review_authority_family",
    );
  }
  const reviewDecisionKey = requiredText(value.reviewDecisionKey, 600, "reviewDecisionKey");
  const reviewDecisionHash = requiredHash(value.reviewDecisionHash, "reviewDecisionHash");
  const candidateKeyHash = requiredHash(value.candidateKeyHash, "candidateKeyHash");
  const candidateFingerprint = requiredHash(value.candidateFingerprint, "candidateFingerprint");
  const candidateProvenanceEventKey = requiredText(value.candidateProvenanceEventKey, 200, "candidateProvenanceEventKey");
  const candidateProvenanceSequence = requiredPositiveSequence(value.candidateProvenanceSequence, "candidateProvenanceSequence");
  const decision = requiredEnum(value.decision, new Set(["approve", "reject", "supersede"]), "decision");
  const scope = requiredEnum(value.scope, new Set(["none", "semantic_reference", "academic_correlation"]), "scope");
  if (decision === "approve" && scope === "none") {
    throw invalid("Approved authority event requires semantic scope", "invalid_email_semantic_review_authority_scope");
  }
  if (decision !== "approve" && scope !== "none") {
    throw invalid("Non-approval authority event must use scope none", "invalid_email_semantic_review_authority_scope");
  }
  const recordedUnix = requiredUnix(value.recordedUnix, "recordedUnix");
  const binding = Object.freeze({
    version: EMAIL_REVIEW_AUTHORITY_EVENT_VERSION,
    authorityOrigin: EMAIL_REVIEW_AUTHORITY_ORIGIN,
    reviewDecisionKey,
    reviewDecisionHash,
    candidateFamily,
    candidateKeyHash,
    candidateFingerprint,
    candidateProvenanceEventKey,
    candidateProvenanceSequence,
    decision,
    scope,
  });
  const expectedKey = `email-review-authority:${sha256(binding).slice(0, 48)}`;
  if (value.authorityEventKey !== expectedKey) {
    throw invalid("Email semantic review authority key does not match binding", "email_semantic_review_authority_integrity_mismatch");
  }
  return Object.freeze({
    ...binding,
    authorityEventKey: expectedKey,
    recordedUnix,
    authorityTrust: "trusted_local_operator_journal",
    candidateProvenanceTrust: "trusted_local_normalizer_journal",
    instructionAuthority: "none",
    taskCreationAuthorized: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  });
}

export function normalizeEmailSemanticReviewAuthorityRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalid("Email semantic review authority record is invalid", "invalid_email_semantic_review_authority_record");
  }
  const event = normalizeEmailSemanticReviewAuthorityEvent(value);
  if (!Number.isSafeInteger(value.authoritySequence) || value.authoritySequence <= 0) {
    throw invalid("Email semantic review authority sequence is invalid", "invalid_email_semantic_review_authority_sequence");
  }
  return Object.freeze({ ...event, authoritySequence: value.authoritySequence });
}

export function resolveTrustedEmailSemanticReview({
  candidate,
  reviewDecisions = [],
  authorityReadModel,
  candidateProvenanceReadModel,
} = {}) {
  if (!Array.isArray(reviewDecisions)) throw new TypeError("reviewDecisions must be an array");
  const pending = resolveEmailSemanticReview({ candidate, reviewDecisions: [] });
  const decisions = reviewDecisions.map(normalizeEmailSemanticReviewDecision);

  if (pending.candidateFamily === TEAMS_MAIL_CANDIDATE_FAMILY) {
    return trustedResolution(pending, {
      state: "teams_mail_trusted_authority_unavailable",
      decision: null,
      authority: null,
      provenanceVerified: false,
      limitationCodes: ["teams_mail_trusted_authority_unavailable"],
    });
  }

  if (!isVerifiedAuthorityModel(authorityReadModel)) {
    return trustedResolution(pending, {
      state: "review_authority_unavailable",
      decision: null,
      authority: null,
      provenanceVerified: false,
      limitationCodes: ["trusted_review_authority_required"],
    });
  }

  let records;
  try {
    records = authorityReadModel.records.map(normalizeEmailSemanticReviewAuthorityRecord);
  } catch (cause) {
    throw invalid(
      "Verified authority model contains an invalid authority record",
      cause?.code || "invalid_email_semantic_review_authority_record",
      cause,
    );
  }

  const candidateKeyHash = sha256(pending.candidateKey);
  const relevant = records.filter((record) => (
    record.candidateFamily === pending.candidateFamily
    && record.candidateKeyHash === candidateKeyHash
  ));
  if (relevant.length === 0) {
    return trustedResolution(pending, {
      state: "pending_trusted_review",
      decision: null,
      authority: null,
      provenanceVerified: false,
      limitationCodes: ["trusted_review_authority_required"],
    });
  }

  relevant.sort((a, b) => b.authoritySequence - a.authoritySequence
    || b.authorityEventKey.localeCompare(a.authorityEventKey));
  const latestSequence = relevant[0].authoritySequence;
  const latest = relevant.filter((record) => record.authoritySequence === latestSequence);
  if (latest.length !== 1) {
    return trustedResolution(pending, {
      state: "ambiguous_review_authority",
      decision: null,
      authority: null,
      provenanceVerified: false,
      limitationCodes: ["ambiguous_latest_review_authority"],
    });
  }

  const authority = latest[0];
  const decision = decisions.find((item) => item.reviewDecisionKey === authority.reviewDecisionKey) || null;
  if (!decision) {
    return trustedResolution(pending, {
      state: "review_authority_decision_missing",
      decision: null,
      authority,
      provenanceVerified: false,
      limitationCodes: ["authority_bound_review_decision_missing"],
    });
  }

  if (sha256(canonicalJson(decision)) !== authority.reviewDecisionHash
      || decision.candidateFamily !== authority.candidateFamily
      || sha256(decision.candidateKey) !== authority.candidateKeyHash
      || decision.candidateFingerprint !== authority.candidateFingerprint
      || decision.decision !== authority.decision
      || decision.scope !== authority.scope) {
    return trustedResolution(pending, {
      state: "review_authority_mismatch",
      decision,
      authority,
      provenanceVerified: false,
      limitationCodes: ["review_authority_binding_mismatch"],
    });
  }

  const provenance = findEmailSemanticCandidateProvenance({
    provenanceReadModel: candidateProvenanceReadModel,
    candidateFamily: decision.candidateFamily,
    candidateKey: decision.candidateKey,
    candidateFingerprint: decision.candidateFingerprint,
  });
  if (!provenance) {
    return trustedResolution(pending, {
      state: "candidate_provenance_unavailable",
      decision,
      authority,
      provenanceVerified: false,
      limitationCodes: ["verified_candidate_provenance_required"],
    });
  }
  if (provenance.provenanceEventKey !== authority.candidateProvenanceEventKey
      || provenance.provenanceSequence !== authority.candidateProvenanceSequence) {
    return trustedResolution(pending, {
      state: "candidate_provenance_mismatch",
      decision,
      authority,
      provenanceVerified: false,
      limitationCodes: ["candidate_provenance_authority_binding_mismatch"],
    });
  }

  const resolved = resolveEmailSemanticReview({ candidate, reviewDecisions: [decision] });
  return trustedResolution(resolved, {
    state: resolved.state,
    decision,
    authority,
    provenanceVerified: true,
    limitationCodes: resolved.limitationCodes,
  });
}

export class EmailSemanticReviewAuthorityError extends Error {
  constructor(message, code = "email_semantic_review_authority_error", cause) {
    super(message, { cause });
    this.name = "EmailSemanticReviewAuthorityError";
    this.code = code;
  }
}

function trustedResolution(base, {
  state,
  decision,
  authority,
  provenanceVerified,
  limitationCodes,
}) {
  const approvedReference = Boolean(authority) && provenanceVerified === true
    && (state === "approved_for_reference" || state === "approved_for_correlation");
  const approvedCorrelation = Boolean(authority) && provenanceVerified === true && state === "approved_for_correlation";
  return Object.freeze({
    version: "trusted-email-semantic-review-resolution-v2",
    candidateFamily: base.candidateFamily,
    candidateKey: base.candidateKey,
    candidateFingerprint: base.candidateFingerprint,
    state,
    reviewDecisionKey: decision?.reviewDecisionKey ?? null,
    reviewedBy: decision?.reviewedBy ?? null,
    reviewedUnix: decision?.reviewedUnix ?? null,
    authorityEventKey: authority?.authorityEventKey ?? null,
    authoritySequence: authority?.authoritySequence ?? null,
    authorityRecordedUnix: authority?.recordedUnix ?? null,
    authorityOrigin: authority?.authorityOrigin ?? null,
    authorityTrust: authority ? "trusted_local_operator_journal" : "none",
    candidateProvenanceEventKey: authority?.candidateProvenanceEventKey ?? null,
    candidateProvenanceSequence: authority?.candidateProvenanceSequence ?? null,
    candidateProvenanceTrust: provenanceVerified === true ? "trusted_local_normalizer_journal" : "none",
    orderingAuthority: authority ? "authority_sequence" : "none",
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

function assertDecisionProvenanceBinding(decision, provenance) {
  if (provenance.candidateFamily !== decision.candidateFamily
      || provenance.candidateKeyHash !== sha256(decision.candidateKey)
      || provenance.candidateFingerprint !== decision.candidateFingerprint) {
    throw invalid(
      "Review decision does not match the canonical candidate provenance record",
      "email_semantic_review_candidate_provenance_mismatch",
    );
  }
}

function isVerifiedAuthorityModel(model) {
  return Boolean(model)
    && model.version === "email-semantic-review-authority-read-model-v2"
    && model.status === "verified"
    && model.durableStateValid === true
    && model.correlationAuthorityAvailable === true
    && Array.isArray(model.records);
}

function rejectAuthorityEscalation(value) {
  for (const [key, expected] of [
    ["instructionAuthority", "none"],
    ["taskCreationAuthorized", false],
    ["externalWriteAuthorized", false],
    ["gmailWriteAuthorized", false],
    ["absenceClaimAllowed", false],
    ["teamsAbsenceClaimAllowed", false],
  ]) {
    if (Object.prototype.hasOwnProperty.call(value, key) && value[key] !== expected) {
      throw invalid("Email semantic review authority contains forbidden authority escalation", "email_semantic_review_authority_escalation");
    }
  }
  if (Object.prototype.hasOwnProperty.call(value, "candidateProvenanceTrust")
      && value.candidateProvenanceTrust !== "trusted_local_normalizer_journal") {
    throw invalid("Email semantic review authority candidate provenance trust is invalid", "email_semantic_review_authority_escalation");
  }
}

function requiredText(value, max, label) {
  if (typeof value !== "string") throw invalid(`${label} is required`, "invalid_email_semantic_review_authority");
  const normalized = value.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > max) throw invalid(`${label} is invalid`, "invalid_email_semantic_review_authority");
  return normalized;
}

function requiredHash(value, label) {
  const normalized = requiredText(value, 64, label);
  if (!SHA256_RE.test(normalized)) throw invalid(`${label} is invalid`, "invalid_email_semantic_review_authority");
  return normalized;
}

function requiredEnum(value, allowed, label) {
  if (!allowed.has(value)) throw invalid(`${label} is invalid`, "invalid_email_semantic_review_authority");
  return value;
}

function requiredPositiveSequence(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw invalid(`${label} must be a positive safe integer`, "invalid_email_semantic_review_authority_sequence");
  }
  return value;
}

function requiredUnix(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalid(`${label} must be a non-negative safe integer`, "invalid_email_semantic_review_authority_time");
  }
  return value;
}

function invalid(message, code, cause) {
  return new EmailSemanticReviewAuthorityError(message, code, cause);
}
