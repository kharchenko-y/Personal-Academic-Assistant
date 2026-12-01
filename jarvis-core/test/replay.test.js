import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runIngestion } from "../src/ingest.js";
import { rebuildReplay, verifyReplay } from "../src/replay.js";
import { openStore } from "../src/store.js";

const quietLogger = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });

test("duplicate-only complete refreshes remain replayable with fresh evidence", async (t) => {
  const fixture = createFixture(t);
  let probe = 0;
  const adapter = fakeAdapter(async () => {
    probe += 1;
    return complete([{ entityType: "course", entityKey: "1", payload: { name: "Networks" }, evidence: { probe } }]);
  });

  await runIngestion(ingestionArgs(fixture.store, adapter, "courses"));
  await runIngestion(ingestionArgs(fixture.store, adapter, "courses"));
  assert.equal(fixture.store.countEvents(), 1);
  assert.equal(fixture.store.countScopeCommits(), 2);
  assert.equal(fixture.store.getCurrentEntities(identity("courses"))[0].evidence.probe, 2);
  fixture.closeStore();

  const result = verifyReplay(fixture.dbPath);
  assert.equal(result.matched, true);
  assert.equal(result.replayableScopes, 1);
  assert.equal(result.replayableEntities, 1);
  assert.equal(result.scopeCommits, 2);
  assert.equal(result.migrationBaselines, 0);
});

test("rebuild restores deliberately corrupted projection tables from append-only commits", async (t) => {
  const fixture = createFixture(t);
  const adapter = fakeAdapter(async () => complete([
    { entityType: "course", entityKey: "1", payload: { name: "A" }, evidence: { source: "fixture" } },
    { entityType: "course", entityKey: "2", payload: { name: "B" }, evidence: { source: "fixture" } },
  ]));
  await runIngestion(ingestionArgs(fixture.store, adapter, "courses"));
  fixture.closeStore();

  const db = new DatabaseSync(fixture.dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  db.prepare(`
    UPDATE current_entity SET evidence_json = '{"corrupt":true}'
    WHERE source_type = 'fixture' AND source_account = 'test' AND scope = 'courses' AND entity_key = '1'
  `).run();
  db.prepare(`
    UPDATE projection_scope SET status = 'stale', updated_at = '2099-01-01T00:00:00.000Z'
    WHERE source_type = 'fixture' AND source_account = 'test' AND scope = 'courses'
  `).run();
  db.prepare(`
    UPDATE source_checkpoint SET cursor_json = '{"corrupt":true}'
    WHERE source_type = 'fixture' AND source_account = 'test' AND scope = 'courses'
  `).run();
  db.close();

  assert.equal(verifyReplay(fixture.dbPath).matched, false);
  const rebuilt = rebuildReplay(fixture.dbPath);
  assert.equal(rebuilt.matched, true);
  assert.equal(rebuilt.scopesRebuilt, 1);
  assert.equal(rebuilt.entitiesRebuilt, 2);
  assert.equal(rebuilt.afterDigest, rebuilt.expectedDigest);
  assert.equal(verifyReplay(fixture.dbPath).matched, true);

  const restored = openStore(fixture.dbPath);
  try {
    assert.deepEqual(restored.getCurrentEntities(identity("courses")).map((item) => item.payload.name), ["A", "B"]);
    assert.equal(restored.getProjectionScope(identity("courses")).status, "verified");
    assert.deepEqual(restored.getCheckpoint(identity("courses")).cursor, { page: 1 });
  } finally {
    restored.close();
  }
});

test("replay preserves stale scope semantics after a failed provider refresh", async (t) => {
  const fixture = createFixture(t);
  let fail = false;
  const adapter = fakeAdapter(async () => {
    if (fail) throw Object.assign(new Error("offline"), { code: "network_error" });
    return complete([{ entityType: "course", entityKey: "1", payload: { name: "A" } }]);
  });

  const good = await runIngestion(ingestionArgs(fixture.store, adapter, "courses"));
  const checkpoint = fixture.store.getCheckpoint(identity("courses"));
  fail = true;
  await assert.rejects(() => runIngestion(ingestionArgs(fixture.store, adapter, "courses")), { code: "network_error" });
  assert.equal(fixture.store.getProjectionScope(identity("courses")).status, "stale");
  fixture.closeStore();

  assert.equal(verifyReplay(fixture.dbPath).matched, true);
  rebuildReplay(fixture.dbPath);

  const restored = openStore(fixture.dbPath);
  try {
    assert.equal(restored.getProjectionScope(identity("courses")).status, "stale");
    assert.equal(restored.getProjectionScope(identity("courses")).lastCompleteRunId, good.runId);
    assert.deepEqual(restored.getCheckpoint(identity("courses")), checkpoint);
    assert.equal(restored.getCurrentEntities(identity("courses"))[0].verificationStatus, "verified");
  } finally {
    restored.close();
  }
});

test("replay maintenance is blocked while an ingestion lock is active", (t) => {
  const fixture = createFixture(t);
  fixture.store.startRun({
    id: "lock-run",
    triggerName: "test",
    sourceType: "fixture",
    sourceAccount: "test",
    scope: "courses",
    operationMode: "read_only",
    startedAt: "2026-09-04T00:00:00.000Z",
  });
  assert.equal(fixture.store.acquireLock({
    lockKey: "fixture:test:courses",
    runId: "lock-run",
    acquiredAt: "2026-09-04T00:00:00.000Z",
  }), true);
  fixture.closeStore();

  assert.throws(() => verifyReplay(fixture.dbPath), { code: "replay_scope_locked" });
  assert.throws(() => rebuildReplay(fixture.dbPath), { code: "replay_scope_locked" });
});

function createFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-replay-test-"));
  const dbPath = path.join(directory, "state.sqlite");
  const store = openStore(dbPath);
  let closed = false;
  t.after(() => {
    if (!closed) store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return {
    dbPath,
    store,
    closeStore() {
      if (closed) return;
      store.close();
      closed = true;
    },
  };
}

function ingestionArgs(store, adapter, scope) {
  return {
    store,
    adapter,
    config: { operationMode: "read_only" },
    logger: quietLogger,
    scope,
  };
}

function fakeAdapter(read) {
  return Object.freeze({ sourceType: "fixture", sourceAccount: "test", readOnly: true, read });
}

function identity(scope) {
  return { sourceType: "fixture", sourceAccount: "test", scope };
}

function complete(items) {
  return { complete: true, items, cursor: { page: 1 } };
}
