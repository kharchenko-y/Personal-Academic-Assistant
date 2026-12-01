import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { canonicalJson, sha256 } from "../canonical.js";
import {
  acquireWorldStateReadLease,
  assertWorldStatePublicationInspection,
} from "../world-state-access-ownership.js";

export function durableNonGmailDigest(dbPath, {
  ownerProof = null,
  publicationBarrierId = null,
} = {}) {
  const normalized = normalizeAbsolutePath(dbPath);
  let accessLease = null;
  let db;
  try {
    if (publicationBarrierId !== null) {
      assertWorldStatePublicationInspection({
        dbPath: normalized,
        ownerProof,
        publicationBarrierId,
      });
    } else {
      accessLease = acquireWorldStateReadLease(normalized);
    }
    db = new DatabaseSync(normalized, { readOnly: true, timeout: 5_000 });
    db.exec("PRAGMA query_only = ON; BEGIN");
    const state = {
      schemaVersion: Number(db.prepare("PRAGMA user_version").get().user_version),
      schemaMigrations: rows(db, "SELECT version, applied_at FROM schema_migration ORDER BY version"),
      replayControl: rows(db, "SELECT id, suppress_scope_commit FROM replay_control ORDER BY id"),
      runs: rows(db, `
        SELECT id, trigger_name, source_type, source_account, scope, operation_mode, status,
               started_at, finished_at, error_code, stats_json
        FROM automation_run WHERE source_type <> 'gmail' ORDER BY rowid
      `),
      events: rows(db, `
        SELECT id, event_fingerprint, run_id, source_type, source_account, scope, entity_type, entity_key,
               observed_at, content_hash, payload_json, evidence_json, schema_version, operation
        FROM observation_event WHERE source_type <> 'gmail' ORDER BY id
      `),
      checkpoints: rows(db, `
        SELECT source_type, source_account, scope, cursor_json, last_complete_run_id, updated_at
        FROM source_checkpoint WHERE source_type <> 'gmail'
        ORDER BY source_type, source_account, scope
      `),
      entities: rows(db, `
        SELECT source_type, source_account, scope, entity_type, entity_key, content_hash, payload_json, evidence_json,
               first_observed_at, last_verified_at, last_event_id, last_run_id, verification_status
        FROM current_entity WHERE source_type <> 'gmail'
        ORDER BY source_type, source_account, scope, entity_type, entity_key
      `),
      projections: rows(db, `
        SELECT source_type, source_account, scope, status, last_complete_run_id, updated_at
        FROM projection_scope WHERE source_type <> 'gmail'
        ORDER BY source_type, source_account, scope
      `),
      commits: rows(db, `
        SELECT id, source_type, source_account, scope, run_id, committed_at, cursor_json,
               max_event_id, entity_count, commit_kind
        FROM scope_commit WHERE source_type <> 'gmail' ORDER BY id
      `),
      commitMembers: rows(db, `
        SELECT m.commit_id, m.entity_type, m.entity_key, m.content_hash, m.payload_json, m.evidence_json,
               m.first_observed_at, m.last_event_id
        FROM scope_commit_member m
        JOIN scope_commit c ON c.id = m.commit_id
        WHERE c.source_type <> 'gmail'
        ORDER BY m.commit_id, m.entity_type, m.entity_key
      `),
    };
    db.exec("COMMIT");
    return sha256(canonicalJson(state));
  } catch (cause) {
    try { db?.exec("ROLLBACK"); } catch { /* preserve original failure */ }
    const error = new Error("Could not compute non-Gmail durable digest", { cause });
    error.code = "non_gmail_digest_failed";
    throw error;
  } finally {
    try { db?.close(); } finally { accessLease?.release(); }
  }
}

function rows(db, sql) {
  return db.prepare(sql).all().map((row) => Object.fromEntries(Object.entries(row)));
}

function normalizeAbsolutePath(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 4_096 || !path.isAbsolute(value)) {
    const error = new Error("A bounded absolute database path is required");
    error.code = "invalid_stage_path";
    throw error;
  }
  return path.resolve(value);
}
