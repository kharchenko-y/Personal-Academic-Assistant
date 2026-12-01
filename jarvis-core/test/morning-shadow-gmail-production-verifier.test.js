import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createGmailReadonlyReceiptsAdapter } from "../src/adapters/gmail-readonly-receipts.js";
import { assertMorningShadowGmailProductionOfflineBoundary } from "../src/academic/morning-shadow-gmail-production-boundary.js";
import { verifyMorningShadowGmailProductionIntegration } from "../src/academic/morning-shadow-gmail-production-verifier.js";
import { runIngestion } from "../src/ingest.js";
import { openReadOnlySnapshotGuard } from "../src/read-only-snapshot-guard.js";
import { openStore } from "../src/store.js";

const fixture = JSON.parse(await readFile(new URL("./fixtures/gmail-readonly-hostile.json", import.meta.url), "utf8"));
const ACCOUNT = "gmail.0123456789abcdef01234567";
const MOODLE_ACCOUNT = "emokymai.vu.lt";
const SCOPE = "academic_mail_receipts";
const NOW_MS = 1_788_531_600_000;
const logger = Object.freeze({ info() {}, warn() {}, error() {} });
const config = Object.freeze({ operationMode: "read_only" });

async function withSyntheticGmailState(fn, { zeroAfterReceipt = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jarvis-gmail-morning-production-"));
  const dbPath = path.join(dir, "synthetic.sqlite");
  const store = openStore(dbPath);
  const state = { zero: false };
  let nowMs = NOW_MS;
  const client = {
    async listMessages({ q }) {
      if (state.zero || !q.includes("from:vu.lt")) return { messages: [] };
      return { messages: [{ id: fixture.id, threadId: fixture.threadId }] };
    },
    async getMessage() {
      return structuredClone(fixture);
    },
  };

  try {
    const adapter = createGmailReadonlyReceiptsAdapter({
      client,
      account: ACCOUNT,
      store,
      now: () => nowMs,
      maxPagesPerFamily: 1,
    });
    await runIngestion({ store, adapter, config, logger, scope: SCOPE, now: () => new Date(nowMs) });
    if (zeroAfterReceipt) {
      state.zero = true;
      nowMs += 600_000;
      await runIngestion({ store, adapter, config, logger, scope: SCOPE, now: () => new Date(nowMs) });
    }
  } finally {
    store.close();
  }

  try {
    await fn({ dbPath, nowUnix: Math.floor(nowMs / 1000) + 60 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const safeEnv = {
  JARVIS_OPERATION_MODE: "halt",
  JARVIS_ALLOW_NETWORK: "false",
};

test("offline boundary rejects networking, Gmail credentials and write flags", () => {
  assert.throws(
    () => assertMorningShadowGmailProductionOfflineBoundary({ ...safeEnv, JARVIS_ALLOW_NETWORK: "true" }),
    (error) => error.code === "network_not_disabled",
  );
  assert.throws(
    () => assertMorningShadowGmailProductionOfflineBoundary({ ...safeEnv, GMAIL_READONLY_ACCESS_TOKEN: "synthetic-secret" }),
    (error) => error.code === "provider_credentials_present",
  );
  assert.throws(
    () => assertMorningShadowGmailProductionOfflineBoundary({ ...safeEnv, JARVIS_ALLOW_WRITES: "false" }),
    (error) => error.code === "external_write_flag_present",
  );
});

test("snapshot guard detects a concurrent durable SQLite commit", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jarvis-gmail-snapshot-guard-"));
  const dbPath = path.join(dir, "synthetic.sqlite");
  const store = openStore(dbPath);
  store.close();

  const guard = openReadOnlySnapshotGuard(dbPath);
  const writer = new DatabaseSync(dbPath, { timeout: 5_000 });
  try {
    writer.prepare("UPDATE replay_control SET suppress_scope_commit = 1 WHERE id = 1").run();
  } finally {
    writer.close();
  }

  try {
    assert.throws(
      () => guard.verifyAndClose(),
      (error) => error.code === "world_state_changed_during_verification",
    );
  } finally {
    guard.abortAndClose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("verified Gmail production state enters Morning Shadow only as health and does not change semantic output", async () => {
  await withSyntheticGmailState(async ({ dbPath, nowUnix }) => {
    const before = createHash("sha256").update(await readFile(dbPath)).digest("hex");
    const result = verifyMorningShadowGmailProductionIntegration({
      dbPath,
      moodleAccount: MOODLE_ACCOUNT,
      gmailAccount: ACCOUNT,
      nowUnix,
    });
    const after = createHash("sha256").update(await readFile(dbPath)).digest("hex");

    assert.equal(result.status, "verified_gmail_morning_shadow_health_integration");
    assert.equal(result.gmailWorldStateVerifierStatus, "verified_promotable");
    assert.equal(result.worldStateReplayEligible, true);
    assert.equal(result.verificationLineageValid, true);
    assert.equal(result.durableContractAligned, true);
    assert.equal(result.databaseReadOnly, true);
    assert.equal(result.snapshotConsistencyVerified, true);
    assert.equal(result.concurrentCommitDetected, false);
    assert.equal(before, after);
    assert.equal(result.receiptCount, 1);
    assert.equal(result.healthState, "healthy");
    assert.equal(result.scopeComplete, true);
    assert.equal(result.gmailFreshnessState, "fresh");
    assert.equal(result.gmailSourceHealthStatus, "fresh_verified");
    assert.equal(result.semanticSurfaceUnchanged, true);
    assert.equal(result.semanticContentAvailable, false);
    assert.equal(result.semanticRecognitionAuthorized, false);
    assert.equal(result.instructionAuthority, "none");
    assert.equal(result.absenceClaimAllowed, false);
    assert.equal(result.teamsAbsenceClaimAllowed, false);
    assert.ok(result.capabilityLimitationCodes.includes("gmail_semantic_content_not_materialized"));
    assert.ok(result.coverageLimitationCodes.includes("gmail_forwarding_coverage_unverified"));

    const serialized = JSON.stringify(result);
    for (const forbidden of [fixture.id, fixture.threadId, "teacher@vu-lt.example.test", "evil.example", "SECRET_TOKEN", dbPath]) {
      assert.equal(serialized.includes(forbidden), false, `verifier leaked ${forbidden}`);
    }
  });
});

test("healthy zero-message poll remains bounded health evidence and never grants absence", async () => {
  await withSyntheticGmailState(async ({ dbPath, nowUnix }) => {
    const result = verifyMorningShadowGmailProductionIntegration({
      dbPath,
      moodleAccount: MOODLE_ACCOUNT,
      gmailAccount: ACCOUNT,
      nowUnix,
    });
    assert.equal(result.status, "verified_gmail_morning_shadow_health_integration");
    assert.equal(result.receiptCount, 1);
    assert.equal(result.zeroMatchingMessages, true);
    assert.equal(result.snapshotConsistencyVerified, true);
    assert.equal(result.concurrentCommitDetected, false);
    assert.equal(result.semanticSurfaceUnchanged, true);
    assert.equal(result.absenceClaimAllowed, false);
    assert.equal(result.teamsAbsenceClaimAllowed, false);
  }, { zeroAfterReceipt: true });
});

test("non-promotable Gmail production state stops before Morning Shadow consumption", async () => {
  await withSyntheticGmailState(async ({ dbPath, nowUnix }) => {
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("DELETE FROM source_checkpoint WHERE source_type = 'gmail' AND source_account = ? AND scope = ?")
        .run(ACCOUNT, SCOPE);
    } finally {
      db.close();
    }
    assert.throws(
      () => verifyMorningShadowGmailProductionIntegration({
        dbPath,
        moodleAccount: MOODLE_ACCOUNT,
        gmailAccount: ACCOUNT,
        nowUnix,
      }),
      (error) => error.code === "gmail_world_state_not_promotable",
    );
  });
});

test("CLI emits bounded privacy-minimal verification evidence", async () => {
  await withSyntheticGmailState(async ({ dbPath }) => {
    const cli = fileURLToPath(new URL("../src/cli/verify-morning-shadow-gmail-production.js", import.meta.url));
    const result = spawnSync(process.execPath, [cli, "--gmail-account", ACCOUNT], {
      encoding: "utf8",
      env: {
        JARVIS_OPERATION_MODE: "halt",
        JARVIS_ALLOW_NETWORK: "false",
        JARVIS_DB_PATH: dbPath,
        SYSTEMROOT: process.env.SYSTEMROOT,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
      },
      windowsHide: true,
    });

    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.status, "verified_gmail_morning_shadow_health_integration");
    assert.equal(output.databaseReadOnly, true);
    assert.equal(output.snapshotConsistencyVerified, true);
    assert.equal(output.concurrentCommitDetected, false);
    assert.equal(output.semanticSurfaceUnchanged, true);
    assert.equal(output.providerReadPerformed, false);
    assert.equal(output.networkUsed, false);
    assert.equal(output.productionWorldStateMutated, false);
    for (const forbidden of [fixture.id, fixture.threadId, "teacher@vu-lt.example.test", "evil.example", "SECRET_TOKEN", dbPath]) {
      assert.equal(result.stdout.includes(forbidden), false, `CLI leaked ${forbidden}`);
    }
  });
});

test("CLI rejects unsafe authority before SQLite-backed verifier imports", () => {
  const cli = fileURLToPath(new URL("../src/cli/verify-morning-shadow-gmail-production.js", import.meta.url));
  const cases = [
    {
      env: { JARVIS_OPERATION_MODE: "read_only", JARVIS_ALLOW_NETWORK: "false" },
      code: "unsafe_operation_mode",
    },
    {
      env: { JARVIS_OPERATION_MODE: "halt", JARVIS_ALLOW_NETWORK: "true" },
      code: "network_not_disabled",
    },
    {
      env: {
        JARVIS_OPERATION_MODE: "halt",
        JARVIS_ALLOW_NETWORK: "false",
        GMAIL_READONLY_ACCESS_TOKEN: "SYNTHETIC_SECRET_VALUE",
      },
      code: "provider_credentials_present",
    },
    {
      env: {
        JARVIS_OPERATION_MODE: "halt",
        JARVIS_ALLOW_NETWORK: "false",
        JARVIS_ALLOW_WRITES: "false",
      },
      code: "external_write_flag_present",
    },
  ];

  for (const item of cases) {
    const child = spawnSync(process.execPath, [cli, "--gmail-account", ACCOUNT], {
      encoding: "utf8",
      env: {
        ...item.env,
        JARVIS_DB_PATH: path.resolve("never-open.sqlite"),
        SYSTEMROOT: process.env.SYSTEMROOT,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
      },
      windowsHide: true,
    });
    assert.equal(child.status, 1);
    assert.equal(child.stdout, "");
    const output = JSON.parse(child.stderr);
    assert.equal(output.errorCode, item.code);
    assert.equal(output.networkUsed, false);
    assert.equal(output.credentialsLoaded, false);
    assert.equal(child.stderr.includes("ExperimentalWarning"), false);
    assert.equal(child.stderr.includes("node:sqlite"), false);
    assert.equal(child.stderr.includes("SYNTHETIC_SECRET_VALUE"), false);
    assert.equal(child.stderr.includes("never-open.sqlite"), false);
  }
});
