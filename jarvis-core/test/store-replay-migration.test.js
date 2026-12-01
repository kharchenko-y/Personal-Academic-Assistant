import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { verifyReplay } from "../src/replay.js";
import { openStore } from "../src/store.js";

test("v2 current projection becomes an explicit migration replay baseline", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-v2-replay-migration-"));
  const dbPath = path.join(directory, "state.sqlite");
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE schema_migration (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
    INSERT INTO schema_migration(version, applied_at) VALUES
      (1, '2026-09-03T00:00:00.000Z'),
      (2, '2026-09-03T01:00:00.000Z');

    CREATE TABLE automation_run (
      id TEXT PRIMARY KEY,
      trigger_name TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_account TEXT NOT NULL,
      scope TEXT NOT NULL,
      operation_mode TEXT NOT NULL,
      status TEXT NOT NULL,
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
      schema_version INTEGER NOT NULL DEFAULT 1,
      operation TEXT NOT NULL DEFAULT 'observed'
    );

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
      verification_status TEXT NOT NULL,
      PRIMARY KEY (source_type, source_account, scope, entity_type, entity_key)
    );

    CREATE TABLE projection_scope (
      source_type TEXT NOT NULL,
      source_account TEXT NOT NULL,
      scope TEXT NOT NULL,
      status TEXT NOT NULL,
      last_complete_run_id TEXT NOT NULL REFERENCES automation_run(id),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (source_type, source_account, scope)
    );

    INSERT INTO automation_run
      (id, trigger_name, source_type, source_account, scope, operation_mode, status, started_at, finished_at)
    VALUES
      ('run-1', 'fixture', 'fixture', 'test', 'courses', 'read_only', 'verified',
       '2026-09-03T02:00:00.000Z', '2026-09-03T02:00:01.000Z');

    INSERT INTO observation_event
      (event_fingerprint, run_id, source_type, source_account, scope, entity_type, entity_key,
       observed_at, content_hash, payload_json, evidence_json, schema_version, operation)
    VALUES
      ('fp-1', 'run-1', 'fixture', 'test', 'courses', 'course', '1',
       '2026-09-03T02:00:00.500Z', 'hash-1', '{"name":"A"}', '{"provider":"fixture"}', 1, 'observed');

    INSERT INTO current_entity
      (source_type, source_account, scope, entity_type, entity_key, content_hash, payload_json, evidence_json,
       first_observed_at, last_verified_at, last_event_id, last_run_id, verification_status)
    VALUES
      ('fixture', 'test', 'courses', 'course', '1', 'hash-1', '{"name":"A"}', '{"provider":"fixture"}',
       '2026-09-03T02:00:00.500Z', '2026-09-03T02:00:00.500Z', 1, 'run-1', 'verified');

    INSERT INTO projection_scope
      (source_type, source_account, scope, status, last_complete_run_id, updated_at)
    VALUES
      ('fixture', 'test', 'courses', 'verified', 'run-1', '2026-09-03T02:00:00.500Z');

    INSERT INTO source_checkpoint
      (source_type, source_account, scope, cursor_json, last_complete_run_id, updated_at)
    VALUES
      ('fixture', 'test', 'courses', '{"page":1}', 'run-1', '2026-09-03T02:00:00.500Z');

    PRAGMA user_version = 2;
  `);
  legacy.close();

  const store = openStore(dbPath);
  assert.equal(store.getStatus().schemaVersion, 3);
  assert.equal(store.countScopeCommits(), 1);
  assert.equal(store.countCurrentEntities(), 1);
  assert.equal(store.integrityCheck(), "ok");
  assert.equal(store.getCurrentEntities({ sourceType: "fixture", sourceAccount: "test", scope: "courses" })[0].payload.name, "A");
  store.close();

  const replay = verifyReplay(dbPath);
  assert.equal(replay.matched, true);
  assert.equal(replay.replayableScopes, 1);
  assert.equal(replay.replayableEntities, 1);
  assert.equal(replay.migrationBaselines, 1);
});
