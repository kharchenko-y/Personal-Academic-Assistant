import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runIngestion } from "../src/ingest.js";
import { openStore } from "../src/store.js";

const quietLogger = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });

test("halt mode blocks connector execution", async (t) => {
  const fixture = createFixture(t);
  let calls = 0;
  const adapter = fakeAdapter(async () => {
    calls += 1;
    return complete([{ entityType: "course", entityKey: "1", payload: { name: "A" } }]);
  });
  const result = await runIngestion({
    store: fixture.store,
    adapter,
    config: { operationMode: "halt" },
    logger: quietLogger,
    scope: "courses",
  });
  assert.equal(result.status, "blocked");
  assert.equal(calls, 0);
  assert.equal(fixture.store.countEvents(), 0);
  assert.equal(fixture.store.countCurrentEntities(), 0);
  assert.equal(fixture.store.getRun(result.runId).status, "blocked");
  assert.equal(scopeState(fixture).status, "uninitialized");
});

test("identical complete reads are idempotent and refresh one projection", async (t) => {
  const fixture = createFixture(t);
  const adapter = fakeAdapter(async () => complete([
    { entityType: "course", entityKey: "1", payload: { name: "Networks", progress: null }, evidence: { id: 1 } },
  ]));
  const args = ingestionArgs(fixture, adapter, "courses");
  const first = await runIngestion(args);
  const second = await runIngestion(args);
  assert.deepEqual([first.inserted, first.duplicates], [1, 0]);
  assert.deepEqual([second.inserted, second.duplicates], [0, 1]);
  assert.equal(fixture.store.countEvents(), 1);
  assert.equal(fixture.store.countRuns(), 2);
  assert.equal(fixture.store.countCurrentEntities(), 1);
  assert.equal(fixture.store.integrityCheck(), "ok");
  assert.equal(scopeState(fixture).status, "verified");
  const current = currentEntities(fixture);
  assert.equal(current.length, 1);
  assert.equal(current[0].payload.name, "Networks");
  assert.equal(current[0].verificationStatus, "verified");
  assert.deepEqual(
    {
      integrity: fixture.store.getStatus().integrity,
      schemaVersion: fixture.store.getStatus().schemaVersion,
      runs: fixture.store.getStatus().runs,
      events: fixture.store.getStatus().events,
      checkpoints: fixture.store.getStatus().checkpoints,
      currentEntities: fixture.store.getStatus().currentEntities,
      projectionScopes: fixture.store.getStatus().projectionScopes,
      staleProjectionScopes: fixture.store.getStatus().staleProjectionScopes,
      activeLocks: fixture.store.getStatus().activeLocks,
    },
    {
      integrity: "ok",
      schemaVersion: 3,
      runs: 2,
      events: 1,
      checkpoints: 1,
      currentEntities: 1,
      projectionScopes: 1,
      staleProjectionScopes: 0,
      activeLocks: 0,
    },
  );
  assert.equal(fixture.store.getRun(first.runId).status, "verified");
  assert.ok(fixture.store.getRun(first.runId).finished_at);
  assert.equal(fixture.store.getRun(second.runId).status, "verified");
  assert.equal(fixture.store.getStatus().activeLocks, 0);
});

test("changed content creates a new observation and replaces current state", async (t) => {
  const fixture = createFixture(t);
  let version = 1;
  const adapter = fakeAdapter(async () => complete([
    { entityType: "assignment", entityKey: "42", payload: { due: version } },
  ]));
  const args = ingestionArgs(fixture, adapter, "assignments");
  await runIngestion(args);
  version = 2;
  const second = await runIngestion(args);
  assert.equal(second.changed, 1);
  assert.equal(fixture.store.countEvents(), 2);
  assert.equal(currentEntities(fixture, "assignments")[0].payload.due, 2);
});

test("complete scope records removal without keeping a ghost current entity", async (t) => {
  const fixture = createFixture(t);
  let items = [
    { entityType: "course", entityKey: "1", payload: { name: "A" } },
    { entityType: "course", entityKey: "2", payload: { name: "B" } },
  ];
  const adapter = fakeAdapter(async () => complete(items));
  const args = ingestionArgs(fixture, adapter, "courses");
  await runIngestion(args);
  items = [items[0]];
  const second = await runIngestion(args);
  assert.equal(second.removed, 1);
  assert.equal(fixture.store.countEvents(), 3);
  assert.equal(fixture.store.countCurrentEntities(), 1);
  assert.deepEqual(currentEntities(fixture).map((item) => item.entityKey), ["1"]);
  assert.equal(scopeState(fixture).status, "verified");
});

test("an entity can be restored after authoritative removal", async (t) => {
  const fixture = createFixture(t);
  let present = true;
  const course = { entityType: "course", entityKey: "1", payload: { name: "A" } };
  const adapter = fakeAdapter(async () => complete(present ? [course] : []));
  const args = ingestionArgs(fixture, adapter, "courses");
  await runIngestion(args);
  present = false;
  await runIngestion(args);
  present = true;
  const restored = await runIngestion(args);
  assert.equal(restored.restored, 1);
  assert.equal(fixture.store.countEvents(), 3);
  assert.equal(fixture.store.countCurrentEntities(), 1);
  assert.equal(currentEntities(fixture)[0].payload.name, "A");
});

test("failed refresh preserves last-known projection and marks the scope stale", async (t) => {
  const fixture = createFixture(t);
  let fail = false;
  const adapter = fakeAdapter(async () => {
    if (fail) throw Object.assign(new Error("offline"), { code: "network_error" });
    return complete([{ entityType: "course", entityKey: "1", payload: { name: "A" } }]);
  });
  const args = ingestionArgs(fixture, adapter, "courses");
  const first = await runIngestion(args);
  const checkpointBeforeFailure = fixture.store.getCheckpoint(scopeIdentity(fixture));
  fail = true;
  await assert.rejects(() => runIngestion(args), { code: "network_error" });
  assert.equal(fixture.store.countEvents(), 1);
  assert.equal(fixture.store.countCurrentEntities(), 1);
  assert.equal(currentEntities(fixture)[0].payload.name, "A");
  assert.equal(scopeState(fixture).status, "stale");
  assert.equal(scopeState(fixture).lastCompleteRunId, first.runId);
  assert.deepEqual(fixture.store.getCheckpoint(scopeIdentity(fixture)), checkpointBeforeFailure);
});

test("failed first read does not invent a projection or advance checkpoint", async (t) => {
  const fixture = createFixture(t);
  const adapter = fakeAdapter(async () => { throw Object.assign(new Error("offline"), { code: "network_error" }); });
  await assert.rejects(() => runIngestion(ingestionArgs(fixture, adapter, "courses")));
  assert.equal(fixture.store.getCheckpoint(scopeIdentity(fixture)), null);
  assert.equal(fixture.store.countEvents(), 0);
  assert.equal(fixture.store.countCurrentEntities(), 0);
  assert.equal(scopeState(fixture).status, "uninitialized");
});

test("incomplete scope is rejected without deleting last-known state", async (t) => {
  const fixture = createFixture(t);
  let incomplete = false;
  const adapter = fakeAdapter(async () => incomplete
    ? { complete: false, items: [] }
    : complete([{ entityType: "course", entityKey: "1", payload: { name: "A" } }]));
  const args = ingestionArgs(fixture, adapter, "courses");
  await runIngestion(args);
  incomplete = true;
  await assert.rejects(() => runIngestion(args), { code: "incomplete_scope" });
  assert.equal(fixture.store.countEvents(), 1);
  assert.equal(fixture.store.countCurrentEntities(), 1);
  assert.equal(scopeState(fixture).status, "stale");
});

test("a concurrent trigger for the same source scope is blocked", async (t) => {
  const fixture = createFixture(t);
  let releaseRead;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const blockedRead = new Promise((resolve) => { releaseRead = resolve; });
  const adapter = fakeAdapter(async () => {
    markStarted();
    await blockedRead;
    return complete([{ entityType: "course", entityKey: "1", payload: { name: "A" } }]);
  });
  const args = ingestionArgs(fixture, adapter, "courses");
  const firstPromise = runIngestion(args);
  await started;
  const second = await runIngestion(args);
  assert.equal(second.status, "blocked");
  releaseRead();
  const first = await firstPromise;
  assert.equal(first.status, "verified");
  assert.equal(fixture.store.countEvents(), 1);
  assert.equal(fixture.store.countCurrentEntities(), 1);
});

test("run finalization failure rolls back scope state checkpoint commit and lock atomically", async (t) => {
  const fixture = createFixture(t);
  let version = 1;
  const adapter = fakeAdapter(async () => complete([
    { entityType: "course", entityKey: "1", payload: { version } },
  ]));
  const args = ingestionArgs(fixture, adapter, "courses");
  const first = await runIngestion(args);
  const checkpointBefore = fixture.store.getCheckpoint(scopeIdentity(fixture));
  const entityBefore = currentEntities(fixture)[0];
  const eventsBefore = fixture.store.countEvents();
  const commitsBefore = fixture.store.countScopeCommits();

  const faultDb = new DatabaseSync(fixture.dbPath);
  faultDb.exec(`
    CREATE TRIGGER synthetic_fail_verified_run
    BEFORE UPDATE OF status ON automation_run
    WHEN NEW.status = 'verified'
    BEGIN
      SELECT RAISE(ABORT, 'synthetic verified-run finalization failure');
    END;
  `);
  faultDb.close();

  version = 2;
  await assert.rejects(
    () => runIngestion(args),
    (error) => error?.name === "IngestionError" && error?.code === "ERR_SQLITE_ERROR",
  );

  assert.equal(fixture.store.countEvents(), eventsBefore);
  assert.equal(fixture.store.countScopeCommits(), commitsBefore);
  assert.deepEqual(fixture.store.getCheckpoint(scopeIdentity(fixture)), checkpointBefore);
  const entityAfter = currentEntities(fixture)[0];
  assert.deepEqual(entityAfter.payload, entityBefore.payload);
  assert.equal(entityAfter.lastEventId, entityBefore.lastEventId);
  assert.equal(entityAfter.lastRunId, entityBefore.lastRunId);
  assert.equal(scopeState(fixture).status, "stale");
  assert.equal(scopeState(fixture).lastCompleteRunId, first.runId);
  assert.equal(fixture.store.getStatus().activeLocks, 0);
  assert.equal(fixture.store.getStatus().latestRun.status, "failed");
});

function createFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-core-test-"));
  const dbPath = path.join(directory, "state.sqlite");
  const store = openStore(dbPath);
  t.after(() => {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { store, dbPath };
}

function ingestionArgs(fixture, adapter, scope) {
  return {
    store: fixture.store,
    adapter,
    config: { operationMode: "read_only" },
    logger: quietLogger,
    scope,
  };
}

function fakeAdapter(read) {
  return Object.freeze({ sourceType: "fixture", sourceAccount: "test", readOnly: true, read });
}

function scopeIdentity(fixture, scope = "courses") {
  return { sourceType: "fixture", sourceAccount: "test", scope };
}

function scopeState(fixture, scope = "courses") {
  return fixture.store.getProjectionScope(scopeIdentity(fixture, scope));
}

function currentEntities(fixture, scope = "courses") {
  return fixture.store.getCurrentEntities(scopeIdentity(fixture, scope));
}

function complete(items) {
  return { complete: true, items, cursor: { page: 1 } };
}
