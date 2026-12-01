import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  durableNonCalendarDigest,
  executeGoogleCalendarProductionPromotion,
  prepareGoogleCalendarProductionPromotion,
  verifyGoogleCalendarProductionPromotion,
} from "../src/academic/google-calendar-production-promotion.js";
import { prepareGoogleCalendarStage } from "../src/academic/google-calendar-stage.js";
import { runGoogleCalendarStagedLiveIngestion } from "../src/academic/google-calendar-staged-live.js";
import { runIngestion } from "../src/ingest.js";
import { verifyReplay } from "../src/replay.js";
import { openStore } from "../src/store.js";

function silentLogger() {
  return Object.freeze({ info() {}, warn() {}, error() {} });
}

async function seedManual(filePath) {
  const store = openStore(filePath);
  try {
    await runIngestion({
      store,
      config: Object.freeze({ operationMode: "read_only", allowNetwork: false }),
      logger: silentLogger(),
      scope: "manual_commitments",
      triggerName: "test_seed",
      now: () => new Date("2026-09-05T10:00:00Z"),
      createId: () => "manual-seed-run",
      adapter: Object.freeze({
        sourceType: "manual",
        sourceAccount: "local",
        readOnly: true,
        async read() {
          return {
            complete: true,
            cursor: { fixture: true },
            items: [{
              entityType: "manual_commitment",
              entityKey: "seed",
              payload: { title: "Seed commitment" },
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

function event(id) {
  return {
    id,
    status: "confirmed",
    summary: `Event ${id}`,
    start: { dateTime: "2026-09-06T10:00:00+03:00", timeZone: "Europe/Vilnius" },
    end: { dateTime: "2026-09-06T11:00:00+03:00", timeZone: "Europe/Vilnius" },
  };
}

test("Calendar promotion rejects same-source audit-only drift that leaves replay-current state unchanged", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-calendar-audit-drift-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source.sqlite");
  const stage = path.join(dir, "stage.sqlite");
  const backup = path.join(dir, "backup.sqlite");
  const candidate = path.join(dir, "candidate.sqlite");

  await seedManual(source);
  await prepareGoogleCalendarStage({ sourcePath: source, stagePath: stage, nowUnix: 1_788_600_000 });
  await runGoogleCalendarStagedLiveIngestion({
    stagePath: stage,
    account: "default",
    logger: silentLogger(),
    now: () => Date.parse("2026-09-05T11:00:00Z"),
    pageSize: 100,
    client: {
      async listCalendars() {
        return { items: [{ id: "primary", summary: "Primary", accessRole: "owner", primary: true }] };
      },
      async listOccurrences() {
        return { items: [event("audit-drift")] };
      },
    },
  });

  const before = verifyReplay(source);
  const store = openStore(source);
  try {
    const startedAt = "2026-09-05T11:30:00.000Z";
    store.startRun({
      id: "calendar-audit-only-drift-run",
      triggerName: "calendar_audit_only_drift",
      sourceType: "google_calendar",
      sourceAccount: "default",
      scope: "audit_only_scope",
      operationMode: "read_only",
      startedAt,
    });
    store.finishRun({
      id: "calendar-audit-only-drift-run",
      status: "failed",
      finishedAt: startedAt,
      errorCode: "synthetic_failed_attempt",
      stats: { auditOnly: true },
    });
  } finally {
    store.close();
  }

  const after = verifyReplay(source);
  assert.equal(after.actualDigest, before.actualDigest, "audit-only drift must remain replay-invisible for this witness");

  await assert.rejects(
    prepareGoogleCalendarProductionPromotion({
      sourcePath: source,
      stagePath: stage,
      backupPath: backup,
      candidatePath: candidate,
      nowUnix: 1_788_604_000,
    }),
    { code: "source_durable_base_changed" },
  );
  assert.equal(fs.existsSync(backup), false);
  assert.equal(fs.existsSync(candidate), false);
});

test("Calendar apply rejects audit-only durable drift after promotion preflight", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-calendar-post-preflight-drift-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source.sqlite");
  const stage = path.join(dir, "stage.sqlite");
  const backup = path.join(dir, "backup.sqlite");
  const candidate = path.join(dir, "candidate.sqlite");

  await seedManual(source);
  await prepareGoogleCalendarStage({ sourcePath: source, stagePath: stage, nowUnix: 1_788_600_000 });
  await runGoogleCalendarStagedLiveIngestion({
    stagePath: stage,
    account: "default",
    logger: silentLogger(),
    now: () => Date.parse("2026-09-05T11:00:00Z"),
    pageSize: 100,
    client: {
      async listCalendars() {
        return { items: [{ id: "primary", summary: "Primary", accessRole: "owner", primary: true }] };
      },
      async listOccurrences() {
        return { items: [event("post-preflight-drift")] };
      },
    },
  });

  await prepareGoogleCalendarProductionPromotion({
    sourcePath: source,
    stagePath: stage,
    backupPath: backup,
    candidatePath: candidate,
    nowUnix: 1_788_604_100,
  });
  const manifestPath = `${candidate}.calendar-promotion.json`;
  const before = verifyReplay(source);

  const store = openStore(source);
  try {
    const startedAt = "2026-09-05T11:45:00.000Z";
    store.startRun({
      id: "calendar-post-preflight-audit-drift",
      triggerName: "calendar_post_preflight_audit_drift",
      sourceType: "google_calendar",
      sourceAccount: "default",
      scope: "audit_only_scope",
      operationMode: "read_only",
      startedAt,
    });
    store.finishRun({
      id: "calendar-post-preflight-audit-drift",
      status: "failed",
      finishedAt: startedAt,
      errorCode: "synthetic_failed_attempt",
      stats: { auditOnly: true },
    });
  } finally {
    store.close();
  }

  const after = verifyReplay(source);
  assert.equal(after.actualDigest, before.actualDigest);

  assert.throws(
    () => executeGoogleCalendarProductionPromotion({ promotionManifestPath: manifestPath }),
    { code: "source_durable_base_changed" },
  );
  assert.equal(fs.existsSync(source), true);
  assert.equal(fs.existsSync(candidate), true);
});

test("verified Calendar stage can become production while preserving non-Calendar durable state", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-calendar-promotion-flow-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source.sqlite");
  const stage = path.join(dir, "stage.sqlite");
  const backup = path.join(dir, "backup.sqlite");
  const candidate = path.join(dir, "candidate.sqlite");

  await seedManual(source);
  const nonCalendarBefore = durableNonCalendarDigest(source);
  const sourceReplayBefore = verifyReplay(source);
  await prepareGoogleCalendarStage({ sourcePath: source, stagePath: stage, nowUnix: 1_788_600_000 });
  await runGoogleCalendarStagedLiveIngestion({
    stagePath: stage,
    account: "default",
    logger: silentLogger(),
    now: () => Date.parse("2026-09-05T11:00:00Z"),
    pageSize: 100,
    client: {
      async listCalendars() {
        return { items: [{ id: "primary", summary: "Primary", accessRole: "owner", primary: true }] };
      },
      async listOccurrences() {
        return { items: [event("one")] };
      },
    },
  });
  const stageReplay = verifyReplay(stage);

  const prepared = await prepareGoogleCalendarProductionPromotion({
    sourcePath: source,
    stagePath: stage,
    backupPath: backup,
    candidatePath: candidate,
    nowUnix: 1_788_604_000,
  });
  assert.equal(prepared.status, "promotion_candidate_verified");
  assert.equal(prepared.nonCalendarStateUnchanged, true);
  assert.equal(prepared.productionWorldStateMutated, false);

  const manifest = `${candidate}.calendar-promotion.json`;
  const applied = executeGoogleCalendarProductionPromotion({ promotionManifestPath: manifest });
  assert.equal(applied.status, "verified_production_calendar_state");
  assert.equal(applied.productionWorldStateMutated, true);
  assert.equal(applied.stageReplayDigestMatch, true);
  assert.equal(applied.nonCalendarStateUnchanged, true);
  assert.equal(applied.registryCount, 1);
  assert.equal(applied.occurrenceCount, 1);
  assert.equal(applied.activeLocks, 0);
  assert.equal(fs.existsSync(backup), true);
  assert.equal(fs.existsSync(stage), true);
  assert.equal(fs.existsSync(candidate), false);
  assert.equal(fs.existsSync(`${source}-wal`), false);
  assert.equal(fs.existsSync(`${source}-shm`), false);

  const sourceReplayAfter = verifyReplay(source);
  assert.equal(sourceReplayAfter.actualDigest, stageReplay.actualDigest);
  assert.notEqual(sourceReplayAfter.actualDigest, sourceReplayBefore.actualDigest);
  assert.equal(durableNonCalendarDigest(source), nonCalendarBefore);

  const verified = verifyGoogleCalendarProductionPromotion({ promotionManifestPath: manifest });
  assert.equal(verified.status, "verified_production_calendar_state");
  assert.deepEqual(verified.failureCodes, []);
});
