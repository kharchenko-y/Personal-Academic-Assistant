import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createBoundedMorningReadSession, BoundedReadSessionError } from "./academic/morning-shadow-materialization-read-session.js";
import { acquireWorldStateReadLease, WorldStateOwnershipError } from "./world-state-access-ownership.js";

export { BoundedReadSessionError };

const EXPECTED_SCHEMA_VERSION = 3;

export class ReadOnlyStoreError extends Error {
  constructor(message, code = "read_only_store_error", cause) {
    super(message, { cause });
    this.name = "ReadOnlyStoreError";
    this.code = code;
  }
}

/**
 * Open the current Jarvis World State without migrations, WAL configuration,
 * directory creation, or any write-capable API surface.
 *
 * The facade intentionally implements only the read methods required by local
 * read models and source-health evaluation.
 */
export function openReadOnlyStore(dbPath, { publishedGeneration = false } = {}) {
  validatePath(dbPath);
  let accessLease;
  let db;
  try {
    // A published generation is an immutable copy protected by the reader's pin; it has no World
    // State access area, so no lease file is created next to it.
    accessLease = publishedGeneration === true
      ? Object.freeze({ release() {} })
      : acquireWorldStateReadLease(dbPath);
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
    db.exec("PRAGMA query_only = ON; BEGIN");
    const schemaVersion = Number(db.prepare("PRAGMA user_version").get().user_version);
    if (schemaVersion !== EXPECTED_SCHEMA_VERSION) {
      throw new ReadOnlyStoreError("Unsupported World State schema", "database_schema_invalid");
    }
    assertRequiredTables(db);
  } catch (cause) {
    try { db?.exec("ROLLBACK"); } catch { /* preserve bounded error */ }
    db?.close();
    try { accessLease?.release(); } catch { /* preserve bounded error */ }
    if (cause instanceof ReadOnlyStoreError) throw cause;
    if (cause instanceof WorldStateOwnershipError) {
      throw new ReadOnlyStoreError("World State read is temporarily unavailable", "database_read_failed", cause);
    }
    throw new ReadOnlyStoreError("Could not open World State read-only", "database_read_failed", cause);
  }

  let closed = false;
  return Object.freeze({
    databaseReadOnly: true,
    close() {
      if (closed) return;
      closed = true;
      try {
        db.exec("COMMIT");
      } finally {
        try { db.close(); } finally { accessLease.release(); }
      }
    },
    integrityCheck: () => db.prepare("PRAGMA integrity_check").get().integrity_check,
    createBoundedMorningReadSession({ plan, limits } = {}) {
      if (closed) {
        throw new BoundedReadSessionError("Read-only store is closed", "bounded_read_failed", {
          stage: "preflight",
          resource: "read",
        });
      }
      return createBoundedMorningReadSession(db, plan, limits);
    },
    getProjectionScope: ({ sourceType, sourceAccount, scope }) => {
      const row = db.prepare(`
        SELECT status, last_complete_run_id, updated_at
        FROM projection_scope
        WHERE source_type = ? AND source_account = ? AND scope = ?
      `).get(sourceType, sourceAccount, scope);
      return row ? {
        status: row.status,
        lastCompleteRunId: row.last_complete_run_id,
        updatedAt: row.updated_at,
      } : { status: "uninitialized", lastCompleteRunId: null, updatedAt: null };
    },
    getCheckpoint: ({ sourceType, sourceAccount, scope }) => {
      const row = db.prepare(`
        SELECT cursor_json, last_complete_run_id, updated_at
        FROM source_checkpoint
        WHERE source_type = ? AND source_account = ? AND scope = ?
      `).get(sourceType, sourceAccount, scope);
      return row ? {
        cursor: parseJson(row.cursor_json),
        lastCompleteRunId: row.last_complete_run_id,
        updatedAt: row.updated_at,
      } : null;
    },
    getCurrentEntities: ({ sourceType, sourceAccount, scope, entityType = null }) => {
      const rows = entityType
        ? db.prepare(`
            SELECT entity_type, entity_key, content_hash, payload_json, evidence_json,
                   first_observed_at, last_verified_at, last_event_id, last_run_id, verification_status
            FROM current_entity
            WHERE source_type = ? AND source_account = ? AND scope = ? AND entity_type = ?
            ORDER BY entity_key
          `).all(sourceType, sourceAccount, scope, entityType)
        : db.prepare(`
            SELECT entity_type, entity_key, content_hash, payload_json, evidence_json,
                   first_observed_at, last_verified_at, last_event_id, last_run_id, verification_status
            FROM current_entity
            WHERE source_type = ? AND source_account = ? AND scope = ?
            ORDER BY entity_type, entity_key
          `).all(sourceType, sourceAccount, scope);
      return rows.map((row) => ({
        entityType: row.entity_type,
        entityKey: row.entity_key,
        contentHash: row.content_hash,
        payload: parseJson(row.payload_json),
        evidence: parseJson(row.evidence_json),
        firstObservedAt: row.first_observed_at,
        lastVerifiedAt: row.last_verified_at,
        lastEventId: Number(row.last_event_id),
        lastRunId: row.last_run_id,
        verificationStatus: row.verification_status,
      }));
    },
    getLatestRunForScope: ({ sourceType, sourceAccount, scope }) => {
      const row = db.prepare(`
        SELECT id, trigger_name, source_type, source_account, scope, operation_mode, status,
               started_at, finished_at, error_code, stats_json
        FROM automation_run
        WHERE source_type = ? AND source_account = ? AND scope = ?
          AND status IN ('verified', 'failed')
        ORDER BY started_at DESC, rowid DESC
        LIMIT 1
      `).get(sourceType, sourceAccount, scope);
      return row ? {
        id: row.id,
        triggerName: row.trigger_name,
        sourceType: row.source_type,
        sourceAccount: row.source_account,
        scope: row.scope,
        operationMode: row.operation_mode,
        status: row.status,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        errorCode: row.error_code,
        stats: parseJson(row.stats_json || "{}"),
      } : null;
    },
    getStatus: () => ({
      integrity: db.prepare("PRAGMA integrity_check").get().integrity_check,
      schemaVersion: Number(db.prepare("PRAGMA user_version").get().user_version),
      runs: Number(db.prepare("SELECT COUNT(*) AS count FROM automation_run").get().count),
      events: Number(db.prepare("SELECT COUNT(*) AS count FROM observation_event").get().count),
      checkpoints: Number(db.prepare("SELECT COUNT(*) AS count FROM source_checkpoint").get().count),
      currentEntities: Number(db.prepare("SELECT COUNT(*) AS count FROM current_entity").get().count),
      projectionScopes: Number(db.prepare("SELECT COUNT(*) AS count FROM projection_scope").get().count),
      scopeCommits: Number(db.prepare("SELECT COUNT(*) AS count FROM scope_commit").get().count),
      staleProjectionScopes: Number(db.prepare("SELECT COUNT(*) AS count FROM projection_scope WHERE status = 'stale'").get().count),
      activeLocks: Number(db.prepare("SELECT COUNT(*) AS count FROM ingestion_lock").get().count),
    }),
  });
}

function validatePath(dbPath) {
  if (typeof dbPath !== "string" || dbPath.length < 1 || dbPath.length > 4_096 || !path.isAbsolute(dbPath)) {
    throw new ReadOnlyStoreError("An absolute bounded World State path is required", "invalid_database_path");
  }
  if (!existsSync(dbPath) || !statSync(dbPath).isFile()) {
    throw new ReadOnlyStoreError("World State database does not exist", "database_not_found");
  }
}

function assertRequiredTables(db) {
  for (const table of [
    "automation_run",
    "observation_event",
    "source_checkpoint",
    "current_entity",
    "projection_scope",
    "scope_commit",
    "ingestion_lock",
  ]) {
    if (!db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
      throw new ReadOnlyStoreError("Required World State table is unavailable", "database_schema_invalid");
    }
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new ReadOnlyStoreError("Stored World State JSON is malformed", "database_json_invalid", cause);
  }
}
