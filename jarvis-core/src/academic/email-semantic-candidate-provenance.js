import { canonicalJson, sha256 } from "../canonical.js";
import { assertCanonicalAcademicEmailCommitment } from "./email-commitments.js";
import { fingerprintEmailSemanticCandidate } from "./email-semantic-review.js";

export const EMAIL_SEMANTIC_CANDIDATE_PROVENANCE_VERSION = "email-semantic-candidate-provenance-v1";
export const EMAIL_SEMANTIC_CANDIDATE_NORMALIZATION_CONTRACT = "academic-email-commitment-normalizer-v1";

const SHA256_RE = /^[a-f0-9]{64}$/;

export function createEmailSemanticCandidateProvenance({ candidate, recordedUnix } = {}) {
  const commitment = assertCanonicalAcademicEmailCommitment(candidate);
  const when = requiredUnix(recordedUnix, "recordedUnix");
  const binding = Object.freeze({
    version: EMAIL_SEMANTIC_CANDIDATE_PROVENANCE_VERSION,
    normalizationContract: EMAIL_SEMANTIC_CANDIDATE_NORMALIZATION_CONTRACT,
    candidateFamily: "academic_email_commitment",
    candidateVersion: commitment.version,
    candidateKeyHash: sha256(commitment.candidateKey),
    candidateFingerprint: fingerprintEmailSemanticCandidate(commitment),
    accountHash: sha256(commitment.account),
    messageIdHash: sha256(commitment.messageId),
    threadIdHash: sha256(commitment.threadId),
    sourceBodyHash: requiredHash(commitment.sourceBodyHash, "sourceBodyHash"),
    evidenceHash: requiredHash(commitment.evidenceHash, "evidenceHash"),
  });
  const provenanceEventKey = `email-candidate-provenance:${sha256(canonicalJson(binding)).slice(0, 48)}`;
  return Object.freeze({
    ...binding,
    provenanceEventKey,
    recordedUnix: when,
    provenanceTrust: "trusted_local_normalizer_journal",
    contentTrust: "untrusted",
    instructionAuthority: "none",
    taskCreationAuthorized: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  });
}

export function normalizeEmailSemanticCandidateProvenance(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalid("Email semantic candidate provenance is invalid", "invalid_email_semantic_candidate_provenance");
  }
  rejectAuthorityEscalation(value);
  if (value.version !== EMAIL_SEMANTIC_CANDIDATE_PROVENANCE_VERSION
      || value.normalizationContract !== EMAIL_SEMANTIC_CANDIDATE_NORMALIZATION_CONTRACT
      || value.candidateFamily !== "academic_email_commitment"
      || value.candidateVersion !== "academic-email-commitment-v1") {
    throw invalid("Email semantic candidate provenance version/contract is invalid", "invalid_email_semantic_candidate_provenance");
  }
  const candidateKeyHash = requiredHash(value.candidateKeyHash, "candidateKeyHash");
  const candidateFingerprint = requiredHash(value.candidateFingerprint, "candidateFingerprint");
  const accountHash = requiredHash(value.accountHash, "accountHash");
  const messageIdHash = requiredHash(value.messageIdHash, "messageIdHash");
  const threadIdHash = requiredHash(value.threadIdHash, "threadIdHash");
  const sourceBodyHash = requiredHash(value.sourceBodyHash, "sourceBodyHash");
  const evidenceHash = requiredHash(value.evidenceHash, "evidenceHash");
  const binding = Object.freeze({
    version: EMAIL_SEMANTIC_CANDIDATE_PROVENANCE_VERSION,
    normalizationContract: EMAIL_SEMANTIC_CANDIDATE_NORMALIZATION_CONTRACT,
    candidateFamily: "academic_email_commitment",
    candidateVersion: "academic-email-commitment-v1",
    candidateKeyHash,
    candidateFingerprint,
    accountHash,
    messageIdHash,
    threadIdHash,
    sourceBodyHash,
    evidenceHash,
  });
  const expectedKey = `email-candidate-provenance:${sha256(canonicalJson(binding)).slice(0, 48)}`;
  if (value.provenanceEventKey !== expectedKey) {
    throw invalid("Email semantic candidate provenance key does not match binding", "email_semantic_candidate_provenance_integrity_mismatch");
  }
  return Object.freeze({
    ...binding,
    provenanceEventKey: expectedKey,
    recordedUnix: requiredUnix(value.recordedUnix, "recordedUnix"),
    provenanceTrust: "trusted_local_normalizer_journal",
    contentTrust: "untrusted",
    instructionAuthority: "none",
    taskCreationAuthorized: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  });
}

export function normalizeEmailSemanticCandidateProvenanceRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalid("Email semantic candidate provenance record is invalid", "invalid_email_semantic_candidate_provenance_record");
  }
  const event = normalizeEmailSemanticCandidateProvenance(value);
  if (!Number.isSafeInteger(value.provenanceSequence) || value.provenanceSequence <= 0) {
    throw invalid("Email semantic candidate provenance sequence is invalid", "invalid_email_semantic_candidate_provenance_sequence");
  }
  return Object.freeze({ ...event, provenanceSequence: value.provenanceSequence });
}

export function findEmailSemanticCandidateProvenance({
  provenanceReadModel,
  candidateFamily,
  candidateKey,
  candidateFingerprint,
} = {}) {
  if (!isVerifiedProvenanceModel(provenanceReadModel)) return null;
  if (typeof candidateKey !== "string" || candidateKey.length === 0) return null;
  if (typeof candidateFingerprint !== "string" || !SHA256_RE.test(candidateFingerprint)) return null;
  const candidateKeyHash = sha256(candidateKey);
  const matches = provenanceReadModel.records
    .map(normalizeEmailSemanticCandidateProvenanceRecord)
    .filter((record) => record.candidateFamily === candidateFamily
      && record.candidateKeyHash === candidateKeyHash
      && record.candidateFingerprint === candidateFingerprint);
  if (matches.length !== 1) return null;
  return matches[0];
}

export class EmailSemanticCandidateProvenanceError extends Error {
  constructor(message, code = "email_semantic_candidate_provenance_error", cause) {
    super(message, { cause });
    this.name = "EmailSemanticCandidateProvenanceError";
    this.code = code;
  }
}

function isVerifiedProvenanceModel(model) {
  return Boolean(model)
    && model.version === "email-semantic-candidate-provenance-read-model-v1"
    && model.status === "verified"
    && model.durableStateValid === true
    && model.candidateProvenanceAvailable === true
    && Array.isArray(model.records);
}

function rejectAuthorityEscalation(value) {
  for (const [key, expected] of [
    ["contentTrust", "untrusted"],
    ["instructionAuthority", "none"],
    ["taskCreationAuthorized", false],
    ["externalWriteAuthorized", false],
    ["gmailWriteAuthorized", false],
    ["absenceClaimAllowed", false],
    ["teamsAbsenceClaimAllowed", false],
  ]) {
    if (Object.prototype.hasOwnProperty.call(value, key) && value[key] !== expected) {
      throw invalid("Email semantic candidate provenance contains forbidden authority escalation", "email_semantic_candidate_provenance_authority_escalation");
    }
  }
}

function requiredHash(value, label) {
  if (typeof value !== "string" || !SHA256_RE.test(value)) {
    throw invalid(`${label} is invalid`, "invalid_email_semantic_candidate_provenance");
  }
  return value;
}

function requiredUnix(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalid(`${label} must be a non-negative safe integer`, "invalid_email_semantic_candidate_provenance_time");
  }
  return value;
}

function invalid(message, code, cause) {
  return new EmailSemanticCandidateProvenanceError(message, code, cause);
}
