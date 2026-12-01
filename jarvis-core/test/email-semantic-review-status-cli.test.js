import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { openStore } from "../src/store.js";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "src", "cli", "current-email-semantic-review-status.js");

test("email semantic review status reports all three trust-chain layers from a read-only offline store", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-email-semantic-status-"));
  const dbPath = join(dir, "world-state.sqlite");
  const store = openStore(dbPath);
  store.close();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const result = spawnSync(process.execPath, [cli], {
    encoding: "utf8",
    env: {
      ...process.env,
      JARVIS_OPERATION_MODE: "read_only",
      JARVIS_ALLOW_NETWORK: "false",
      JARVIS_DB_PATH: dbPath,
      JARVIS_INSTANCE_ID: "status-test",
    },
  });

  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout.trim());
  assert.equal(output.version, "email-semantic-review-status-cli-v2");
  assert.equal(output.correlationAuthorityAvailable, false);
  assert.equal(output.review.status, "uninitialized");
  assert.equal(output.review.decisionIntegrityAvailable, false);
  assert.equal(output.candidateProvenance.status, "uninitialized");
  assert.equal(output.candidateProvenance.candidateProvenanceAvailable, false);
  assert.equal(output.operatorAuthority.status, "uninitialized");
  assert.equal(output.operatorAuthority.correlationAuthorityAvailable, false);
  assert.equal(output.databaseReadOnly, true);
  assert.equal(output.providerReadPerformed, false);
  assert.equal(output.networkUsed, false);
  assert.equal(output.credentialsLoaded, false);
  assert.equal(output.taskCreationAuthorized, false);
  assert.equal(output.externalWriteAuthorized, false);
  assert.equal(output.gmailWriteAuthorized, false);
  assert.equal(output.absenceClaimAllowed, false);
  assert.equal(output.teamsAbsenceClaimAllowed, false);
});

test("email semantic review status refuses network-enabled execution", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-email-semantic-status-network-"));
  const dbPath = join(dir, "world-state.sqlite");
  const store = openStore(dbPath);
  store.close();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const result = spawnSync(process.execPath, [cli], {
    encoding: "utf8",
    env: {
      ...process.env,
      JARVIS_OPERATION_MODE: "read_only",
      JARVIS_ALLOW_NETWORK: "true",
      JARVIS_DB_PATH: dbPath,
      JARVIS_INSTANCE_ID: "status-test",
    },
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /JARVIS_ALLOW_NETWORK=false/);
});
