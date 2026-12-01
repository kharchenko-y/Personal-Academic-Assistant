import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { captureCalendarShadowSnapshot } from "../src/academic/calendar-shadow-snapshot.js";
import { openStore } from "../src/store.js";

const STATUS_KEYS = ["runs", "events", "checkpoints", "currentEntities", "projectionScopes", "scopeCommits", "activeLocks"];

test("uninitialized Calendar snapshot recommends two refreshes without mutating World State", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-calendar-snapshot-"));
  const dbPath = path.join(directory, "state.sqlite");
  let store = openStore(dbPath);
  const before = store.getStatus();
  store.close();
  store = null;
  t.after(() => {
    store?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const snapshot = captureCalendarShadowSnapshot({
    dbPath,
    account: "default",
    nowUnix: Math.floor(Date.parse("2026-09-04T09:00:00Z") / 1000),
    horizonDays: 14,
  });

  assert.equal(snapshot.replay.matched, true);
  assert.equal(snapshot.calendar.freshness.state, "incomplete");
  assert.equal(snapshot.calendar.schedule, null);
  assert.equal(snapshot.plan.summary.refreshNow, 2);
  assert.deepEqual(snapshot.plan.steps.map((step) => step.decision), ["refresh", "refresh"]);

  store = openStore(dbPath);
  const after = store.getStatus();
  for (const key of STATUS_KEYS) assert.equal(after[key], before[key], key);
});
