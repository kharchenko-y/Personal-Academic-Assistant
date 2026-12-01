import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalJson, sha256 } from "./canonical.js";
import { acquireWorldStateWriteLease } from "./world-state-access-ownership.js";

const MIGRATIONS = Object.freeze([
  {
    version: 1,
    sql: `
      CREATE TABLE schema_migration (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE automation_run (
        id TEXT PRIMARY KEY,
        trigger_name TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_account TEXT NOT NULL,
        scope TEXT NOT NULL,
        operation_mode TEXT NOT NULL CHECK (operation_mode IN ('halt', 'read_only')),
        status TEXT NOT NULL CHECK (status IN ('proposed', 'attempted', 'verified', 'failed', 'blocked')),
        started_at TEXT NOT NULL,
        finished_at TEXT,
        error_code TEXT,
        stats_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE TABLE observation_event (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_fingerprint TEXT NOT NULL UNIQUE,
        run_id TEXT NOT NULL REFERENCES automation_run(id),
        source_type TEXT NOT NULL,
        source_account TEXT NOT NULL,
        scope TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_key TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        schema_version INTEGER NOT NULL DEFAULT 1
      );

      CREATE INDEX observation_entity_history
        ON observation_event(source_type, source_account, scope, entity_type, entity_key, observed_at);

      CREATE TABLE source_checkpoint (
        source_type TEXT NOT NULL,
        source_account TEXT NOT NULL,
        scope TEXT NOT NULL,
        cursor_json TEXT NOT NULL,
        last_complete_run_id TEXT NOT NULL REFERENCES automation_run(id),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (source_type, source_account, scope)
      );

      CREATE TABLE ingestion_lock (
        lock_key TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES automation_run(id),
        acquired_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE observation_event ADD COLUMN operation TEXT NOT NULL DEFAULT 'observed';

      CREATE TABLE current_entity (
        source_type TEXT NOT NULL,
        source_account TEXT NOT NULL,
        scope TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_key TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        first_observed_at TEXT NOT NULL,
        last_verified_at TEXT NOT NULL,
        last_event_id INTEGER NOT NULL REFERENCES observation_event(id),
        last_run_id TEXT NOT NULL REFERENCES automation_run(id),
        verification_status TEXT NOT NULL CHECK (verification_status IN ('verified', 'stale')),
        PRIMARY KEY (source_type, source_account, scope, entity_type, entity_key)
      );

      CREATE INDEX current_entity_scope
        ON current_entity(source_type, source_account, scope, entity_type);

      CREATE TABLE projection_scope (
        source_type TEXT NOT NULL,
        source_account TEXT NOT NULL,
        scope TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('verified', 'stale')),
        last_complete_run_id TEXT NOT NULL REFERENCES automation_run(id),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (source_type, source_account, scope)
      );
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE scope_commit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_type TEXT NOT NULL,
        source_account TEXT NOT NULL,
        scope TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES automation_run(id),
        committed_at TEXT NOT NULL,
        cursor_json TEXT NOT NULL,
        max_event_id INTEGER NOT NULL CHECK (max_event_id >= 0),
        entity_count INTEGER NOT NULL CHECK (entity_count >= 0),
        commit_kind TEXT NOT NULL CHECK (commit_kind IN ('complete_scope', 'migration_baseline')),
        UNIQUE(source_type, source_account, scope, run_id)
      );

      CREATE INDEX scope_commit_identity
        ON scope_commit(source_type, source_account, scope, id);

      CREATE TABLE scope_commit_member (
        commit_id INTEGER NOT NULL REFERENCES scope_commit(id) ON DELETE CASCADE,
        entity_type TEXT NOT NULL,
        entity_key TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        first_observed_at TEXT NOT NULL,
        last_event_id INTEGER NOT NULL REFERENCES observation_event(id),
        PRIMARY KEY (commit_id, entity_type, entity_key)
      );

      CREATE TABLE replay_control (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        suppress_scope_commit INTEGER NOT NULL DEFAULT 0 CHECK (suppress_scope_commit IN (0, 1))
      );
      INSERT INTO replay_control(id, suppress_scope_commit) VALUES (1, 0);

      INSERT INTO scope_commit
        (source_type, source_account, scope, run_id, committed_at, cursor_json,
         max_event_id, entity_count, commit_kind)
      SELECT
        cp.source_type,
        cp.source_account,
        cp.scope,
        cp.last_complete_run_id,
        cp.updated_at,
        cp.cursor_json,
        COALESCE((
          SELECT MAX(oe.id)
          FROM observation_event oe
          WHERE oe.source_type = cp.source_type
            AND oe.source_account = cp.source_account
            AND oe.scope = cp.scope
        ), 0),
        (
          SELECT COUNT(*)
          FROM current_entity ce
          WHERE ce.source_type = cp.source_type
            AND ce.source_account = cp.source_account
            AND ce.scope = cp.scope
        ),
        'migration_baseline'
      FROM source_checkpoint cp
      JOIN projection_scope ps
        ON ps.source_type = cp.source_type
       AND ps.source_account = cp.source_account
       AND ps.scope = cp.scope
       AND ps.last_complete_run_id = cp.last_complete_run_id;

      INSERT INTO scope_commit_member
        (commit_id, entity_type, entity_key, content_hash, payload_json, evidence_json,
         first_observed_at, last_event_id)
      SELECT
        sc.id,
        ce.entity_type,
        ce.entity_key,
        ce.content_hash,
        ce.payload_json,
        ce.evidence_json,
        ce.first_observed_at,
        ce.last_event_id
      FROM scope_commit sc
      JOIN current_entity ce
        ON ce.source_type = sc.source_type
       AND ce.source_account = sc.source_account
       AND ce.scope = sc.scope
      WHERE sc.commit_kind = 'migration_baseline';

      CREATE TRIGGER scope_commit_after_checkpoint_insert
      AFTER INSERT ON source_checkpoint
      WHEN (SELECT suppress_scope_commit FROM replay_control WHERE id = 1) = 0
      BEGIN
        INSERT OR IGNORE INTO scope_commit
          (source_type, source_account, scope, run_id, committed_at, cursor_json,
           max_event_id, entity_count, commit_kind)
        VALUES (
          NEW.source_type,
          NEW.source_account,
          NEW.scope,
          NEW.last_complete_run_id,
          NEW.updated_at,
          NEW.cursor_json,
          COALESCE((
            SELECT MAX(oe.id)
            FROM observation_event oe
            WHERE oe.source_type = NEW.source_type
              AND oe.source_account = NEW.source_account
              AND oe.scope = NEW.scope
          ), 0),
          (
            SELECT COUNT(*)
            FROM current_entity ce
            WHERE ce.source_type = NEW.source_type
              AND ce.source_account = NEW.source_account
              AND ce.scope = NEW.scope
          ),
          'complete_scope'
        );

        INSERT OR IGNORE INTO scope_commit_member
          (commit_id, entity_type, entity_key, content_hash, payload_json, evidence_json,
           first_observed_at, last_event_id)
        SELECT
          sc.id,
          ce.entity_type,
          ce.entity_key,
          ce.content_hash,
          ce.payload_json,
          ce.evidence_json,
          ce.first_observed_at,
          ce.last_event_id
        FROM scope_commit sc
        JOIN current_entity ce
          ON ce.source_type = NEW.source_type
         AND ce.source_account = NEW.source_account
         AND ce.scope = NEW.scope
        WHERE sc.source_type = NEW.source_type
          AND sc.source_account = NEW.source_account
          AND sc.scope = NEW.scope
          AND sc.run_id = NEW.last_complete_run_id;
      END;

      CREATE TRIGGER scope_commit_after_checkpoint_update
      AFTER UPDATE ON source_checkpoint
      WHEN (SELECT suppress_scope_commit FROM replay_control WHERE id = 1) = 0
      BEGIN
        INSERT OR IGNORE INTO scope_commit
          (source_type, source_account, scope, run_id, committed_at, cursor_json,
           max_event_id, entity_count, commit_kind)
        VALUES (
          NEW.source_type,
          NEW.source_account,
          NEW.scope,
          NEW.last_complete_run_id,
          NEW.updated_at,
          NEW.cursor_json,
          COALESCE((
            SELECT MAX(oe.id)
            FROM observation_event oe
            WHERE oe.source_type = NEW.source_type
              AND oe.source_account = NEW.source_account
              AND oe.scope = NEW.scope
          ), 0),
          (
            SELECT COUNT(*)
            FROM current_entity ce
            WHERE ce.source_type = NEW.source_type
              AND ce.source_account = NEW.source_account
              AND ce.scope = NEW.scope
          ),
          'complete_scope'
        );

        INSERT OR IGNORE INTO scope_commit_member
          (commit_id, entity_type, entity_key, content_hash, payload_json, evidence_json,
           first_observed_at, last_event_id)
        SELECT
          sc.id,
          ce.entity_type,
          ce.entity_key,
          ce.content_hash,
          ce.payload_json,
          ce.evidence_json,
          ce.first_observed_at,
          ce.last_event_id
        FROM scope_commit sc
        JOIN current_entity ce
          ON ce.source_type = NEW.source_type
         AND ce.source_account = NEW.source_account
         AND ce.scope = NEW.scope
        WHERE sc.source_type = NEW.source_type
          AND sc.source_account = NEW.source_account
          AND sc.scope = NEW.scope
          AND sc.run_id = NEW.last_complete_run_id;
      END;
    `,
  },
]);

export function openStore(dbPath, { ownerProof = null } = {}) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const accessLease = acquireWorldStateWriteLease(path.resolve(dbPath), { ownerProof });
  let db;
  try {
    db = new DatabaseSync(dbPath);
    db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    migrate(db);
  } catch (error) {
    try { db?.close(); } finally { accessLease.release(); }
    throw error;
  }
  let closed = false;

  return Object.freeze({
    close: () => {
      if (closed) return;
      closed = true;
      try { db.close(); } finally { accessLease.release(); }
    },
    integrityCheck: () => db.prepare("PRAGMA integrity_check").get().integrity_check,
    startRun: (run) => db.prepare(`
      INSERT INTO automation_run
        (id, trigger_name, source_type, source_account, scope, operation_mode, status, started_at)
      VALUES (?, ?, ?, ?, ?, ?, 'attempted', ?)
    `).run(run.id, run.triggerName, run.sourceType, run.sourceAccount, run.scope, run.operationMode, run.startedAt),
    finishRun: ({ id, status, finishedAt, errorCode = null, stats = {} }) => db.prepare(`
      UPDATE automation_run
      SET status = ?, finished_at = ?, error_code = ?, stats_json = ?
      WHERE id = ?
    `).run(status, finishedAt, errorCode, JSON.stringify(stats), id),
    acquireLock: ({ lockKey, runId, acquiredAt }) => {
      try {
        db.prepare("INSERT INTO ingestion_lock(lock_key, run_id, acquired_at) VALUES (?, ?, ?)")
          .run(lockKey, runId, acquiredAt);
        return true;
      } catch (error) {
        if (String(error.message).includes("UNIQUE constraint failed")) return false;
        throw error;
      }
    },
    releaseLock: (lockKey, runId) => db.prepare("DELETE FROM ingestion_lock WHERE lock_key = ? AND run_id = ?")
      .run(lockKey, runId),
    getCheckpoint: ({ sourceType, sourceAccount, scope }) => {
      const row = db.prepare(`
        SELECT cursor_json, last_complete_run_id, updated_at
        FROM source_checkpoint
        WHERE source_type = ? AND source_account = ? AND scope = ?
      `).get(sourceType, sourceAccount, scope);
      return row ? {
        cursor: JSON.parse(row.cursor_json),
        lastCompleteRunId: row.last_complete_run_id,
        updatedAt: row.updated_at,
      } : null;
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
        payload: JSON.parse(row.payload_json),
        evidence: JSON.parse(row.evidence_json),
        firstObservedAt: row.first_observed_at,
        lastVerifiedAt: row.last_verified_at,
        lastEventId: Number(row.last_event_id),
        lastRunId: row.last_run_id,
        verificationStatus: row.verification_status,
      }));
    },
    markProjectionStale: ({ sourceType, sourceAccount, scope, updatedAt }) => db.prepare(`
      UPDATE projection_scope
      SET status = 'stale', updated_at = ?
      WHERE source_type = ? AND source_account = ? AND scope = ?
    `).run(updatedAt, sourceType, sourceAccount, scope),
    commitCompleteScope: ({ runId, sourceType, sourceAccount, scope, observedAt, cursor, events, finalizeRun = null }) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const insertObservation = db.prepare(`
          INSERT OR IGNORE INTO observation_event
            (event_fingerprint, run_id, source_type, source_account, scope, entity_type, entity_key,
             observed_at, content_hash, payload_json, evidence_json, schema_version, operation)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        `);
        const selectObservation = db.prepare(`
          SELECT id, observed_at FROM observation_event WHERE event_fingerprint = ?
        `);
        const selectObservationById = db.prepare(`
          SELECT id, operation, evidence_json FROM observation_event WHERE id = ?
        `);
        const selectLatestOperation = db.prepare(`
          SELECT operation FROM observation_event
          WHERE source_type = ? AND source_account = ? AND scope = ? AND entity_type = ? AND entity_key = ?
          ORDER BY id DESC LIMIT 1
        `);
        const selectFirstObserved = db.prepare(`
          SELECT MIN(observed_at) AS first_observed_at FROM observation_event
          WHERE source_type = ? AND source_account = ? AND scope = ? AND entity_type = ? AND entity_key = ?
        `);
        const selectCurrent = db.prepare(`
          SELECT content_hash, payload_json, evidence_json, first_observed_at,
                 last_verified_at, last_event_id, last_run_id
          FROM current_entity
          WHERE source_type = ? AND source_account = ? AND scope = ? AND entity_type = ? AND entity_key = ?
        `);
        const upsertCurrent = db.prepare(`
          INSERT INTO current_entity
            (source_type, source_account, scope, entity_type, entity_key, content_hash, payload_json, evidence_json,
             first_observed_at, last_verified_at, last_event_id, last_run_id, verification_status)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified')
          ON CONFLICT(source_type, source_account, scope, entity_type, entity_key) DO UPDATE SET
            content_hash = excluded.content_hash,
            payload_json = excluded.payload_json,
            evidence_json = excluded.evidence_json,
            last_verified_at = excluded.last_verified_at,
            last_event_id = excluded.last_event_id,
            last_run_id = excluded.last_run_id,
            verification_status = 'verified'
        `);
        const updatePreservedCurrent = db.prepare(`
          UPDATE current_entity
          SET last_event_id = ?, verification_status = 'verified'
          WHERE source_type = ? AND source_account = ? AND scope = ? AND entity_type = ? AND entity_key = ?
        `);
        const listCurrentScope = db.prepare(`
          SELECT entity_type, entity_key, content_hash, last_event_id
          FROM current_entity
          WHERE source_type = ? AND source_account = ? AND scope = ?
        `);
        const deleteCurrent = db.prepare(`
          DELETE FROM current_entity
          WHERE source_type = ? AND source_account = ? AND scope = ? AND entity_type = ? AND entity_key = ?
        `);

        let inserted = 0;
        let duplicates = 0;
        let changed = 0;
        let restored = 0;
        let removed = 0;
        const incoming = new Set();

        for (const event of events) {
          const identity = JSON.stringify([event.entityType, event.entityKey]);
          if (incoming.has(identity)) throw new Error(`Duplicate entity identity in complete scope: ${identity}`);
          incoming.add(identity);

          const current = selectCurrent.get(sourceType, sourceAccount, scope, event.entityType, event.entityKey);
          let operation;
          let observationEvidenceJson = event.evidenceJson;
          let preserveCurrentVerification = false;

          if (event.preserveVerification) {
            if (!current
              || current.content_hash !== event.contentHash
              || current.payload_json !== event.payloadJson
              || current.evidence_json !== event.evidenceJson) {
              throw verificationPreservationError(
                "Carried entity must exactly match existing durable content and evidence",
              );
            }
            preserveCurrentVerification = true;
            const previousObservation = selectObservationById.get(Number(current.last_event_id));
            if (!previousObservation) {
              throw verificationPreservationError("Carried entity has no previous observation event");
            }
            if (previousObservation.operation === "carried") {
              const marker = parseVerificationPreservationMarker(previousObservation.evidence_json);
              if (marker.preservedLastVerifiedAt !== current.last_verified_at
                || marker.preservedLastRunId !== current.last_run_id) {
                throw verificationPreservationError(
                  "Carried verification marker disagrees with current verification metadata",
                );
              }
              operation = null;
            } else {
              operation = "carried";
              observationEvidenceJson = canonicalJson({
                journal: "verification-preservation-v1",
                preservedLastVerifiedAt: current.last_verified_at,
                preservedLastRunId: current.last_run_id,
              });
            }
          } else if (current) {
            operation = current.content_hash === event.contentHash
              ? (event.recordVerificationEvent ? "verified" : null)
              : "changed";
          } else {
            const latest = selectLatestOperation.get(
              sourceType, sourceAccount, scope, event.entityType, event.entityKey,
            );
            operation = latest?.operation === "removed" ? "restored" : "observed";
          }

          let eventId = current?.last_event_id ? Number(current.last_event_id) : null;
          if (operation) {
            let fingerprint;
            if (operation === "observed") {
              fingerprint = event.fingerprint;
            } else if (operation === "carried") {
              fingerprint = sha256({
                baseFingerprint: event.fingerprint,
                operation,
                preservedLastVerifiedAt: current.last_verified_at,
                preservedLastRunId: current.last_run_id,
              });
            } else {
              fingerprint = sha256({ baseFingerprint: event.fingerprint, operation, runId });
            }
            const result = insertObservation.run(
              fingerprint, runId, sourceType, sourceAccount, scope, event.entityType, event.entityKey,
              observedAt, event.contentHash, event.payloadJson, observationEvidenceJson, operation,
            );
            const observation = selectObservation.get(fingerprint);
            if (!observation) throw new Error("Observation insert could not be resolved");
            eventId = Number(observation.id);
            if (Number(result.changes) === 1) {
              inserted += 1;
              if (operation === "changed") changed += 1;
              if (operation === "restored") restored += 1;
            } else {
              duplicates += 1;
            }
          } else {
            duplicates += 1;
          }

          if (preserveCurrentVerification) {
            const updated = updatePreservedCurrent.run(
              eventId, sourceType, sourceAccount, scope, event.entityType, event.entityKey,
            );
            if (Number(updated.changes) !== 1) {
              throw verificationPreservationError("Carried entity could not preserve verification metadata");
            }
            continue;
          }

          const firstObserved = current?.first_observed_at || selectFirstObserved.get(
            sourceType, sourceAccount, scope, event.entityType, event.entityKey,
          )?.first_observed_at || observedAt;
          upsertCurrent.run(
            sourceType, sourceAccount, scope, event.entityType, event.entityKey, event.contentHash,
            event.payloadJson, event.evidenceJson, firstObserved, observedAt, eventId, runId,
          );
        }

        for (const row of listCurrentScope.all(sourceType, sourceAccount, scope)) {
          const identity = JSON.stringify([row.entity_type, row.entity_key]);
          if (incoming.has(identity)) continue;
          const payloadJson = canonicalJson({ removed: true });
          const evidenceJson = canonicalJson({
            reason: "absent_from_complete_scope",
            previousContentHash: row.content_hash,
            previousEventId: Number(row.last_event_id),
          });
          const fingerprint = sha256({
            sourceType,
            sourceAccount,
            scope,
            entityType: row.entity_type,
            entityKey: row.entity_key,
            operation: "removed",
            runId,
          });
          const result = insertObservation.run(
            fingerprint, runId, sourceType, sourceAccount, scope, row.entity_type, row.entity_key,
            observedAt, sha256(payloadJson), payloadJson, evidenceJson, "removed",
          );
          removed += Number(result.changes);
          deleteCurrent.run(sourceType, sourceAccount, scope, row.entity_type, row.entity_key);
        }

        db.prepare(`
          INSERT INTO projection_scope
            (source_type, source_account, scope, status, last_complete_run_id, updated_at)
          VALUES (?, ?, ?, 'verified', ?, ?)
          ON CONFLICT(source_type, source_account, scope) DO UPDATE SET
            status = 'verified',
            last_complete_run_id = excluded.last_complete_run_id,
            updated_at = excluded.updated_at
        `).run(sourceType, sourceAccount, scope, runId, observedAt);

        db.prepare(`
          INSERT INTO source_checkpoint
            (source_type, source_account, scope, cursor_json, last_complete_run_id, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(source_type, source_account, scope) DO UPDATE SET
            cursor_json = excluded.cursor_json,
            last_complete_run_id = excluded.last_complete_run_id,
            updated_at = excluded.updated_at
        `).run(sourceType, sourceAccount, scope, JSON.stringify(cursor), runId, observedAt);

        const stats = { inserted, duplicates, changed, restored, removed };
        if (finalizeRun !== null) {
          if (!finalizeRun || typeof finalizeRun.finishedAt !== "string" || typeof finalizeRun.lockKey !== "string") {
            throw new TypeError("Atomic run finalization requires finishedAt and lockKey");
          }
          const finalized = db.prepare(`
            UPDATE automation_run
            SET status = 'verified', finished_at = ?, error_code = NULL, stats_json = ?
            WHERE id = ? AND status = 'attempted'
          `).run(finalizeRun.finishedAt, JSON.stringify(stats), runId);
          if (Number(finalized.changes) !== 1) {
            throw new Error("Verified run could not be atomically finalized");
          }
          const released = db.prepare("DELETE FROM ingestion_lock WHERE lock_key = ? AND run_id = ?")
            .run(finalizeRun.lockKey, runId);
          if (Number(released.changes) !== 1) {
            throw new Error("Ingestion lock could not be atomically released");
          }
        }

        db.exec("COMMIT");
        return { ...stats, runFinalized: finalizeRun !== null };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    countEvents: () => Number(db.prepare("SELECT COUNT(*) AS count FROM observation_event").get().count),
    countRuns: () => Number(db.prepare("SELECT COUNT(*) AS count FROM automation_run").get().count),
    countCurrentEntities: () => Number(db.prepare("SELECT COUNT(*) AS count FROM current_entity").get().count),
    countScopeCommits: () => Number(db.prepare("SELECT COUNT(*) AS count FROM scope_commit").get().count),
    getRun: (id) => db.prepare("SELECT * FROM automation_run WHERE id = ?").get(id) || null,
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
        stats: JSON.parse(row.stats_json || "{}"),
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
      latestRun: db.prepare(`
        SELECT id, trigger_name, source_type, scope, operation_mode, status, started_at, finished_at, error_code
        FROM automation_run ORDER BY started_at DESC LIMIT 1
      `).get() || null,
    }),
  });
}

function verificationPreservationError(message) {
  const error = new Error(message);
  error.code = "verification_preservation_conflict";
  return error;
}

function parseVerificationPreservationMarker(evidenceJson) {
  let marker;
  try {
    marker = JSON.parse(evidenceJson);
  } catch {
    throw verificationPreservationError("Carried verification marker is malformed");
  }
  if (!marker
    || marker.journal !== "verification-preservation-v1"
    || typeof marker.preservedLastVerifiedAt !== "string"
    || !Number.isFinite(Date.parse(marker.preservedLastVerifiedAt))
    || typeof marker.preservedLastRunId !== "string"
    || marker.preservedLastRunId.length === 0) {
    throw verificationPreservationError("Carried verification marker is invalid");
  }
  return marker;
}

function migrate(db) {
  const hasMigrationTable = db.prepare(`
    SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migration'
  `).get();
  const applied = hasMigrationTable
    ? new Set(db.prepare("SELECT version FROM schema_migration").all().map((row) => row.version))
    : new Set();

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(migration.sql);
      db.prepare("INSERT INTO schema_migration(version, applied_at) VALUES (?, ?)")
        .run(migration.version, new Date().toISOString());
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}
