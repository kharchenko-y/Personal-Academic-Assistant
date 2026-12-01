import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { prepareGoogleCalendarProductionPromotion } from "../src/academic/google-calendar-production-promotion.js";
import { prepareGoogleCalendarStage } from "../src/academic/google-calendar-stage.js";
import { runGoogleCalendarStagedLiveIngestion } from "../src/academic/google-calendar-staged-live.js";
import { runIngestion } from "../src/ingest.js";
import { openStore } from "../src/store.js";

function silentLogger() {
  return Object.freeze({ info() {}, warn() {}, error() {} });
}

async function addManualScope(filePath, key) {
  const store = openStore(filePath);
  try {
    await runIngestion({
      store,
      config: Object.freeze({ operationMode: "read_only", allowNetwork: false }),
      logger: silentLogger(),
      scope: "manual_commitments",
      triggerName: "test_manual",
      createId: () => `run-${key}`,
      now: () => new Date("2026-09-05T10:00:00Z"),
      adapter: Object.freeze({
        sourceType: "manual",
        sourceAccount: "local",
        readOnly: true,
        async read() {
          return {
            complete: true,
            cursor: { key },
            items: [{
              entityType: "manual_commitment",
              entityKey: key,
              payload: { title: key },
              evidence: { source: "fixture" },
            }],
          };
        },
      }),
    });
  } finally {
    store.close();
  }
}

test("promotion preflight rejects stage drift outside google_calendar", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-calendar-promotion-noncalendar-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source.sqlite");
  const stage = path.join(dir, "stage.sqlite");

  await addManualScope(source, "source-seed");
  await prepareGoogleCalendarStage({ sourcePath: source, stagePath: stage, nowUnix: 1_788_600_000 });
  await runGoogleCalendarStagedLiveIngestion({
    stagePath: stage,
    account: "default",
    logger: silentLogger(),
    now: () => Date.parse("2026-09-05T11:00:00Z"),
    client: {
      async listCalendars() {
        return { items: [{ id: "primary", summary: "Primary", accessRole: "owner" }] };
      },
      async listOccurrences() {
        return { items: [] };
      },
    },
  });

  await addManualScope(stage, "stage-only-drift");

  await assert.rejects(prepareGoogleCalendarProductionPromotion({
    sourcePath: source,
    stagePath: stage,
    backupPath: path.join(dir, "backup.sqlite"),
    candidatePath: path.join(dir, "candidate.sqlite"),
    nowUnix: 1_788_604_000,
  }), (error) => ["non_calendar_state_changed", "stage_replay_mismatch"].includes(error.code));
});
