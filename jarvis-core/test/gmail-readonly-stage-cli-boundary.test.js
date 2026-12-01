import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PREPARE_CLI = fileURLToPath(new URL("../src/cli/prepare-gmail-readonly-stage.js", import.meta.url));
const LIVE_CLI = fileURLToPath(new URL("../src/cli/ingest-gmail-readonly-stage.js", import.meta.url));
const VERIFY_CLI = fileURLToPath(new URL("../src/cli/verify-gmail-readonly-stage.js", import.meta.url));

function runCli(cli, env) {
  return spawnSync(process.execPath, [cli], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      ...env,
    },
    windowsHide: true,
  });
}

function assertPreImportFailure(result, expectedCode) {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.includes("ExperimentalWarning"), false, result.stderr);
  assert.equal(result.stderr.includes("node:sqlite"), false, result.stderr);
  const output = JSON.parse(result.stderr);
  assert.equal(output.errorCode, expectedCode);
}

test("prepare CLI rejects unsafe authority before SQLite-backed stage code is imported", () => {
  const result = runCli(PREPARE_CLI, {
    JARVIS_OPERATION_MODE: "read_only",
    JARVIS_ALLOW_NETWORK: "false",
  });
  assertPreImportFailure(result, "unsafe_operation_mode");
});

test("prepare CLI rejects Gmail credentials before SQLite-backed stage code is imported", () => {
  const result = runCli(PREPARE_CLI, {
    JARVIS_OPERATION_MODE: "halt",
    JARVIS_ALLOW_NETWORK: "false",
    GMAIL_READONLY_REFRESH_TOKEN: "SYNTHETIC_SECRET",
  });
  assertPreImportFailure(result, "provider_credentials_present");
  assert.equal(result.stderr.includes("SYNTHETIC_SECRET"), false);
});

test("live CLI rejects unsafe execution authority before stage, credential, or provider imports", () => {
  const result = runCli(LIVE_CLI, {
    JARVIS_OPERATION_MODE: "read_only",
    JARVIS_ALLOW_NETWORK: "true",
    JARVIS_EXTERNAL_WRITE_AUTHORIZED: "true",
  });
  assertPreImportFailure(result, "external_write_authorized");
});

test("offline verifier rejects unsafe authority before SQLite-backed verifier code is imported", () => {
  const result = runCli(VERIFY_CLI, {
    JARVIS_OPERATION_MODE: "read_only",
    JARVIS_ALLOW_NETWORK: "false",
  });
  assertPreImportFailure(result, "unsafe_operation_mode");
});

test("offline verifier rejects Gmail credentials before SQLite-backed verifier code is imported", () => {
  const result = runCli(VERIFY_CLI, {
    JARVIS_OPERATION_MODE: "halt",
    JARVIS_ALLOW_NETWORK: "false",
    GMAIL_READONLY_REFRESH_TOKEN: "SYNTHETIC_SECRET",
  });
  assertPreImportFailure(result, "provider_credentials_present");
  assert.equal(result.stderr.includes("SYNTHETIC_SECRET"), false);
});
