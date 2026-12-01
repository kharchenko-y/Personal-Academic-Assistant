import { canonicalJson, sha256 } from "../canonical.js";
import { fingerprintEmailSemanticCandidate } from "./email-semantic-review.js";
import { assertCanonicalTeamsMailSemanticCandidate } from "./teams-mail-semantic-intake.js";

export const TEAMS_MAIL_CANDIDATE_PROVENANCE_VERSION = "teams-mail-semantic-candidate-provenance-v1";
export const TEAMS_MAIL_CANDIDATE_NORMALIZATION_CONTRACT = "teams-mail-semantic-intake-v1";
export const TEAMS_MAIL_CANDIDATE_FAMILY = "teams_mail_semantic_candidate";
export const TEAMS_MAIL_CANDIDATE_VERSION = "teams-mail-semantic-candidate-v1";

const SHA256_RE = /^[a-f0-9]{64}$/;
const ORIGIN_STATES = new Set(["unproven"]);

export function createTeamsMailSemanticCandidateProvenance({
  candidate,
  normalizedNotice,
  recordedUnix,
} = {}) {
  const canonicalCandidate = assertCanonicalTeamsMailSemanticCandidate(candidate);
  const notice = normalizeNoticeBinding(normalizedNotice);
  assertCandidateNoticeBinding(canonicalCandidate, notice);
  const binding = Object.freeze({
    version: TEAMS_MAIL_CANDIDATE_PROVENANCE_VERSION,
    normalizationContract: TEAMS_MAIL_CANDIDATE_NORMALIZATION_CONTRACT,
    candidateFamily: TEAMS_MAIL_CANDIDATE_FAMILY,
    candidateVersion: TEAMS_MAIL_CANDIDATE_VERSION,
    candidateKeyHash: sha256(canonicalCandidate.candidateKey),
    candidateFingerprint: fingerprintEmailSemanticCandidate(canonicalCandidate),
    noticeFingerprint: notice.noticeFingerprint,
    gmailDeliveryIdentityHash: sha256(notice.deliveryKey),
    sourceMessageHash: notice.internetMessageIdHash,
    sourceBodyHash: notice.sourceBodyHash,
    evidenceHash: notice.evidenceHash,
    normalizerIdentity: canonicalCandidate.normalizerIdentity,
    originState: canonicalCandidate.originState,
    queryFamilyFingerprint: canonicalCandidate.queryFamilyFingerprint,
    semanticObservationFingerprint: canonicalCandidate.semanticObservationFingerprint,
    pathIndependentOriginFingerprint: null,
    crossPathOriginIdentityStatus: "unproven",
    independentOriginCorroborationAuthorized: false,
  });
  const provenanceEventKey = `teams-mail-candidate-provenance:${sha256(canonicalJson(binding)).slice(0, 48)}`;
  return Object.freeze({
    ...binding,
    provenanceEventKey,
    recordedUnix: requiredUnix(recordedUnix, "recordedUnix"),
    provenanceTrust: "offline_canonical_provenance_structure",
    sourceOriginVerified: false,
    contentTrust: "untrusted",
    instructionAuthority: "none",
    taskCreationAuthorized: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  });
}

export function normalizeTeamsMailSemanticCandidateProvenance(value) {
  if (!plainAuthorityObject(value)) throw invalid("Teams mail semantic candidate provenance is invalid");
  requireOwnFields(value, [
    "version",
    "normalizationContract",
    "candidateFamily",
    "candidateVersion",
    "candidateKeyHash",
    "candidateFingerprint",
    "noticeFingerprint",
    "gmailDeliveryIdentityHash",
    "sourceMessageHash",
    "sourceBodyHash",
    "evidenceHash",
    "normalizerIdentity",
    "originState",
    "queryFamilyFingerprint",
    "semanticObservationFingerprint",
    "pathIndependentOriginFingerprint",
    "crossPathOriginIdentityStatus",
    "independentOriginCorroborationAuthorized",
    "provenanceEventKey",
    "recordedUnix",
    "provenanceTrust",
    "sourceOriginVerified",
    "contentTrust",
    "instructionAuthority",
    "taskCreationAuthorized",
    "externalWriteAuthorized",
    "gmailWriteAuthorized",
    "absenceClaimAllowed",
    "teamsAbsenceClaimAllowed",
  ]);
  rejectAuthorityEscalation(value);
  if (value.version !== TEAMS_MAIL_CANDIDATE_PROVENANCE_VERSION
      || value.normalizationContract !== TEAMS_MAIL_CANDIDATE_NORMALIZATION_CONTRACT
      || value.candidateFamily !== TEAMS_MAIL_CANDIDATE_FAMILY
      || value.candidateVersion !== TEAMS_MAIL_CANDIDATE_VERSION) {
    throw invalid("Teams mail semantic candidate provenance version/contract is invalid");
  }
  const binding = Object.freeze({
    version: TEAMS_MAIL_CANDIDATE_PROVENANCE_VERSION,
    normalizationContract: TEAMS_MAIL_CANDIDATE_NORMALIZATION_CONTRACT,
    candidateFamily: TEAMS_MAIL_CANDIDATE_FAMILY,
    candidateVersion: TEAMS_MAIL_CANDIDATE_VERSION,
    candidateKeyHash: requiredHash(value.candidateKeyHash, "candidateKeyHash"),
    candidateFingerprint: requiredHash(value.candidateFingerprint, "candidateFingerprint"),
    noticeFingerprint: requiredHash(value.noticeFingerprint, "noticeFingerprint"),
    gmailDeliveryIdentityHash: requiredHash(value.gmailDeliveryIdentityHash, "gmailDeliveryIdentityHash"),
    sourceMessageHash: optionalHash(value.sourceMessageHash, "sourceMessageHash"),
    sourceBodyHash: requiredHash(value.sourceBodyHash, "sourceBodyHash"),
    evidenceHash: requiredHash(value.evidenceHash, "evidenceHash"),
    normalizerIdentity: requiredText(value.normalizerIdentity, 200, "normalizerIdentity"),
    originState: requiredEnum(value.originState, ORIGIN_STATES, "originState"),
    queryFamilyFingerprint: requiredHash(value.queryFamilyFingerprint, "queryFamilyFingerprint"),
    semanticObservationFingerprint: requiredHash(value.semanticObservationFingerprint, "semanticObservationFingerprint"),
    pathIndependentOriginFingerprint: requiredNull(value.pathIndependentOriginFingerprint, "pathIndependentOriginFingerprint"),
    crossPathOriginIdentityStatus: requiredExact(value.crossPathOriginIdentityStatus, "unproven", "crossPathOriginIdentityStatus"),
    independentOriginCorroborationAuthorized: requiredFalse(
      value.independentOriginCorroborationAuthorized,
      "independentOriginCorroborationAuthorized",
    ),
  });
  const expectedKey = `teams-mail-candidate-provenance:${sha256(canonicalJson(binding)).slice(0, 48)}`;
  if (value.provenanceEventKey !== expectedKey) {
    throw invalid("Teams mail semantic candidate provenance key does not match binding", "teams_mail_candidate_provenance_integrity_mismatch");
  }
  if (value.provenanceTrust !== "offline_canonical_provenance_structure" || value.sourceOriginVerified !== false) {
    throw invalid(
      "Offline Teams provenance cannot claim trusted journal or verified-origin authority",
      "teams_mail_trusted_authority_unavailable",
    );
  }
  return Object.freeze({
    ...binding,
    provenanceEventKey: expectedKey,
    recordedUnix: requiredUnix(value.recordedUnix, "recordedUnix"),
    provenanceTrust: "offline_canonical_provenance_structure",
    sourceOriginVerified: false,
    contentTrust: "untrusted",
    instructionAuthority: "none",
    taskCreationAuthorized: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  });
}

export function normalizeTeamsMailSemanticCandidateProvenanceRecord(value) {
  if (!plainAuthorityObject(value)) {
    throw invalid("Teams mail semantic candidate provenance record is invalid", "invalid_teams_mail_candidate_provenance_record");
  }
  if (!Object.prototype.hasOwnProperty.call(value, "provenanceSequence")) {
    throw invalid("Teams mail provenance sequence must be an own property", "invalid_teams_mail_candidate_provenance_sequence");
  }
  const event = normalizeTeamsMailSemanticCandidateProvenance(value);
  if (!Number.isSafeInteger(value.provenanceSequence) || value.provenanceSequence <= 0) {
    throw invalid("Teams mail semantic candidate provenance sequence is invalid", "invalid_teams_mail_candidate_provenance_sequence");
  }
  return Object.freeze({
    ...event,
    provenanceSequence: value.provenanceSequence,
    provenanceTrust: "untrusted_structural_record",
    trustedAuthorityAvailable: false,
  });
}

export function findTeamsMailSemanticCandidateProvenance() {
  // TEAMS-1M-A has no durable verified Teams provenance journal.
  // Structural records must never become correlation authority.
  return null;
}

function normalizeNoticeBinding(value) {
  if (!plain(value) || value.version !== "teams-missed-activity-email-v1") {
    throw invalid("Teams mail provenance requires canonical Teams missed-activity normalization");
  }
  return Object.freeze({
    deliveryKey: requiredText(value.deliveryKey, 600, "deliveryKey"),
    noticeFingerprint: requiredHash(value.noticeFingerprint, "noticeFingerprint"),
    internetMessageIdHash: optionalHash(value.internetMessageIdHash, "internetMessageIdHash"),
    sourceBodyHash: requiredHash(value.sourceBodyHash, "sourceBodyHash"),
    evidenceHash: requiredHash(value.evidenceHash, "evidenceHash"),
    teamsSignalKey: requiredText(value.teamsSignal?.signalKey, 200, "teamsSignal.signalKey"),
    teamsSignalFingerprint: requiredHash(value.teamsSignal?.contentFingerprint, "teamsSignal.contentFingerprint"),
  });
}

function assertCandidateNoticeBinding(candidate, notice) {
  if (candidate.sourceSemanticFamily !== "teams-missed-activity-email-v1"
      || candidate.deliveryKey !== notice.deliveryKey
      || candidate.noticeFingerprint !== notice.noticeFingerprint
      || candidate.internetMessageIdHash !== notice.internetMessageIdHash
      || candidate.sourceBodyHash !== notice.sourceBodyHash
      || candidate.evidenceHash !== notice.evidenceHash
      || candidate.teamsSignalKey !== notice.teamsSignalKey
      || candidate.teamsSignalFingerprint !== notice.teamsSignalFingerprint) {
    throw invalid("Teams mail semantic candidate does not match its canonical normalized notice", "provenance_invalid");
  }
}

function isVerifiedProvenanceModel(model) {
  return Boolean(model)
    && model.version === "teams-mail-semantic-candidate-provenance-read-model-v1"
    && model.status === "verified"
    && model.durableStateValid === true
    && model.candidateProvenanceAvailable === true
    && Array.isArray(model.records);
}

function rejectAuthorityEscalation(value) {
  for (const [key, expected] of [
    ["provenanceTrust", "offline_canonical_provenance_structure"],
    ["contentTrust", "untrusted"],
    ["instructionAuthority", "none"],
    ["taskCreationAuthorized", false],
    ["externalWriteAuthorized", false],
    ["gmailWriteAuthorized", false],
    ["absenceClaimAllowed", false],
    ["teamsAbsenceClaimAllowed", false],
  ]) {
    if (Object.prototype.hasOwnProperty.call(value, key) && value[key] !== expected) {
      throw invalid("Teams mail candidate provenance contains forbidden authority escalation");
    }
  }
}

function plain(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function plainAuthorityObject(value) {
  if (!plain(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requireOwnFields(value, fields) {
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(value, field)) {
      throw invalid(`Teams mail provenance field ${field} must be an own property`);
    }
  }
}

function requiredNull(value, label) {
  if (value !== null) throw invalid(`${label} must remain null in TEAMS-1M-A`);
  return null;
}

function requiredExact(value, expected, label) {
  if (value !== expected) throw invalid(`${label} is invalid`);
  return value;
}

function requiredFalse(value, label) {
  if (value !== false) throw invalid(`${label} must remain false in TEAMS-1M-A`);
  return false;
}

function requiredText(value, max, label) {
  if (typeof value !== "string") throw invalid(`${label} is required`);
  const normalized = value.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > max) throw invalid(`${label} is invalid`);
  return normalized;
}

function requiredHash(value, label) {
  const normalized = requiredText(value, 64, label);
  if (!SHA256_RE.test(normalized)) throw invalid(`${label} is invalid`);
  return normalized;
}

function optionalHash(value, label) {
  if (value === undefined || value === null) return null;
  return requiredHash(value, label);
}

function requiredEnum(value, allowed, label) {
  if (!allowed.has(value)) throw invalid(`${label} is invalid`);
  return value;
}

function requiredUnix(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw invalid(`${label} must be a non-negative safe integer`);
  return value;
}

function invalid(message, code = "provenance_invalid") {
  return new TeamsMailSemanticCandidateProvenanceError(message, code);
}

export class TeamsMailSemanticCandidateProvenanceError extends Error {
  constructor(message, code = "provenance_invalid") {
    super(message);
    this.name = "TeamsMailSemanticCandidateProvenanceError";
    this.code = code;
  }
}
