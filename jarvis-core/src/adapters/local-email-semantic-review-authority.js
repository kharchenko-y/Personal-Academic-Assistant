import { canonicalJson, sha256 } from "../canonical.js";
import {
  createEmailSemanticReviewAuthorityEvent,
  normalizeEmailSemanticReviewAuthorityEvent,
} from "../academic/email-semantic-review-authority.js";

export const EMAIL_REVIEW_AUTHORITY_SOURCE = "local_operator_review";
export const EMAIL_REVIEW_AUTHORITY_SCOPE = "email_semantic_review_authority";
export const EMAIL_REVIEW_AUTHORITY_ENTITY_TYPE = "email_semantic_review_authority_event";
export const EMAIL_REVIEW_AUTHORITY_DOCUMENT_VERSION = 2;
export const EMAIL_REVIEW_AUTHORITY_MODE = "local_operator_authority_journal_v2";

export function createLocalEmailSemanticReviewAuthorityAdapter({
  store,
  account = "local",
  reviewDecision,
  candidateProvenance,
  now = Date.now,
} = {}) {
  if (!store || typeof store.getProjectionScope !== "function" || typeof store.getCurrentEntities !== "function") {
    throw new TypeError("email semantic review authority store is required");
  }
  if (!account || typeof account !== "string") throw new TypeError("email semantic review authority account is required");
  if (!reviewDecision || typeof reviewDecision !== "object") throw new TypeError("reviewDecision is required");
  if (!candidateProvenance || typeof candidateProvenance !== "object") throw new TypeError("candidateProvenance is required");
  if (typeof now !== "function") throw new TypeError("now must be a function");

  const identity = Object.freeze({
    sourceType: EMAIL_REVIEW_AUTHORITY_SOURCE,
    sourceAccount: account,
    scope: EMAIL_REVIEW_AUTHORITY_SCOPE,
  });

  return Object.freeze({
    sourceType: EMAIL_REVIEW_AUTHORITY_SOURCE,
    sourceAccount: account,
    readOnly: true,
    async read() {
      const projection = store.getProjectionScope(identity);
      if (!projection || !["uninitialized", "verified"].includes(projection.status)) {
        throw new LocalEmailSemanticReviewAuthorityError(
          "Trusted review authority journal is not in a state that permits append",
          "email_semantic_review_authority_source_not_verified",
        );
      }

      const current = store.getCurrentEntities(identity);
      if (projection.status === "uninitialized" && current.length !== 0) {
        throw new LocalEmailSemanticReviewAuthorityError(
          "Uninitialized review authority journal contains durable entities",
          "email_semantic_review_authority_state_invalid",
        );
      }

      const existing = current.map(validateExistingRow);
      const proposed = createEmailSemanticReviewAuthorityEvent({
        reviewDecision,
        candidateProvenance,
        recordedUnix: Math.floor(now() / 1000),
      });
      const matching = existing.find((item) => item.event.authorityEventKey === proposed.authorityEventKey) || null;

      if (matching && !sameAuthorityBinding(matching.event, proposed)) {
        throw new LocalEmailSemanticReviewAuthorityError(
          "Existing review authority event disagrees with the proposed immutable binding",
          "email_semantic_review_authority_binding_mismatch",
        );
      }

      const observedUnix = Math.floor(now() / 1000);
      const items = existing.map((item) => ({
        entityType: EMAIL_REVIEW_AUTHORITY_ENTITY_TYPE,
        entityKey: item.event.authorityEventKey,
        payload: item.event,
        evidence: item.evidence,
      }));

      if (!matching) {
        items.push({
          entityType: EMAIL_REVIEW_AUTHORITY_ENTITY_TYPE,
          entityKey: proposed.authorityEventKey,
          payload: proposed,
          evidence: buildEvidence(proposed),
        });
      }

      items.sort((a, b) => a.entityKey.localeCompare(b.entityKey));
      return Object.freeze({
        complete: true,
        cursor: Object.freeze({
          document_version: EMAIL_REVIEW_AUTHORITY_DOCUMENT_VERSION,
          authority_mode: EMAIL_REVIEW_AUTHORITY_MODE,
          authority_count: items.length,
          observed_unix: observedUnix,
        }),
        items: Object.freeze(items),
      });
    },
  });
}

export class LocalEmailSemanticReviewAuthorityError extends Error {
  constructor(message, code = "local_email_semantic_review_authority_error", cause) {
    super(message, { cause });
    this.name = "LocalEmailSemanticReviewAuthorityError";
    this.code = code;
  }
}

function validateExistingRow(row) {
  if (!row || typeof row !== "object"
      || row.entityType !== EMAIL_REVIEW_AUTHORITY_ENTITY_TYPE
      || typeof row.entityKey !== "string"
      || row.verificationStatus !== "verified"
      || !row.payload || typeof row.payload !== "object" || Array.isArray(row.payload)
      || typeof row.contentHash !== "string"
      || sha256(canonicalJson(row.payload)) !== row.contentHash) {
    throw new LocalEmailSemanticReviewAuthorityError(
      "Existing review authority journal row failed its durable contract",
      "email_semantic_review_authority_state_invalid",
    );
  }

  let event;
  try {
    event = normalizeEmailSemanticReviewAuthorityEvent(row.payload);
  } catch (cause) {
    throw new LocalEmailSemanticReviewAuthorityError(
      "Existing review authority event failed integrity validation",
      cause?.code || "email_semantic_review_authority_state_invalid",
      cause,
    );
  }
  if (canonicalJson(event) !== canonicalJson(row.payload) || row.entityKey !== event.authorityEventKey) {
    throw new LocalEmailSemanticReviewAuthorityError(
      "Existing review authority event is not canonical",
      "email_semantic_review_authority_state_invalid",
    );
  }
  validateEvidence(row.evidence, event);
  return Object.freeze({ event, evidence: Object.freeze({ ...row.evidence }) });
}

function buildEvidence(event) {
  return Object.freeze({
    source: "local_email_semantic_review_authority",
    documentVersion: EMAIL_REVIEW_AUTHORITY_DOCUMENT_VERSION,
    authorityMode: EMAIL_REVIEW_AUTHORITY_MODE,
    authorityEventKey: event.authorityEventKey,
    reviewDecisionKeyHash: sha256(event.reviewDecisionKey),
    reviewDecisionHash: event.reviewDecisionHash,
    candidateFamily: event.candidateFamily,
    candidateKeyHash: event.candidateKeyHash,
    candidateFingerprint: event.candidateFingerprint,
    candidateProvenanceEventKey: event.candidateProvenanceEventKey,
    candidateProvenanceSequence: event.candidateProvenanceSequence,
    decision: event.decision,
    scope: event.scope,
    recordedUnix: event.recordedUnix,
  });
}

function validateEvidence(evidence, event) {
  const expected = buildEvidence(event);
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)
      || canonicalJson(evidence) !== canonicalJson(expected)) {
    throw new LocalEmailSemanticReviewAuthorityError(
      "Existing review authority evidence failed its binding contract",
      "email_semantic_review_authority_evidence_invalid",
    );
  }
}

function sameAuthorityBinding(a, b) {
  return a.authorityEventKey === b.authorityEventKey
    && a.reviewDecisionKey === b.reviewDecisionKey
    && a.reviewDecisionHash === b.reviewDecisionHash
    && a.candidateFamily === b.candidateFamily
    && a.candidateKeyHash === b.candidateKeyHash
    && a.candidateFingerprint === b.candidateFingerprint
    && a.candidateProvenanceEventKey === b.candidateProvenanceEventKey
    && a.candidateProvenanceSequence === b.candidateProvenanceSequence
    && a.decision === b.decision
    && a.scope === b.scope;
}
