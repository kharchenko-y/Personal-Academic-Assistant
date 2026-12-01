import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openStore } from "../src/store.js";

test("v1 database migrates to replay schema without inventing current state", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-v1-migration-"));
  const dbPath = path.join(directory, "state.sqlite");
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE schema_migration (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
    INSERT INTO schema_migration(version, applied_at) VALUES (1, '2026-09-03T00:00:00.000Z');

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
      schema_version INTEGER NOT NULL DEFAULT 1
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

    PRAGMA user_version = 1;
  `);
  legacy.close();

  const store = openStore(dbPath);
  t.after(() => {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  assert.equal(store.getStatus().schemaVersion, 3);
  assert.equal(store.integrityCheck(), "ok");
  assert.equal(store.countCurrentEntities(), 0);
  assert.equal(store.countScopeCommits(), 0);
  assert.deepEqual(
    store.getProjectionScope({ sourceType: "vu_moodle", sourceAccount: "emokymai.vu.lt", scope: "active_courses" }),
    { status: "uninitialized", lastCompleteRunId: null, updatedAt: null },
  );
});
