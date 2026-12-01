import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLocalManualCommitmentsAdapter } from "../src/adapters/local-manual-commitments.js";
import { runIngestion } from "../src/ingest.js";
import { verifyReplay } from "../src/replay.js";
import { openStore } from "../src/store.js";

const quietLogger = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });

function commitment() {
  return {
    id: "resit-atds",
    title: "ATDS resit",
    domain: "academic",
    kind: "resit",
    obligation: "required",
    status: "active",
    confirmedAt: "2026-08-28T12:00:00+03:00",
    startsAt: "2026-09-11T12:00:00+03:00",
    endsAt: "2026-09-11T13:30:00+03:00",
  };
}

function write(filePath, commitments) {
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, commitments }, null, 2));
}

test("manual commitment file is idempotent, authoritative, removable, restorable and replayable", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-manual-world-state-"));
  const dbPath = path.join(dir, "state.sqlite");
  const filePath = path.join(dir, "commitments.json");
  const store = openStore(dbPath);
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  write(filePath, [commitment()]);
  const adapter = createLocalManualCommitmentsAdapter({ filePath, account: "local", now: () => 2_000_000_000_000 });
  const args = {
    store,
    adapter,
    config: { operationMode: "read_only" },
    logger: quietLogger,
    scope: "manual_commitments",
  };

  const first = await runIngestion(args);
  assert.equal(first.status, "verified");
  assert.equal(first.inserted, 1);
  assert.equal(store.getCurrentEntities({
    sourceType: "manual_academic",
    sourceAccount: "local",
    scope: "manual_commitments",
    entityType: "manual_commitment",
  }).length, 1);

  const duplicate = await runIngestion(args);
  assert.equal(duplicate.inserted, 0);
  assert.equal(duplicate.duplicates, 1);

  write(filePath, []);
  const removed = await runIngestion(args);
  assert.equal(removed.removed, 1);
  assert.equal(store.getCurrentEntities({
    sourceType: "manual_academic",
    sourceAccount: "local",
    scope: "manual_commitments",
    entityType: "manual_commitment",
  }).length, 0);

  write(filePath, [commitment()]);
  const restored = await runIngestion(args);
  assert.equal(restored.restored, 1);
  assert.equal(restored.inserted >= 1, true);

  const replay = verifyReplay(dbPath);
  assert.equal(replay.matched, true);
  assert.equal(replay.replayableScopes, 1);
  assert.equal(replay.replayableEntities, 1);
});
