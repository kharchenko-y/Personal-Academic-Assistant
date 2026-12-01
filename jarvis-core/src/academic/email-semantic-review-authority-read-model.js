import { canonicalJson, sha256 } from "../canonical.js";
import {
  EMAIL_REVIEW_AUTHORITY_DOCUMENT_VERSION,
  EMAIL_REVIEW_AUTHORITY_ENTITY_TYPE,
  EMAIL_REVIEW_AUTHORITY_MODE,
  EMAIL_REVIEW_AUTHORITY_SCOPE,
  EMAIL_REVIEW_AUTHORITY_SOURCE,
} from "../adapters/local-email-semantic-review-authority.js";
import { normalizeEmailSemanticReviewAuthorityEvent } from "./email-semantic-review-authority.js";

export function buildEmailSemanticReviewAuthorityReadModel({ store, account } = {}) {
  if (!store) throw new TypeError("store is required");
  if (!account || typeof account !== "string") throw new TypeError("email semantic review authority account is required");

  const identity = Object.freeze({
    sourceType: EMAIL_REVIEW_AUTHORITY_SOURCE,
    sourceAccount: account,
    scope: EMAIL_REVIEW_AUTHORITY_SCOPE,
  });
  const projection = store.getProjectionScope(identity);
  const checkpoint = store.getCheckpoint(identity);
  const rows = store.getCurrentEntities(identity);
  const contract = validateAuthoritySnapshot({ rows, projection, checkpoint });
  const records = contract.valid
    ? Object.freeze(rows
      .map((row) => Object.freeze({
        ...normalizeEmailSemanticReviewAuthorityEvent(row.payload),
        authoritySequence: row.lastEventId,
      }))
      .sort((a, b) => a.authoritySequence - b.authoritySequence))
    : Object.freeze([]);
  const correlationAuthorityAvailable = contract.valid && projection.status === "verified";

  return Object.freeze({
    version: "email-semantic-review-authority-read-model-v2",
    identity,
    projection,
    checkpoint,
    status: projection.status === "uninitialized"
      ? "uninitialized"
      : contract.valid
        ? projection.status
        : "incomplete",
    durableStateValid: contract.valid,
    contractFailureCodes: contract.failureCodes,
    authorityCount: contract.valid ? records.length : null,
    records,
    correlationAuthorityAvailable,
    authorityTrust: correlationAuthorityAvailable ? "trusted_local_operator_journal" : "none",
    candidateProvenanceTrust: correlationAuthorityAvailable ? "trusted_local_normalizer_journal" : "none",
    orderingAuthority: correlationAuthorityAvailable ? "authority_sequence" : "none",
    instructionAuthority: "none",
    taskCreationAuthorized: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
    limitations: buildLimitations({ projection, contract }),
  });
}

function validateAuthoritySnapshot({ rows, projection, checkpoint }) {
  const failures = new Set();
  const initialized = projection?.status !== "uninitialized";

  if (!initialized) {
    if (rows.length !== 0) failures.add("uninitialized_authority_scope_contains_entities");
    if (checkpoint !== null) failures.add("uninitialized_authority_scope_has_checkpoint");
    return result(failures);
  }

  if (!projection || !["verified", "stale"].includes(projection.status)
      || typeof projection.lastCompleteRunId !== "string" || projection.lastCompleteRunId.length === 0
      || !isTimestamp(projection.updatedAt)) {
    failures.add("authority_projection_invalid");
  }

  const checkpointTimestampAligned = checkpoint && projection
    && isTimestamp(checkpoint.updatedAt) && isTimestamp(projection.updatedAt)
    && (projection.status === "stale"
      ? Date.parse(checkpoint.updatedAt) <= Date.parse(projection.updatedAt)
      : checkpoint.updatedAt === projection.updatedAt);
  if (!checkpoint || typeof checkpoint !== "object"
      || typeof checkpoint.lastCompleteRunId !== "string" || checkpoint.lastCompleteRunId.length === 0
      || !isTimestamp(checkpoint.updatedAt)
      || checkpoint.lastCompleteRunId !== projection?.lastCompleteRunId
      || !checkpointTimestampAligned) {
    failures.add("authority_checkpoint_invalid");
  }

  const cursor = checkpoint?.cursor;
  if (!cursor || typeof cursor !== "object"
      || cursor.document_version !== EMAIL_REVIEW_AUTHORITY_DOCUMENT_VERSION
      || cursor.authority_mode !== EMAIL_REVIEW_AUTHORITY_MODE
      || !Number.isInteger(cursor.observed_unix) || cursor.observed_unix < 0
      || !Number.isInteger(cursor.authority_count) || cursor.authority_count < 0
      || cursor.authority_count !== rows.length) {
    failures.add("authority_checkpoint_contract_invalid");
  }

  const keys = new Set();
  const sequences = new Set();
  for (const row of rows) {
    if (!row || typeof row !== "object"
        || row.entityType !== EMAIL_REVIEW_AUTHORITY_ENTITY_TYPE
        || typeof row.entityKey !== "string" || row.entityKey.length === 0
        || row.verificationStatus !== "verified"
        || typeof row.contentHash !== "string"
        || !row.payload || typeof row.payload !== "object" || Array.isArray(row.payload)
        || sha256(canonicalJson(row.payload)) !== row.contentHash
        || row.lastRunId !== projection?.lastCompleteRunId
        || !Number.isSafeInteger(row.lastEventId) || row.lastEventId <= 0) {
      failures.add("authority_entity_contract_invalid");
      continue;
    }

    let event;
    try {
      event = normalizeEmailSemanticReviewAuthorityEvent(row.payload);
    } catch {
      failures.add("authority_event_integrity_invalid");
      continue;
    }

    if (canonicalJson(event) !== canonicalJson(row.payload)) failures.add("authority_event_not_canonical");
    if (row.entityKey !== event.authorityEventKey) failures.add("authority_entity_key_mismatch");
    if (keys.has(row.entityKey)) failures.add("duplicate_authority_entity_key");
    keys.add(row.entityKey);
    if (sequences.has(row.lastEventId)) failures.add("duplicate_authority_sequence");
    sequences.add(row.lastEventId);

    if (!evidenceMatches(row.evidence, event)) failures.add("authority_evidence_contract_invalid");
  }

  return result(failures);
}

function evidenceMatches(evidence, event) {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return false;
  const expected = {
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
  };
  return canonicalJson(evidence) === canonicalJson(expected);
}

function result(failures) {
  return Object.freeze({
    valid: failures.size === 0,
    failureCodes: Object.freeze([...failures].sort()),
  });
}

function buildLimitations({ projection, contract }) {
  const limitations = [];
  if (!contract.valid) {
    limitations.push(limitation(
      "email_semantic_review_authority_state_invalid",
      "Trusted email review authority state failed its projection, checkpoint, entity, evidence, provenance binding or sequence contract.",
    ));
  }
  if (!projection || projection.status === "uninitialized") {
    limitations.push(limitation(
      "email_semantic_review_authority_uninitialized",
      "No trusted local operator authority event has been recorded.",
    ));
  } else if (projection.status === "stale") {
    limitations.push(limitation(
      "email_semantic_review_authority_stale",
      "The trusted review authority journal is stale; retained events cannot authorize correlation because a newer revocation may be missing.",
    ));
  } else if (projection.status !== "verified") {
    limitations.push(limitation(
      "email_semantic_review_authority_projection_unknown",
      "Trusted review authority projection status is not verified.",
    ));
  }
  return Object.freeze(limitations);
}

function limitation(code, message) {
  return Object.freeze({ source: "email_semantic_review_authority", code, message });
}

function isTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}
