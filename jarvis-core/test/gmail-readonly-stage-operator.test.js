import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  discoverGmailStageAccount,
  prepareGmailReadonlyStage,
  verifyGmailReadonlyStageAfterExecution,
} from "../src/academic/gmail-readonly-stage.js";
import {
  assertGmailReadonlyStageOperatorBoundary,
  sanitizedGmailStageChildEnv,
} from "../src/academic/gmail-readonly-stage-operator-boundary.js";
import { executePreparedGmailReadonlyStageGate } from "../src/academic/gmail-readonly-stage-operator.js";
import { runGmailReadonlyStagedLive } from "../src/academic/gmail-readonly-staged-live.js";
import { runIngestion } from "../src/ingest.js";
import { openStore } from "../src/store.js";

const fixture = JSON.parse(await readFile(new URL("./fixtures/gmail-readonly-hostile.json", import.meta.url), "utf8"));
const ACCOUNT = "gmail.0123456789abcdef01234567";
const HISTORICAL_ACCOUNT = "gmail.aaaaaaaaaaaaaaaaaaaaaaaa";
const NOW_MS = 1_788_531_600_000;
const logger = Object.freeze({ info() {}, warn() {}, error() {} });

const safeParentEnv = Object.freeze({
  JARVIS_OPERATION_MODE: "halt",
  JARVIS_ALLOW_NETWORK: "false",
});

async function withPreparedStage(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jarvis-gmail-stage-operator-"));
  const sourcePath = path.join(dir, "source.sqlite");
  const stagePath = path.join(dir, "stage.sqlite");
  const envFile = path.join(dir, "gmail-readonly.env");
  const store = openStore(sourcePath);
  store.close();
  await writeFile(envFile, "SYNTHETIC_PLACEHOLDER=true\n", "utf8");
  await prepareGmailReadonlyStage({ sourcePath, stagePath, nowUnix: Math.floor(NOW_MS / 1000) });

  try {
    await fn({ sourcePath, stagePath, envFile });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function withPreparedCredentialRotationStage(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jarvis-gmail-stage-operator-rotation-"));
  const sourcePath = path.join(dir, "source.sqlite");
  const stagePath = path.join(dir, "stage.sqlite");
  const envFile = path.join(dir, "gmail-readonly.env");
  const store = openStore(sourcePath);
  try {
    await runIngestion({
      store,
      adapter: Object.freeze({
        sourceType: "gmail",
        sourceAccount: HISTORICAL_ACCOUNT,
        readOnly: true,
        async read() {
          return {
            complete: true,
            cursor: { historicalCredentialInstance: true },
            items: [],
          };
        },
      }),
      config: { operationMode: "read_only" },
      logger,
      scope: "academic_mail_receipts",
    });
  } finally {
    store.close();
  }
  await writeFile(envFile, "SYNTHETIC_PLACEHOLDER=true\n", "utf8");
  await prepareGmailReadonlyStage({ sourcePath, stagePath, nowUnix: Math.floor(NOW_MS / 1000) });

  try {
    await fn({ sourcePath, stagePath, envFile });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function liveExecutor({ zero = false } = {}) {
  return async ({ stagePath, manifestPath, lookbackDays }) => {
    const client = {
      async listMessages() {
        return zero ? { messages: [] } : { messages: [{ id: fixture.id, threadId: fixture.threadId }] };
      },
      async getMessage() {
        return structuredClone(fixture);
      },
    };
    const result = await runGmailReadonlyStagedLive({
      stagePath,
      manifestPath,
      sourceAccount: ACCOUNT,
      client,
      logger,
      lookbackDays,
    });
    // The real staged-live CLI wraps the internal runner result with this
    // operator-facing evidence bit. Keep the synthetic executor CLI-shaped
    // so the strict production validator is exercised without weakening it.
    return Object.freeze({ ...result, secretValuesPrinted: false });
  };
}

function verifierExecutor() {
  return async ({ stagePath, manifestPath, account }) => {
    assert.equal(account, ACCOUNT);
    return {
      ...verifyGmailReadonlyStageAfterExecution({ stagePath, manifestPath, account }),
      sourceAccount: account,
    };
  };
}

test("operator boundary requires offline credential-free parent and absent write flags", () => {
  assert.doesNotThrow(() => assertGmailReadonlyStageOperatorBoundary(safeParentEnv));
  assert.throws(
    () => assertGmailReadonlyStageOperatorBoundary({ ...safeParentEnv, JARVIS_ALLOW_NETWORK: "true" }),
    (error) => error.code === "network_not_disabled",
  );
  assert.throws(
    () => assertGmailReadonlyStageOperatorBoundary({ ...safeParentEnv, GMAIL_READONLY_REFRESH_TOKEN: "secret" }),
    (error) => error.code === "provider_credentials_present",
  );
  assert.throws(
    () => assertGmailReadonlyStageOperatorBoundary({ ...safeParentEnv, JARVIS_ALLOW_WRITES: "false" }),
    (error) => error.code === "external_write_flag_present",
  );
});

test("child environment is allowlisted and live authority exists only in the live child", () => {
  const parent = {
    ...safeParentEnv,
    GMAIL_READONLY_ACCESS_TOKEN: "gmail-secret",
    GOOGLE_CALENDAR_REFRESH_TOKEN: "calendar-secret",
    VU_MOODLE_TOKEN: "moodle-secret",
    GITHUB_TOKEN: "github-secret",
    JARVIS_ALLOW_WRITES: "false",
    PATH: process.env.PATH,
    TEMP: process.env.TEMP,
    HTTPS_PROXY: "http://proxy.invalid:8080",
  };
  const live = sanitizedGmailStageChildEnv(parent, { live: true });
  const offline = sanitizedGmailStageChildEnv(parent, { live: false });

  assert.equal(live.JARVIS_OPERATION_MODE, "read_only");
  assert.equal(live.JARVIS_ALLOW_NETWORK, "true");
  assert.equal(offline.JARVIS_OPERATION_MODE, "halt");
  assert.equal(offline.JARVIS_ALLOW_NETWORK, "false");
  assert.equal(live.HTTPS_PROXY, "http://proxy.invalid:8080");
  assert.equal(offline.HTTPS_PROXY, "http://proxy.invalid:8080");

  for (const forbidden of [
    "GMAIL_READONLY_ACCESS_TOKEN",
    "GOOGLE_CALENDAR_REFRESH_TOKEN",
    "VU_MOODLE_TOKEN",
    "GITHUB_TOKEN",
    "JARVIS_ALLOW_WRITES",
  ]) {
    assert.equal(forbidden in live, false, `${forbidden} leaked to live child`);
    assert.equal(forbidden in offline, false, `${forbidden} leaked to verifier child`);
  }
});

test("prepared stage gate runs one staged-live flow then independent verifier without changing source", async () => {
  await withPreparedStage(async ({ sourcePath, stagePath, envFile }) => {
    const sourceBefore = createHash("sha256").update(await readFile(sourcePath)).digest("hex");
    const result = await executePreparedGmailReadonlyStageGate({
      stagePath,
      envFile,
      lookbackDays: 7,
      executeLive: liveExecutor(),
      executeVerifier: verifierExecutor(),
    });
    const sourceAfter = createHash("sha256").update(await readFile(sourcePath)).digest("hex");

    assert.equal(result.status, "verified_stage_evidence");
    assert.equal(result.sourceAccount, ACCOUNT);
    assert.equal(result.sourceWorldStateUnchanged, true);
    assert.equal(result.nonGmailStateUnchanged, true);
    assert.equal(result.stageReplayMatched, true);
    assert.equal(result.databaseIntegrity, "ok");
    assert.equal(result.schemaVersion, 3);
    assert.equal(result.activeLocks, 0);
    assert.equal(result.receiptCount, 1);
    assert.equal(result.healthCount, 1);
    assert.equal(result.zeroMatchingMessages, false);
    assert.equal(result.scopeComplete, true);
    assert.equal(result.checkpointValid, true);
    assert.equal(result.replayEligible, true);
    assert.equal(result.verificationLineageValid, true);
    assert.equal(result.parentEnvironmentMutationAttempted, false);
    assert.equal(result.productionWorldStateWriteAuthorized, false);
    assert.equal(result.stagePromotionAuthorized, false);
    assert.equal(result.absenceClaimAllowed, false);
    assert.equal(result.teamsAbsenceClaimAllowed, false);
    assert.equal(sourceBefore, sourceAfter);

    const serialized = JSON.stringify(result);
    for (const forbidden of [fixture.id, fixture.threadId, "teacher@vu-lt.example.test", "evil.example", "SECRET_TOKEN", stagePath, envFile]) {
      assert.equal(serialized.includes(forbidden), false, `operator evidence leaked ${forbidden}`);
    }
  });
});

test("credential rotation keeps historical Gmail account inert while verifier binds to the live account", async () => {
  await withPreparedCredentialRotationStage(async ({ stagePath, envFile }) => {
    const result = await executePreparedGmailReadonlyStageGate({
      stagePath,
      envFile,
      lookbackDays: 7,
      executeLive: liveExecutor(),
      executeVerifier: verifierExecutor(),
    });

    assert.equal(result.status, "verified_stage_evidence");
    assert.equal(result.sourceAccount, ACCOUNT);
    assert.throws(
      () => discoverGmailStageAccount({ stagePath }),
      (error) => error?.code === "gmail_stage_account_ambiguous",
    );

    const store = openStore(stagePath);
    try {
      assert.notEqual(
        store.getProjectionScope({
          sourceType: "gmail",
          sourceAccount: HISTORICAL_ACCOUNT,
          scope: "academic_mail_receipts",
        }).status,
        "uninitialized",
      );
      assert.equal(
        store.getProjectionScope({
          sourceType: "gmail",
          sourceAccount: ACCOUNT,
          scope: "academic_mail_receipts",
        }).status,
        "verified",
      );
    } finally {
      store.close();
    }
  });
});

test("zero-message staged flow remains verified bounded evidence without absence authority", async () => {
  await withPreparedStage(async ({ stagePath, envFile }) => {
    const result = await executePreparedGmailReadonlyStageGate({
      stagePath,
      envFile,
      executeLive: liveExecutor({ zero: true }),
      executeVerifier: verifierExecutor(),
    });
    assert.equal(result.status, "verified_stage_evidence");
    assert.equal(result.receiptCount, 0);
    assert.equal(result.healthCount, 1);
    assert.equal(result.zeroMatchingMessages, true);
    assert.equal(result.scopeComplete, true);
    assert.equal(result.absenceClaimAllowed, false);
    assert.equal(result.teamsAbsenceClaimAllowed, false);
  });
});

test("operator gate rejects live/offline evidence disagreement", async () => {
  await withPreparedStage(async ({ stagePath, envFile }) => {
    await assert.rejects(
      () => executePreparedGmailReadonlyStageGate({
        stagePath,
        envFile,
        executeLive: liveExecutor(),
        executeVerifier: async (args) => ({
          ...(await verifierExecutor()(args)),
          receiptCount: 999,
        }),
      }),
      (error) => error.code === "gmail_stage_cross_evidence_mismatch",
    );
  });
});

test("operator CLI rejects unsafe authority before SQLite-backed imports", () => {
  const cli = fileURLToPath(new URL("../src/cli/execute-gmail-readonly-stage-gate.js", import.meta.url));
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
        GMAIL_READONLY_REFRESH_TOKEN: "SYNTHETIC_SECRET_VALUE",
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
    const child = spawnSync(process.execPath, [cli, "--stage", path.resolve("never-open.sqlite")], {
      encoding: "utf8",
      env: {
        ...item.env,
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
    assert.equal(output.parentEnvironmentMutationAttempted, false);
    assert.equal(output.providerContentReturnedToOperator, false);
    assert.equal(output.secretValuesPrinted, false);
    assert.equal(child.stderr.includes("ExperimentalWarning"), false);
    assert.equal(child.stderr.includes("node:sqlite"), false);
    assert.equal(child.stderr.includes("SYNTHETIC_SECRET_VALUE"), false);
    assert.equal(child.stderr.includes("never-open.sqlite"), false);
  }
});


function parseLastJsonObject(text) {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .reverse();

  for (const line of lines) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return value;
      }
    } catch {
      // Ignore non-JSON runtime noise such as Node ExperimentalWarning.
    }
  }

  return null;
}

test("operator CLI requires the exact explicit rebootstrap switch", () => {
  const cli = fileURLToPath(new URL("../src/cli/execute-gmail-readonly-stage-gate.js", import.meta.url));
  const env = {
    JARVIS_OPERATION_MODE: "halt",
    JARVIS_ALLOW_NETWORK: "false",
    SYSTEMROOT: process.env.SYSTEMROOT,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
  };
  const stage = path.resolve("never-open-rebootstrap.sqlite");

  const implicit = spawnSync(
    process.execPath,
    [cli, "--stage", stage, "--rebootstrap-query-contract=true"],
    { encoding: "utf8", env, windowsHide: true },
  );
  assert.equal(implicit.status, 1);
  assert.equal(implicit.stdout, "");
  assert.equal(parseLastJsonObject(implicit.stderr)?.errorCode, "invalid_stage_argument");

  const normal = spawnSync(
    process.execPath,
    [cli, "--stage", stage],
    { encoding: "utf8", env, windowsHide: true },
  );
  assert.equal(normal.status, 1);
  assert.equal(normal.stdout, "");
  assert.equal(parseLastJsonObject(normal.stderr)?.errorCode, "stage_not_found");

  const explicit = spawnSync(
    process.execPath,
    [cli, "--stage", stage, "--rebootstrap-query-contract"],
    { encoding: "utf8", env, windowsHide: true },
  );
  assert.equal(explicit.status, 1);
  assert.equal(explicit.stdout, "");
  assert.equal(parseLastJsonObject(explicit.stderr)?.errorCode, "stage_not_found");
});
