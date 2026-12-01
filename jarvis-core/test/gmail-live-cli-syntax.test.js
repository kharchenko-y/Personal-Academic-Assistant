import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

for (const relativePath of [
  "jarvis-core/src/cli/bootstrap-gmail-readonly-oauth.js",
  "jarvis-core/src/cli/probe-gmail-readonly.js",
  "jarvis-core/src/cli/prepare-gmail-readonly-stage.js",
  "jarvis-core/src/cli/ingest-gmail-readonly-stage.js",
  "jarvis-core/src/cli/verify-gmail-readonly-stage.js",
  "jarvis-core/src/academic/gmail-readonly-stage-operator-boundary.js",
  "jarvis-core/src/academic/gmail-readonly-stage-operator.js",
  "jarvis-core/src/cli/execute-gmail-readonly-stage-gate.js",
  "jarvis-core/src/cli/prepare-gmail-readonly-production-promotion.js",
  "jarvis-core/src/cli/apply-gmail-readonly-production-promotion.js",
  "jarvis-core/src/cli/verify-gmail-readonly-production-promotion.js",
  "jarvis-core/src/cli/bootstrap-google-calendar-oauth.js",
  "jarvis-core/src/cli/probe-google-calendar-readonly.js",
  "jarvis-core/src/cli/probe-google-calendar-occurrences.js",
  "jarvis-core/src/cli/prepare-google-calendar-stage.js",
  "jarvis-core/src/cli/ingest-google-calendar-stage.js",
  "jarvis-core/src/cli/verify-google-calendar-stage.js",
  "jarvis-core/src/cli/prepare-google-calendar-production-promotion.js",
  "jarvis-core/src/cli/apply-google-calendar-production-promotion.js",
  "jarvis-core/src/cli/verify-google-calendar-production-promotion.js",
  "jarvis-core/src/cli/verify-morning-shadow-calendar-production.js",
]) {
  test(`${relativePath} passes Node syntax check without executing provider code`, () => {
    const result = spawnSync(process.execPath, ["--check", path.join(ROOT, relativePath)], {
      encoding: "utf8",
      env: {
        ...process.env,
        JARVIS_OPERATION_MODE: "halt",
        JARVIS_ALLOW_NETWORK: "false",
      },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });
}
