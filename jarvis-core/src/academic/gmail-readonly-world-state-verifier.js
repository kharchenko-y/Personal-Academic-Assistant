import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  acquireWorldStateReadLease,
  assertWorldStatePublicationInspection,
} from "../world-state-access-ownership.js";
import { canonicalJson, sha256 } from "../canonical.js";
import {
  GMAIL_HEALTH_TYPE,
  GMAIL_RECEIPT_TYPE,
  GMAIL_WORLD_STATE_SCOPE,
  GMAIL_WORLD_STATE_SOURCE,
  gmailHealthPromotable,
  validateGmailCheckpoint,
  validateGmailDurableEntity,
  validateGmailHealthCheckpointConsistency,
} from "./gmail-readonly-durable-state-contract.js";

export const GMAIL_WORLD_STATE_VERIFIER_VERSION = "gmail-readonly-world-state-verifier-v1";
export { GMAIL_WORLD_STATE_SOURCE, GMAIL_WORLD_STATE_SCOPE };

const EXPECTED_SCHEMA_VERSION = 3;
const SHA256 = /^[a-f0-9]{64}$/;
const ACCOUNT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const VERIFICATION_PRESERVATION_JOURNAL = "verification-preservation-v1";

export class GmailWorldStateVerifierError extends Error {
  constructor(message, code = "gmail_world_state_verifier_error", cause) {
    super(message, { cause });
    this.name = "GmailWorldStateVerifierError";
    this.code = code;
  }
}

export function verifyGmailReadonlyWorldState({
  dbPath,
  account,
  ownerProof = null,
  publicationBarrierId = null,
} = {}) {
  validateInputs(dbPath, account);
  let accessLease = null;
  let db;
  try {
    if (publicationBarrierId !== null) {
      assertWorldStatePublicationInspection({ dbPath, ownerProof, publicationBarrierId });
    } else {
      accessLease = acquireWorldStateReadLease(dbPath);
    }
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
    db.exec("PRAGMA query_only = ON; BEGIN");
    const snapshot = readSnapshot(db, account);
    const result = evaluateSnapshot(snapshot);
    db.exec("COMMIT");
    return Object.freeze(result);
  } catch (cause) {
    try { db?.exec("ROLLBACK"); } catch { /* Preserve the original bounded error. */ }
    if (cause instanceof GmailWorldStateVerifierError) throw cause;
    throw new GmailWorldStateVerifierError(
      "Could not inspect the Gmail World State scope read-only",
      "gmail_world_state_read_failed",
      cause,
    );
  } finally {
    try { db?.close(); } finally { accessLease?.release(); }
  }
}

function validateInputs(dbPath, account) {
  if (typeof dbPath !== "string" || dbPath.length < 1 || dbPath.length > 4_096 || !path.isAbsolute(dbPath)) {
    throw new GmailWorldStateVerifierError("An absolute bounded database path is required", "invalid_database_path");
  }
  if (!existsSync(dbPath) || !statSync(dbPath).isFile()) {
    throw new GmailWorldStateVerifierError("The database file does not exist", "database_not_found");
  }
  if (typeof account !== "string" || !ACCOUNT.test(account)) {
    throw new GmailWorldStateVerifierError("A bounded Gmail source account is required", "invalid_account_id");
  }
}

function readSnapshot(db, account) {
  const schemaVersion = Number(db.prepare("PRAGMA user_version").get().user_version);
  if (schemaVersion !== EXPECTED_SCHEMA_VERSION) {
    throw new GmailWorldStateVerifierError("Unsupported World State schema", "database_schema_invalid");
  }
  for (const table of [
    "current_entity", "projection_scope", "source_checkpoint", "scope_commit",
    "scope_commit_member", "observation_event", "automation_run", "ingestion_lock",
  ]) {
    if (!db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
      throw new GmailWorldStateVerifierError("Required World State table is unavailable", "database_schema_invalid");
    }
  }

  const args = [GMAIL_WORLD_STATE_SOURCE, account, GMAIL_WORLD_STATE_SCOPE];
  const rows = db.prepare(`
    SELECT ce.entity_type, ce.entity_key, ce.content_hash, ce.payload_json, ce.evidence_json,
           ce.last_verified_at, ce.last_event_id, ce.last_run_id, ce.verification_status,
           oe.operation AS last_event_operation,
           oe.run_id AS last_event_run_id,
           oe.observed_at AS last_event_observed_at,
           oe.evidence_json AS last_event_evidence_json,
           verification_run.status AS verification_run_status,
           event_run.status AS last_event_run_status
    FROM current_entity ce
    LEFT JOIN observation_event oe ON oe.id = ce.last_event_id
    LEFT JOIN automation_run verification_run ON verification_run.id = ce.last_run_id
    LEFT JOIN automation_run event_run ON event_run.id = oe.run_id
    WHERE ce.source_type = ? AND ce.source_account = ? AND ce.scope = ?
    ORDER BY ce.entity_type, ce.entity_key
  `).all(...args).map(mapCurrentRow);

  const projectionRow = db.prepare(`
    SELECT status, last_complete_run_id, updated_at FROM projection_scope
    WHERE source_type = ? AND source_account = ? AND scope = ?
  `).get(...args);
  const checkpointRow = db.prepare(`
    SELECT cursor_json, last_complete_run_id, updated_at FROM source_checkpoint
    WHERE source_type = ? AND source_account = ? AND scope = ?
  `).get(...args);
  const commitRow = db.prepare(`
    SELECT id, run_id, committed_at, cursor_json, entity_count
    FROM scope_commit WHERE source_type = ? AND source_account = ? AND scope = ?
    ORDER BY id DESC LIMIT 1
  `).get(...args);
  const members = commitRow ? db.prepare(`
    SELECT entity_type, entity_key, content_hash, payload_json, evidence_json, last_event_id
    FROM scope_commit_member WHERE commit_id = ? ORDER BY entity_type, entity_key
  `).all(commitRow.id).map(mapCommitMember) : [];
  const commitRun = commitRow
    ? db.prepare("SELECT status FROM automation_run WHERE id = ?").get(commitRow.run_id)
    : null;
  const activeLocks = Number(db.prepare("SELECT COUNT(*) AS count FROM ingestion_lock").get().count);

  return {
    rows,
    projection: projectionRow ? {
      status: projectionRow.status,
      lastCompleteRunId: projectionRow.last_complete_run_id,
      updatedAt: projectionRow.updated_at,
    } : null,
    checkpoint: checkpointRow ? {
      cursor: parseJson(checkpointRow.cursor_json),
      lastCompleteRunId: checkpointRow.last_complete_run_id,
      updatedAt: checkpointRow.updated_at,
    } : null,
    commit: commitRow ? {
      id: Number(commitRow.id),
      runId: commitRow.run_id,
      committedAt: commitRow.committed_at,
      cursor: parseJson(commitRow.cursor_json),
      entityCount: Number(commitRow.entity_count),
      runStatus: commitRun?.status || null,
    } : null,
    members,
    activeLocks,
  };
}

function evaluateSnapshot(snapshot) {
  const invalid = new Set();
  const blocking = new Set();
  const healthRows = snapshot.rows.filter((row) => row.entityType === GMAIL_HEALTH_TYPE);
  const receiptRows = snapshot.rows.filter((row) => row.entityType === GMAIL_RECEIPT_TYPE);
  const materialized = snapshot.rows.length > 0 || snapshot.projection !== null || snapshot.checkpoint !== null;

  for (const row of snapshot.rows) {
    if (!SHA256.test(row.contentHash) || !isObject(row.payload) || sha256(canonicalJson(row.payload)) !== row.contentHash) {
      invalid.add("entity_content_hash_invalid");
    }
    if (!isObject(row.evidence) || row.verificationStatus !== "verified") invalid.add("entity_contract_invalid");
    for (const code of validateGmailDurableEntity(row)) invalid.add(code);
  }

  if (materialized && healthRows.length !== 1) invalid.add("health_entity_count_invalid");
  if (!materialized) blocking.add("scope_unmaterialized");
  const health = healthRows.length === 1 && isObject(healthRows[0].payload) ? healthRows[0].payload : null;

  const checkpointResult = validateGmailCheckpoint(snapshot.checkpoint);
  if (snapshot.checkpoint === null) {
    for (const code of checkpointResult.failures) blocking.add(code);
  } else {
    for (const code of checkpointResult.failures) invalid.add(code);
  }
  const checkpointValid = checkpointResult.valid;

  const projectionValid = validateProjection(snapshot.projection, invalid, blocking);
  if (health && checkpointValid) {
    for (const code of validateGmailHealthCheckpointConsistency({
      health,
      healthRow: healthRows[0],
      checkpoint: snapshot.checkpoint,
      projection: snapshot.projection,
    })) invalid.add(code);
  }

  const verificationLineageValid = validateVerificationLineage(snapshot, invalid);
  const replayEligible = validateReplayEligibility(snapshot, blocking, verificationLineageValid);
  const healthPromotable = gmailHealthPromotable(health);
  if (health && !healthPromotable) blocking.add("health_not_promotable");
  if (!health) blocking.add("health_missing");

  let status = "verified_promotable";
  if (invalid.size > 0) status = "invalid_state";
  else if (blocking.size > 0 || !checkpointValid || !projectionValid || !replayEligible || !healthPromotable) status = "not_promotable";
  const failureCodes = [...new Set([...invalid, ...blocking])].sort();
  const cursor = snapshot.checkpoint?.cursor || null;

  return {
    version: GMAIL_WORLD_STATE_VERIFIER_VERSION,
    status,
    sourceType: GMAIL_WORLD_STATE_SOURCE,
    scope: GMAIL_WORLD_STATE_SCOPE,
    entityCount: snapshot.rows.length,
    receiptCount: receiptRows.length,
    healthCount: healthRows.length,
    healthState: health?.state || null,
    zeroMatchingMessages: health?.zeroMatchingMessages === true,
    scopeComplete: health?.scopeComplete === true,
    checkpointPresent: snapshot.checkpoint !== null,
    checkpointValid,
    queryContractBound: typeof cursor?.query_contract_fingerprint === "string",
    bootstrapProvenancePresent: Number.isInteger(cursor?.bootstrap_window_start_unix)
      && Number.isInteger(cursor?.bootstrap_window_end_unix),
    projectionStatus: snapshot.projection?.status || "uninitialized",
    projectionValid,
    replayEligible,
    verificationLineageValid,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
    databaseReadOnly: true,
    networkUsed: false,
    providerClientInstantiated: false,
    credentialsLoaded: false,
    failureCodes: Object.freeze(failureCodes),
  };
}

function validateProjection(projection, invalid, blocking) {
  if (!projection) {
    blocking.add("projection_uninitialized");
    return false;
  }
  if (!["verified", "stale"].includes(projection.status)
    || typeof projection.lastCompleteRunId !== "string"
    || typeof projection.updatedAt !== "string") {
    invalid.add("projection_invalid");
    return false;
  }
  if (projection.status !== "verified") {
    blocking.add("projection_stale");
    return false;
  }
  return true;
}

function validateVerificationLineage(snapshot, invalid) {
  if (!snapshot.commit) return snapshot.rows.length === 0;
  let valid = true;
  for (const row of snapshot.rows) {
    if (typeof row.lastRunId !== "string" || row.lastRunId.length === 0
      || !isTimestamp(row.lastVerifiedAt)
      || row.verificationRunStatus !== "verified") {
      invalid.add("verification_freshness_lineage_invalid");
      valid = false;
      continue;
    }

    if (row.lastRunId === snapshot.commit.runId) continue;

    const marker = row.lastEventEvidence;
    const carried = row.entityType === GMAIL_RECEIPT_TYPE
      && row.lastEventOperation === "carried"
      && typeof row.lastEventRunId === "string"
      && row.lastEventRunId.length > 0
      && row.lastEventRunStatus === "verified"
      && isTimestamp(row.lastEventObservedAt)
      && Date.parse(row.lastEventObservedAt) <= Date.parse(snapshot.commit.committedAt)
      && isObject(marker)
      && marker.journal === VERIFICATION_PRESERVATION_JOURNAL
      && marker.preservedLastVerifiedAt === row.lastVerifiedAt
      && marker.preservedLastRunId === row.lastRunId
      && isTimestamp(marker.preservedLastVerifiedAt)
      && Date.parse(marker.preservedLastVerifiedAt) <= Date.parse(snapshot.commit.committedAt);
    if (!carried) {
      invalid.add("verification_freshness_lineage_invalid");
      valid = false;
    }
  }
  return valid;
}

function validateReplayEligibility(snapshot, blocking, verificationLineageValid) {
  if (snapshot.activeLocks !== 0) {
    blocking.add("replay_scope_locked");
    return false;
  }
  if (!snapshot.commit || !snapshot.checkpoint || !snapshot.projection) {
    blocking.add("replay_commit_missing");
    return false;
  }
  const current = snapshot.rows.map(replayComparable);
  const members = snapshot.members.map(replayComparable);
  const eligible = verificationLineageValid
    && snapshot.commit.runStatus === "verified"
    && snapshot.commit.runId === snapshot.checkpoint.lastCompleteRunId
    && snapshot.commit.runId === snapshot.projection.lastCompleteRunId
    && snapshot.commit.committedAt === snapshot.checkpoint.updatedAt
    && snapshot.commit.entityCount === snapshot.rows.length
    && snapshot.members.length === snapshot.rows.length
    && canonicalJson(snapshot.commit.cursor) === canonicalJson(snapshot.checkpoint.cursor)
    && canonicalJson(members) === canonicalJson(current);
  if (!eligible) blocking.add("replay_ineligible");
  return eligible;
}

function replayComparable(row) {
  return {
    entityType: row.entityType,
    entityKey: row.entityKey,
    contentHash: row.contentHash,
    payload: row.payload,
    evidence: row.evidence,
    lastEventId: row.lastEventId,
  };
}

function mapCurrentRow(row) {
  return {
    entityType: row.entity_type,
    entityKey: row.entity_key,
    contentHash: row.content_hash,
    payload: parseJson(row.payload_json),
    evidence: parseJson(row.evidence_json),
    lastVerifiedAt: row.last_verified_at,
    lastEventId: Number(row.last_event_id),
    lastRunId: row.last_run_id,
    verificationStatus: row.verification_status,
    lastEventOperation: row.last_event_operation,
    lastEventRunId: row.last_event_run_id,
    lastEventObservedAt: row.last_event_observed_at,
    lastEventEvidence: parseJson(row.last_event_evidence_json),
    verificationRunStatus: row.verification_run_status,
    lastEventRunStatus: row.last_event_run_status,
  };
}

function mapCommitMember(row) {
  return {
    entityType: row.entity_type,
    entityKey: row.entity_key,
    contentHash: row.content_hash,
    payload: parseJson(row.payload_json),
    evidence: parseJson(row.evidence_json),
    lastEventId: Number(row.last_event_id),
  };
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}
