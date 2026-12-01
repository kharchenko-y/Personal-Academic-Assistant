import assert from "node:assert/strict";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertGmailReadonlyPromotionOfflineBoundary } from "../src/academic/gmail-readonly-production-promotion-boundary.js";
import {
  executeGmailReadonlyProductionPromotion,
  prepareGmailReadonlyProductionPromotion,
  verifyGmailReadonlyProductionPromotion,
} from "../src/academic/gmail-readonly-production-promotion.js";
import { prepareGmailReadonlyStage } from "../src/academic/gmail-readonly-stage.js";
import { durableNonGmailDigest } from "../src/academic/gmail-readonly-stage-digest.js";
import { runGmailReadonlyStagedLive } from "../src/academic/gmail-readonly-staged-live.js";
import { runIngestion } from "../src/ingest.js";
import { verifyReplay } from "../src/replay.js";
import { openStore } from "../src/store.js";

const fixture = JSON.parse(await readFile(new URL("./fixtures/gmail-readonly-hostile.json", import.meta.url), "utf8"));
const logger = Object.freeze({ info() {}, warn() {}, error() {} });

function controlledClient(mode = "one") {
  return {
    async listMessages() {
      return mode === "zero" ? { messages: [] } : { messages: [{ id: fixture.id, threadId: fixture.threadId }] };
    },
    async getMessage({ id }) {
      assert.equal(id, fixture.id);
      return structuredClone(fixture);
    },
  };
}

function nonGmailAdapter(key) {
  return Object.freeze({
    sourceType: "fixture",
    sourceAccount: "synthetic",
    readOnly: true,
    async read() {
      return {
        complete: true,
        cursor: { key },
        items: [{
          entityType: "fixture_fact",
          entityKey: key,
          payload: { value: key },
          evidence: { source: "synthetic" },
        }],
      };
    },
  });
}

async function seedSource(filePath) {
  const store = openStore(filePath);
  try {
    await runIngestion({
      store,
      adapter: nonGmailAdapter("source-seed"),
      config: { operationMode: "read_only", allowNetwork: false },
      logger,
      scope: "fixture_scope",
      triggerName: "gmail_promotion_seed",
      now: () => new Date("2026-09-05T10:00:00Z"),
      createId: () => "gmail-promotion-seed-run",
    });
  } finally {
    store.close();
  }
}

async function createVerifiedStage(t, mode = "one") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-gmail-promotion-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source.sqlite");
  const stage = path.join(dir, "stage.sqlite");
  const backup = path.join(dir, "backup.sqlite");
  const candidate = path.join(dir, "candidate.sqlite");
  await seedSource(source);
  await prepareGmailReadonlyStage({ sourcePath: source, stagePath: stage, nowUnix: 1_788_600_000 });
  const live = await runGmailReadonlyStagedLive({
    stagePath: stage,
    manifestPath: `${stage}.gmail-stage.json`,
    sourceAccount: "default",
    client: controlledClient(mode),
    logger,
    lookbackDays: 7,
  });
  assert.equal(live.status, "verified_stage_evidence");
  return { dir, source, stage, backup, candidate, stageManifest: `${stage}.gmail-stage.json` };
}

test("Gmail production promotion offline boundary fails closed", () => {
  assert.throws(() => assertGmailReadonlyPromotionOfflineBoundary({
    JARVIS_OPERATION_MODE: "read_only",
    JARVIS_ALLOW_NETWORK: "false",
  }), (error) => error.code === "unsafe_operation_mode");
  assert.throws(() => assertGmailReadonlyPromotionOfflineBoundary({
    JARVIS_OPERATION_MODE: "halt",
    JARVIS_ALLOW_NETWORK: "true",
  }), (error) => error.code === "network_not_disabled");
  assert.throws(() => assertGmailReadonlyPromotionOfflineBoundary({
    JARVIS_OPERATION_MODE: "halt",
    JARVIS_ALLOW_NETWORK: "false",
    GMAIL_READONLY_REFRESH_TOKEN: "SYNTHETIC_SECRET",
  }), (error) => error.code === "provider_credentials_present");
  assert.throws(() => assertGmailReadonlyPromotionOfflineBoundary({
    JARVIS_OPERATION_MODE: "halt",
    JARVIS_ALLOW_NETWORK: "false",
    JARVIS_EXTERNAL_WRITE_AUTHORIZED: "true",
  }), (error) => error.code === "external_write_authorized");
});

test("verified Gmail stage can become production while preserving all non-Gmail durable state", async (t) => {
  const { source, stage, backup, candidate, stageManifest } = await createVerifiedStage(t, "one");
  const sourceReplayBefore = verifyReplay(source);
  const stageReplay = verifyReplay(stage);
  const nonGmailBefore = durableNonGmailDigest(source);

  const prepared = await prepareGmailReadonlyProductionPromotion({
    sourcePath: source,
    stagePath: stage,
    stageManifestPath: stageManifest,
    backupPath: backup,
    candidatePath: candidate,
    account: "default",
    nowUnix: 1_788_604_000,
  });
  assert.equal(prepared.status, "promotion_candidate_verified");
  assert.equal(prepared.receiptCount, 1);
  assert.equal(prepared.nonGmailStateUnchanged, true);
  assert.equal(prepared.productionWorldStateMutated, false);
  assert.equal(prepared.promotionApplyAuthorized, false);
  assert.equal(prepared.absenceClaimAllowed, false);
  assert.equal(prepared.teamsAbsenceClaimAllowed, false);

  const manifest = `${candidate}.gmail-promotion.json`;
  const applied = executeGmailReadonlyProductionPromotion({ promotionManifestPath: manifest });
  assert.equal(applied.status, "verified_production_gmail_state");
  assert.equal(applied.productionWorldStateMutated, true);
  assert.equal(applied.gmailWriteAuthorized, false);
  assert.equal(applied.nonGmailStateUnchanged, true);
  assert.equal(applied.gmailEvidenceDigestMatch, true);
  assert.equal(applied.absenceClaimAllowed, false);
  assert.equal(applied.teamsAbsenceClaimAllowed, false);
  assert.equal(fs.existsSync(backup), true);
  assert.equal(fs.existsSync(stage), true);
  assert.equal(fs.existsSync(candidate), false);

  const sourceReplayAfter = verifyReplay(source);
  assert.equal(sourceReplayAfter.actualDigest, stageReplay.actualDigest);
  assert.notEqual(sourceReplayAfter.actualDigest, sourceReplayBefore.actualDigest);
  assert.equal(durableNonGmailDigest(source), nonGmailBefore);

  const verified = verifyGmailReadonlyProductionPromotion({ promotionManifestPath: manifest });
  assert.equal(verified.status, "verified_production_gmail_state");
  assert.deepEqual(verified.failureCodes, []);
  assert.equal(verified.receiptCount, 1);
});

test("zero-message Gmail stage may be promoted but never gains Gmail or Teams absence authority", async (t) => {
  const { source, stage, backup, candidate, stageManifest } = await createVerifiedStage(t, "zero");
  const prepared = await prepareGmailReadonlyProductionPromotion({
    sourcePath: source,
    stagePath: stage,
    stageManifestPath: stageManifest,
    backupPath: backup,
    candidatePath: candidate,
    account: "default",
    nowUnix: 1_788_604_100,
  });
  assert.equal(prepared.zeroMatchingMessages, true);
  assert.equal(prepared.absenceClaimAllowed, false);
  assert.equal(prepared.teamsAbsenceClaimAllowed, false);
  const manifest = `${candidate}.gmail-promotion.json`;
  const applied = executeGmailReadonlyProductionPromotion({ promotionManifestPath: manifest });
  assert.equal(applied.status, "verified_production_gmail_state");
  assert.equal(applied.zeroMatchingMessages, true);
  assert.equal(applied.absenceClaimAllowed, false);
  assert.equal(applied.teamsAbsenceClaimAllowed, false);
});

test("promotion preflight rejects any non-Gmail durable drift inside stage", async (t) => {
  const { source, stage, backup, candidate, stageManifest } = await createVerifiedStage(t, "one");
  const store = openStore(stage);
  try {
    await runIngestion({
      store,
      adapter: nonGmailAdapter("stage-only-drift"),
      config: { operationMode: "read_only", allowNetwork: false },
      logger,
      scope: "stage_only_drift",
      triggerName: "stage_only_drift",
    });
  } finally {
    store.close();
  }
  await assert.rejects(prepareGmailReadonlyProductionPromotion({
    sourcePath: source,
    stagePath: stage,
    stageManifestPath: stageManifest,
    backupPath: backup,
    candidatePath: candidate,
    account: "default",
    nowUnix: 1_788_604_200,
  }), (error) => ["stage_not_verified", "non_gmail_state_changed"].includes(error.code));
  assert.equal(fs.existsSync(backup), false);
  assert.equal(fs.existsSync(candidate), false);
});

test("Gmail promotion rejects same-source audit-only drift that leaves replay-current state unchanged", async (t) => {
  const { source, stage, backup, candidate, stageManifest } = await createVerifiedStage(t, "one");
  const before = verifyReplay(source);

  const store = openStore(source);
  try {
    const startedAt = "2026-09-05T11:30:00.000Z";
    store.startRun({
      id: "gmail-audit-only-drift-run",
      triggerName: "gmail_audit_only_drift",
      sourceType: "gmail",
      sourceAccount: "default",
      scope: "audit_only_scope",
      operationMode: "read_only",
      startedAt,
    });
    store.finishRun({
      id: "gmail-audit-only-drift-run",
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
    prepareGmailReadonlyProductionPromotion({
      sourcePath: source,
      stagePath: stage,
      stageManifestPath: stageManifest,
      backupPath: backup,
      candidatePath: candidate,
      account: "default",
      nowUnix: 1_788_604_250,
    }),
    { code: "source_durable_base_changed" },
  );
  assert.equal(fs.existsSync(backup), false);
  assert.equal(fs.existsSync(candidate), false);
});

test("Gmail apply rejects audit-only durable drift after promotion preflight", async (t) => {
  const { source, stage, backup, candidate, stageManifest } = await createVerifiedStage(t, "one");
  await prepareGmailReadonlyProductionPromotion({
    sourcePath: source,
    stagePath: stage,
    stageManifestPath: stageManifest,
    backupPath: backup,
    candidatePath: candidate,
    account: "default",
    nowUnix: 1_788_604_275,
  });
  const manifestPath = `${candidate}.gmail-promotion.json`;
  const before = verifyReplay(source);

  const store = openStore(source);
  try {
    const startedAt = "2026-09-05T11:45:00.000Z";
    store.startRun({
      id: "gmail-post-preflight-audit-drift",
      triggerName: "gmail_post_preflight_audit_drift",
      sourceType: "gmail",
      sourceAccount: "default",
      scope: "audit_only_scope",
      operationMode: "read_only",
      startedAt,
    });
    store.finishRun({
      id: "gmail-post-preflight-audit-drift",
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
    () => executeGmailReadonlyProductionPromotion({ promotionManifestPath: manifestPath }),
    { code: "source_durable_base_changed" },
  );
  assert.equal(fs.existsSync(source), true);
  assert.equal(fs.existsSync(candidate), true);
});

test("failed Gmail post-swap verification restores the exact original production replay", async (t) => {
  const { source, stage, backup, candidate, stageManifest } = await createVerifiedStage(t, "one");
  const originalReplay = verifyReplay(source);
  await prepareGmailReadonlyProductionPromotion({
    sourcePath: source,
    stagePath: stage,
    stageManifestPath: stageManifest,
    backupPath: backup,
    candidatePath: candidate,
    account: "default",
    nowUnix: 1_788_604_300,
  });
  const manifestPath = `${candidate}.gmail-promotion.json`;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.receiptCount += 1;
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  assert.throws(
    () => executeGmailReadonlyProductionPromotion({ promotionManifestPath: manifestPath }),
    (error) => error.code === "production_verification_failed",
  );
  const restored = verifyReplay(source);
  assert.equal(restored.matched, true);
  assert.equal(restored.actualDigest, originalReplay.actualDigest);
});
