import { canonicalJson, sha256 } from "../canonical.js";
import {
  EMAIL_CANDIDATE_PROVENANCE_DOCUMENT_VERSION,
  EMAIL_CANDIDATE_PROVENANCE_ENTITY_TYPE,
  EMAIL_CANDIDATE_PROVENANCE_MODE,
  EMAIL_CANDIDATE_PROVENANCE_SCOPE,
  EMAIL_CANDIDATE_PROVENANCE_SOURCE,
} from "../adapters/local-email-semantic-candidate-provenance.js";
import { normalizeEmailSemanticCandidateProvenance } from "./email-semantic-candidate-provenance.js";

export function buildEmailSemanticCandidateProvenanceReadModel({ store, account } = {}) {
  if (!store) throw new TypeError("store is required");
  if (!account || typeof account !== "string") throw new TypeError("email semantic candidate provenance account is required");

  const identity = Object.freeze({
    sourceType: EMAIL_CANDIDATE_PROVENANCE_SOURCE,
    sourceAccount: account,
    scope: EMAIL_CANDIDATE_PROVENANCE_SCOPE,
  });
  const projection = store.getProjectionScope(identity);
  const checkpoint = store.getCheckpoint(identity);
  const rows = store.getCurrentEntities(identity);
  const contract = validateSnapshot({ rows, projection, checkpoint });
  const records = contract.valid
    ? Object.freeze(rows
      .map((row) => Object.freeze({
        ...normalizeEmailSemanticCandidateProvenance(row.payload),
        provenanceSequence: row.lastEventId,
      }))
      .sort((a, b) => a.provenanceSequence - b.provenanceSequence))
    : Object.freeze([]);
  const candidateProvenanceAvailable = contract.valid && projection.status === "verified";

  return Object.freeze({
    version: "email-semantic-candidate-provenance-read-model-v1",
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
    provenanceCount: contract.valid ? records.length : null,
    records,
    candidateProvenanceAvailable,
    provenanceTrust: candidateProvenanceAvailable ? "trusted_local_normalizer_journal" : "none",
    contentTrust: "untrusted",
    instructionAuthority: "none",
    taskCreationAuthorized: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
    limitations: buildLimitations({ projection, contract }),
  });
}

function validateSnapshot({ rows, projection, checkpoint }) {
  const failures = new Set();
  const initialized = projection?.status !== "uninitialized";
  if (!initialized) {
    if (rows.length !== 0) failures.add("uninitialized_candidate_provenance_scope_contains_entities");
    if (checkpoint !== null) failures.add("uninitialized_candidate_provenance_scope_has_checkpoint");
    return result(failures);
  }

  if (!projection || !["verified", "stale"].includes(projection.status)
      || typeof projection.lastCompleteRunId !== "string" || projection.lastCompleteRunId.length === 0
      || !isTimestamp(projection.updatedAt)) {
    failures.add("candidate_provenance_projection_invalid");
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
    failures.add("candidate_provenance_checkpoint_invalid");
  }

  const cursor = checkpoint?.cursor;
  if (!cursor || typeof cursor !== "object"
      || cursor.document_version !== EMAIL_CANDIDATE_PROVENANCE_DOCUMENT_VERSION
      || cursor.provenance_mode !== EMAIL_CANDIDATE_PROVENANCE_MODE
      || !Number.isInteger(cursor.observed_unix) || cursor.observed_unix < 0
      || !Number.isInteger(cursor.provenance_count) || cursor.provenance_count < 0
      || cursor.provenance_count !== rows.length) {
    failures.add("candidate_provenance_checkpoint_contract_invalid");
  }

  const keys = new Set();
  const sequences = new Set();
  for (const row of rows) {
    if (!row || typeof row !== "object"
        || row.entityType !== EMAIL_CANDIDATE_PROVENANCE_ENTITY_TYPE
        || typeof row.entityKey !== "string" || row.entityKey.length === 0
        || row.verificationStatus !== "verified"
        || typeof row.contentHash !== "string"
        || !row.payload || typeof row.payload !== "object" || Array.isArray(row.payload)
        || sha256(canonicalJson(row.payload)) !== row.contentHash
        || row.lastRunId !== projection?.lastCompleteRunId
        || !Number.isSafeInteger(row.lastEventId) || row.lastEventId <= 0) {
      failures.add("candidate_provenance_entity_contract_invalid");
      continue;
    }
    let event;
    try {
      event = normalizeEmailSemanticCandidateProvenance(row.payload);
    } catch {
      failures.add("candidate_provenance_event_integrity_invalid");
      continue;
    }
    if (canonicalJson(event) !== canonicalJson(row.payload)) failures.add("candidate_provenance_event_not_canonical");
    if (row.entityKey !== event.provenanceEventKey) failures.add("candidate_provenance_entity_key_mismatch");
    if (keys.has(row.entityKey)) failures.add("duplicate_candidate_provenance_entity_key");
    keys.add(row.entityKey);
    if (sequences.has(row.lastEventId)) failures.add("duplicate_candidate_provenance_sequence");
    sequences.add(row.lastEventId);
    if (!evidenceMatches(row.evidence, event)) failures.add("candidate_provenance_evidence_contract_invalid");
  }
  return result(failures);
}

function evidenceMatches(evidence, event) {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return false;
  const expected = {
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
  };
  return canonicalJson(evidence) === canonicalJson(expected);
}

function result(failures) {
  return Object.freeze({ valid: failures.size === 0, failureCodes: Object.freeze([...failures].sort()) });
}

function buildLimitations({ projection, contract }) {
  const limitations = [];
  if (!contract.valid) {
    limitations.push(limitation(
      "email_semantic_candidate_provenance_state_invalid",
      "Canonical email candidate provenance state failed its projection, checkpoint, entity, evidence or sequence contract.",
    ));
  }
  if (!projection || projection.status === "uninitialized") {
    limitations.push(limitation(
      "email_semantic_candidate_provenance_uninitialized",
      "No canonical email semantic candidate provenance has been recorded.",
    ));
  } else if (projection.status === "stale") {
    limitations.push(limitation(
      "email_semantic_candidate_provenance_stale",
      "Canonical candidate provenance state is stale and cannot authorize a new review-authority binding.",
    ));
  } else if (projection.status !== "verified") {
    limitations.push(limitation(
      "email_semantic_candidate_provenance_unknown",
      "Canonical candidate provenance projection status is not verified.",
    ));
  }
  return Object.freeze(limitations);
}

function limitation(code, message) {
  return Object.freeze({ source: "email_semantic_candidate_provenance", code, message });
}

function isTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}
