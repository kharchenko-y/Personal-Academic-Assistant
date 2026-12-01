import { canonicalJson, sha256 } from "../canonical.js";
import {
  createEmailSemanticCandidateProvenance,
  normalizeEmailSemanticCandidateProvenance,
} from "../academic/email-semantic-candidate-provenance.js";

export const EMAIL_CANDIDATE_PROVENANCE_SOURCE = "local_semantic_normalizer";
export const EMAIL_CANDIDATE_PROVENANCE_SCOPE = "email_semantic_candidate_provenance";
export const EMAIL_CANDIDATE_PROVENANCE_ENTITY_TYPE = "email_semantic_candidate_provenance_event";
export const EMAIL_CANDIDATE_PROVENANCE_DOCUMENT_VERSION = 1;
export const EMAIL_CANDIDATE_PROVENANCE_MODE = "local_normalizer_candidate_journal_v1";

export function createLocalEmailSemanticCandidateProvenanceAdapter({
  store,
  account = "local",
  candidate,
  now = Date.now,
} = {}) {
  if (!store || typeof store.getProjectionScope !== "function" || typeof store.getCurrentEntities !== "function") {
    throw new TypeError("email semantic candidate provenance store is required");
  }
  if (!account || typeof account !== "string") throw new TypeError("email semantic candidate provenance account is required");
  if (!candidate || typeof candidate !== "object") throw new TypeError("canonical candidate is required");
  if (typeof now !== "function") throw new TypeError("now must be a function");

  const identity = Object.freeze({
    sourceType: EMAIL_CANDIDATE_PROVENANCE_SOURCE,
    sourceAccount: account,
    scope: EMAIL_CANDIDATE_PROVENANCE_SCOPE,
  });

  return Object.freeze({
    sourceType: EMAIL_CANDIDATE_PROVENANCE_SOURCE,
    sourceAccount: account,
    readOnly: true,
    async read() {
      const projection = store.getProjectionScope(identity);
      if (!projection || !["uninitialized", "verified"].includes(projection.status)) {
        throw new LocalEmailSemanticCandidateProvenanceError(
          "Canonical candidate provenance journal is not in a state that permits append",
          "email_semantic_candidate_provenance_source_not_verified",
        );
      }
      const current = store.getCurrentEntities(identity);
      if (projection.status === "uninitialized" && current.length !== 0) {
        throw new LocalEmailSemanticCandidateProvenanceError(
          "Uninitialized candidate provenance journal contains durable entities",
          "email_semantic_candidate_provenance_state_invalid",
        );
      }

      const existing = current.map(validateExistingRow);
      const recordedUnix = Math.floor(now() / 1000);
      const proposed = createEmailSemanticCandidateProvenance({ candidate, recordedUnix });
      const matching = existing.find((item) => item.event.provenanceEventKey === proposed.provenanceEventKey) || null;
      if (matching && !sameProvenanceBinding(matching.event, proposed)) {
        throw new LocalEmailSemanticCandidateProvenanceError(
          "Existing candidate provenance event disagrees with the proposed immutable binding",
          "email_semantic_candidate_provenance_binding_mismatch",
        );
      }

      const items = existing.map((item) => ({
        entityType: EMAIL_CANDIDATE_PROVENANCE_ENTITY_TYPE,
        entityKey: item.event.provenanceEventKey,
        payload: item.event,
        evidence: item.evidence,
      }));
      if (!matching) {
        items.push({
          entityType: EMAIL_CANDIDATE_PROVENANCE_ENTITY_TYPE,
          entityKey: proposed.provenanceEventKey,
          payload: proposed,
          evidence: buildEvidence(proposed),
        });
      }
      items.sort((a, b) => a.entityKey.localeCompare(b.entityKey));
      return Object.freeze({
        complete: true,
        cursor: Object.freeze({
          document_version: EMAIL_CANDIDATE_PROVENANCE_DOCUMENT_VERSION,
          provenance_mode: EMAIL_CANDIDATE_PROVENANCE_MODE,
          provenance_count: items.length,
          observed_unix: recordedUnix,
        }),
        items: Object.freeze(items),
      });
    },
  });
}

export class LocalEmailSemanticCandidateProvenanceError extends Error {
  constructor(message, code = "local_email_semantic_candidate_provenance_error", cause) {
    super(message, { cause });
    this.name = "LocalEmailSemanticCandidateProvenanceError";
    this.code = code;
  }
}

function validateExistingRow(row) {
  if (!row || typeof row !== "object"
      || row.entityType !== EMAIL_CANDIDATE_PROVENANCE_ENTITY_TYPE
      || typeof row.entityKey !== "string"
      || row.verificationStatus !== "verified"
      || !row.payload || typeof row.payload !== "object" || Array.isArray(row.payload)
      || typeof row.contentHash !== "string"
      || sha256(canonicalJson(row.payload)) !== row.contentHash) {
    throw new LocalEmailSemanticCandidateProvenanceError(
      "Existing candidate provenance journal row failed its durable contract",
      "email_semantic_candidate_provenance_state_invalid",
    );
  }
  let event;
  try {
    event = normalizeEmailSemanticCandidateProvenance(row.payload);
  } catch (cause) {
    throw new LocalEmailSemanticCandidateProvenanceError(
      "Existing candidate provenance event failed integrity validation",
      cause?.code || "email_semantic_candidate_provenance_state_invalid",
      cause,
    );
  }
  if (canonicalJson(event) !== canonicalJson(row.payload) || row.entityKey !== event.provenanceEventKey) {
    throw new LocalEmailSemanticCandidateProvenanceError(
      "Existing candidate provenance event is not canonical",
      "email_semantic_candidate_provenance_state_invalid",
    );
  }
  validateEvidence(row.evidence, event);
  return Object.freeze({ event, evidence: Object.freeze({ ...row.evidence }) });
}

function buildEvidence(event) {
  return Object.freeze({
    source: "local_email_semantic_candidate_provenance",
    documentVersion: EMAIL_CANDIDATE_PROVENANCE_DOCUMENT_VERSION,
    provenanceMode: EMAIL_CANDIDATE_PROVENANCE_MODE,
    provenanceEventKey: event.provenanceEventKey,
    normalizationContract: event.normalizationContract,
    candidateFamily: event.candidateFamily,
    candidateVersion: event.candidateVersion,
    candidateKeyHash: event.candidateKeyHash,
    candidateFingerprint: event.candidateFingerprint,
    accountHash: event.accountHash,
    messageIdHash: event.messageIdHash,
    threadIdHash: event.threadIdHash,
    sourceBodyHash: event.sourceBodyHash,
    evidenceHash: event.evidenceHash,
    recordedUnix: event.recordedUnix,
  });
}

function validateEvidence(evidence, event) {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)
      || canonicalJson(evidence) !== canonicalJson(buildEvidence(event))) {
    throw new LocalEmailSemanticCandidateProvenanceError(
      "Existing candidate provenance evidence failed its binding contract",
      "email_semantic_candidate_provenance_evidence_invalid",
    );
  }
}

function sameProvenanceBinding(a, b) {
  return a.provenanceEventKey === b.provenanceEventKey
    && a.normalizationContract === b.normalizationContract
    && a.candidateFamily === b.candidateFamily
    && a.candidateVersion === b.candidateVersion
    && a.candidateKeyHash === b.candidateKeyHash
    && a.candidateFingerprint === b.candidateFingerprint
    && a.accountHash === b.accountHash
    && a.messageIdHash === b.messageIdHash
    && a.threadIdHash === b.threadIdHash
    && a.sourceBodyHash === b.sourceBodyHash
    && a.evidenceHash === b.evidenceHash;
}
