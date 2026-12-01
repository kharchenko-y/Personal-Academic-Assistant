import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openStore } from "../src/store.js";

test("latest source-scope runtime evidence ignores newer blocked runs", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-run-evidence-"));
  const store = openStore(path.join(directory, "state.sqlite"));
  t.after(() => {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const base = {
    triggerName: "cli",
    sourceType: "vu_moodle",
    sourceAccount: "emokymai.vu.lt",
    scope: "active_grade_items",
    operationMode: "read_only",
  };
  store.startRun({ ...base, id: "failed-provider", startedAt: "2026-09-03T21:14:51.000Z" });
  store.finishRun({
    id: "failed-provider",
    status: "failed",
    finishedAt: "2026-09-03T21:14:52.000Z",
    errorCode: "nopermissions",
  });

  store.startRun({
    ...base,
    id: "later-blocked",
    operationMode: "halt",
    startedAt: "2026-09-03T21:20:00.000Z",
  });
  store.finishRun({
    id: "later-blocked",
    status: "blocked",
    finishedAt: "2026-09-03T21:20:00.100Z",
    errorCode: "safe_mode_halt",
  });

  const latest = store.getLatestRunForScope({
    sourceType: "vu_moodle",
    sourceAccount: "emokymai.vu.lt",
    scope: "active_grade_items",
  });
  assert.equal(latest.id, "failed-provider");
  assert.equal(latest.status, "failed");
  assert.equal(latest.errorCode, "nopermissions");
});
