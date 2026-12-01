import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVerifiedSnapshot } from "../src/backup.js";
import { openStore } from "../src/store.js";

test("verified snapshot preserves a non-empty Jarvis database", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-backup-"));
  const sourcePath = path.join(dir, "source.sqlite");
  const targetPath = path.join(dir, "snapshot.sqlite");

  const store = openStore(sourcePath);
  store.startRun({
    id: "backup-test-run",
    triggerName: "test",
    sourceType: "fixture",
    sourceAccount: "local",
    scope: "backup",
    operationMode: "halt",
    startedAt: "2026-09-03T20:00:00.000Z",
  });
  store.finishRun({
    id: "backup-test-run",
    status: "blocked",
    finishedAt: "2026-09-03T20:00:01.000Z",
    errorCode: "fixture",
  });
  store.close();

  const result = await createVerifiedSnapshot({ sourcePath, targetPath });
  assert.equal(result.source.integrity, "ok");
  assert.equal(result.snapshot.integrity, "ok");
  assert.equal(result.snapshot.schemaVersion, 3);
  assert.equal(result.snapshot.runs, 1);
  assert.deepEqual(result.snapshot, result.source);
  assert.equal(fs.existsSync(targetPath), true);

  const restored = openStore(targetPath);
  assert.equal(restored.getStatus().runs, 1);
  assert.equal(restored.getStatus().integrity, "ok");
  restored.close();
});

test("backup refuses to overwrite an existing target without explicit replacement", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-backup-existing-"));
  const sourcePath = path.join(dir, "source.sqlite");
  const targetPath = path.join(dir, "snapshot.sqlite");
  const store = openStore(sourcePath);
  store.close();
  fs.writeFileSync(targetPath, "do-not-overwrite");

  await assert.rejects(
    createVerifiedSnapshot({ sourcePath, targetPath }),
    /already exists/,
  );
  assert.equal(fs.readFileSync(targetPath, "utf8"), "do-not-overwrite");
});

test("backup refuses to snapshot while an ingestion lock is active", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-backup-lock-"));
  const sourcePath = path.join(dir, "source.sqlite");
  const targetPath = path.join(dir, "snapshot.sqlite");
  const store = openStore(sourcePath);
  store.startRun({
    id: "locked-run",
    triggerName: "test",
    sourceType: "fixture",
    sourceAccount: "local",
    scope: "locked",
    operationMode: "read_only",
    startedAt: "2026-09-03T20:00:00.000Z",
  });
  assert.equal(store.acquireLock({
    lockKey: "fixture:local:locked",
    runId: "locked-run",
    acquiredAt: "2026-09-03T20:00:00.000Z",
  }), true);
  store.close();

  await assert.rejects(
    createVerifiedSnapshot({ sourcePath, targetPath }),
    /ingestion lock is active/,
  );
  assert.equal(fs.existsSync(targetPath), false);
});

test("backup target must differ from source", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-backup-same-"));
  const sourcePath = path.join(dir, "source.sqlite");
  const store = openStore(sourcePath);
  store.close();

  await assert.rejects(
    createVerifiedSnapshot({ sourcePath, targetPath: sourcePath }),
    /must differ/,
  );
});
