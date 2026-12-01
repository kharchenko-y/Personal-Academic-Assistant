import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PREPARE_CLI = fileURLToPath(new URL("../src/cli/prepare-gmail-readonly-production-promotion.js", import.meta.url));
const APPLY_CLI = fileURLToPath(new URL("../src/cli/apply-gmail-readonly-production-promotion.js", import.meta.url));
const VERIFY_CLI = fileURLToPath(new URL("../src/cli/verify-gmail-readonly-production-promotion.js", import.meta.url));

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
  assert.equal(output.networkUsed, false);
  assert.equal(output.providerClientInstantiated, false);
  assert.equal(output.credentialsLoaded, false);
}

test("promotion preflight rejects unsafe authority before SQLite promotion code imports", () => {
  const result = runCli(PREPARE_CLI, {
    JARVIS_OPERATION_MODE: "read_only",
    JARVIS_ALLOW_NETWORK: "false",
  });
  assertPreImportFailure(result, "unsafe_operation_mode");
});

test("promotion preflight rejects Gmail credentials before SQLite promotion code imports", () => {
  const result = runCli(PREPARE_CLI, {
    JARVIS_OPERATION_MODE: "halt",
    JARVIS_ALLOW_NETWORK: "false",
    GMAIL_READONLY_REFRESH_TOKEN: "SYNTHETIC_SECRET",
  });
  assertPreImportFailure(result, "provider_credentials_present");
  assert.equal(result.stderr.includes("SYNTHETIC_SECRET"), false);
});

test("promotion apply rejects unsafe authority before SQLite promotion code imports", () => {
  const result = runCli(APPLY_CLI, {
    JARVIS_OPERATION_MODE: "halt",
    JARVIS_ALLOW_NETWORK: "true",
  });
  assertPreImportFailure(result, "network_not_disabled");
});

test("promotion verifier rejects external write authority before SQLite promotion code imports", () => {
  const result = runCli(VERIFY_CLI, {
    JARVIS_OPERATION_MODE: "halt",
    JARVIS_ALLOW_NETWORK: "false",
    JARVIS_EXTERNAL_WRITE_AUTHORIZED: "true",
  });
  assertPreImportFailure(result, "external_write_authorized");
});
