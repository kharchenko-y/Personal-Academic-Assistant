import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  executeGoogleCalendarProductionPromotion,
  prepareGoogleCalendarProductionPromotion,
} from "../src/academic/google-calendar-production-promotion.js";
import { prepareGoogleCalendarStage } from "../src/academic/google-calendar-stage.js";
import { runGoogleCalendarStagedLiveIngestion } from "../src/academic/google-calendar-staged-live.js";
import { verifyReplay } from "../src/replay.js";
import { openStore } from "../src/store.js";

function silentLogger() {
  return Object.freeze({ info() {}, warn() {}, error() {} });
}

test("failed post-swap verification restores original production replay state", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-calendar-promotion-rollback-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source.sqlite");
  const stage = path.join(dir, "stage.sqlite");
  const backup = path.join(dir, "backup.sqlite");
  const candidate = path.join(dir, "candidate.sqlite");

  const sourceStore = openStore(source);
  sourceStore.close();
  const originalReplay = verifyReplay(source);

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

  await prepareGoogleCalendarProductionPromotion({
    sourcePath: source,
    stagePath: stage,
    backupPath: backup,
    candidatePath: candidate,
    nowUnix: 1_788_604_000,
  });

  const manifestPath = `${candidate}.calendar-promotion.json`;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.registryCount = 999;
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  assert.throws(
    () => executeGoogleCalendarProductionPromotion({ promotionManifestPath: manifestPath }),
    (error) => error.code === "production_verification_failed",
  );

  const restoredReplay = verifyReplay(source);
  assert.equal(restoredReplay.matched, true);
  assert.equal(restoredReplay.actualDigest, originalReplay.actualDigest);

  const restoredStore = openStore(source);
  try {
    assert.equal(restoredStore.getProjectionScope({
      sourceType: "google_calendar",
      sourceAccount: "default",
      scope: "calendar_registry",
    }).status, "uninitialized");
  } finally {
    restoredStore.close();
  }
});
