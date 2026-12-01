import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runIngestion } from "../src/ingest.js";
import { openStore } from "../src/store.js";
import { verifyReplay } from "../src/replay.js";

const CLI = fileURLToPath(new URL("../src/cli/prepare-gmail-readonly-stage.js", import.meta.url));
const logger = Object.freeze({ info() {}, warn() {}, error() {} });

function createSyntheticWorldState(directory) {
  const sourcePath = path.join(directory, "source.sqlite");
  const store = openStore(sourcePath);
  const adapter = Object.freeze({
    sourceType: "fixture",
    sourceAccount: "synthetic",
    readOnly: true,
    async read() {
      return {
        complete: true,
        cursor: { synthetic: 1 },
        items: [{
          entityType: "fixture_fact",
          entityKey: "one",
          payload: { value: "SYNTHETIC_PRIVATE_PAYLOAD" },
          evidence: { source: "synthetic" },
        }],
      };
    },
  });
  return runIngestion({
    store,
    adapter,
    config: { operationMode: "read_only" },
    logger,
    scope: "fixture_scope",
  }).then(() => {
    store.close();
    return sourcePath;
  }, (error) => {
    store.close();
    throw error;
  });
}

function runCli(args, extraEnv = {}, { suppressNodeWarnings = false } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: {
      JARVIS_OPERATION_MODE: "halt",
      JARVIS_ALLOW_NETWORK: "false",
      SYSTEMROOT: process.env.SYSTEMROOT,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      ...(suppressNodeWarnings ? { NODE_NO_WARNINGS: "1" } : {}),
      ...extraEnv,
    },
    windowsHide: true,
  });
}

test("creates a disposable source-bound stage without printing local paths or payloads", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-gmail-stage-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sourcePath = await createSyntheticWorldState(directory);
  const targetPath = path.join(directory, "stage.sqlite");
  const manifestPath = `${targetPath}.gmail-stage.json`;

  const result = runCli(["--source", sourcePath, "--target", targetPath], {}, { suppressNodeWarnings: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const output = JSON.parse(result.stdout);
  assert.equal(output.status, "staged_snapshot_verified");
  assert.equal(output.operationMode, "halt");
  assert.equal(output.allowNetwork, false);
  assert.equal(output.snapshotCreated, true);
  assert.equal(output.manifestCreated, true);
  assert.equal(output.sourceReplayMatched, true);
  assert.equal(output.stageReplayMatched, true);
  assert.equal(output.replayDigestMatch, true);
  assert.equal(output.nonGmailStateUnchanged, true);
  assert.equal(output.structuralCounts.activeLocks, 0);
  assert.equal(fs.existsSync(targetPath), true);
  assert.equal(fs.existsSync(manifestPath), true);
  assert.equal(verifyReplay(sourcePath).matched, true);
  assert.equal(verifyReplay(targetPath).matched, true);

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.version, "gmail-readonly-stage-v1");
  assert.equal(path.resolve(manifest.sourcePath), path.resolve(sourcePath));
  assert.equal(path.resolve(manifest.stagePath), path.resolve(targetPath));
  assert.match(manifest.nonGmailDigest, /^[a-f0-9]{64}$/);

  for (const forbidden of [sourcePath, targetPath, manifestPath, "SYNTHETIC_PRIVATE_PAYLOAD"]) {
    assert.equal(result.stdout.includes(forbidden), false, `stage CLI leaked ${forbidden}`);
  }
});

test("fails closed before SQLite/provider imports when execution boundary is unsafe", () => {
  const fakeSource = path.resolve("synthetic-source.sqlite");
  const fakeTarget = path.resolve("synthetic-target.sqlite");
  const cases = [
    { env: { JARVIS_OPERATION_MODE: "read_only" }, code: "unsafe_operation_mode" },
    { env: { JARVIS_ALLOW_NETWORK: "true" }, code: "network_not_disabled" },
    { env: { GMAIL_READONLY_REFRESH_TOKEN: "SYNTHETIC_SECRET" }, code: "provider_credentials_present" },
    { env: { JARVIS_EXTERNAL_WRITE_AUTHORIZED: "true" }, code: "external_write_authorized" },
  ];

  for (const item of cases) {
    const result = runCli(["--source", fakeSource, "--target", fakeTarget], item.env);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    const output = JSON.parse(result.stderr);
    assert.equal(output.errorCode, item.code);
    assert.equal(output.networkUsed, false);
    assert.equal(output.credentialsLoaded, false);
    assert.equal(result.stderr.includes("SYNTHETIC_SECRET"), false);
    assert.equal(result.stderr.includes("ExperimentalWarning"), false);
  }
});

test("never overwrites an existing stage target", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-gmail-stage-existing-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sourcePath = await createSyntheticWorldState(directory);
  const targetPath = path.join(directory, "stage.sqlite");
  fs.writeFileSync(targetPath, "DO_NOT_REPLACE", "utf8");

  const result = runCli(["--source", sourcePath, "--target", targetPath], {}, { suppressNodeWarnings: true });
  assert.equal(result.status, 1);
  assert.equal(fs.readFileSync(targetPath, "utf8"), "DO_NOT_REPLACE");
  assert.equal(JSON.parse(result.stderr).status, "stage_preflight_failed");
  assert.equal(fs.existsSync(`${targetPath}.gmail-stage.json`), false);
});

test("active ingestion locks block staging and no target or manifest is created", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-gmail-stage-lock-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sourcePath = await createSyntheticWorldState(directory);
  const store = openStore(sourcePath);
  store.startRun({
    id: "synthetic-abandoned-run",
    triggerName: "synthetic",
    sourceType: "fixture",
    sourceAccount: "synthetic",
    scope: "fixture_scope",
    operationMode: "read_only",
    startedAt: "2026-09-05T00:00:00.000Z",
  });
  assert.equal(store.acquireLock({
    lockKey: "fixture:synthetic:fixture_scope",
    runId: "synthetic-abandoned-run",
    acquiredAt: "2026-09-05T00:00:00.000Z",
  }), true);
  store.close();

  const targetPath = path.join(directory, "stage.sqlite");
  const result = runCli(["--source", sourcePath, "--target", targetPath], {}, { suppressNodeWarnings: true });
  assert.equal(result.status, 1);
  assert.equal(fs.existsSync(targetPath), false);
  assert.equal(fs.existsSync(`${targetPath}.gmail-stage.json`), false);
  assert.equal(JSON.parse(result.stderr).status, "stage_preflight_failed");
});
