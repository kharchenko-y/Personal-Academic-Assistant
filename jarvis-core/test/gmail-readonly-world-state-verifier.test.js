import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalJson, sha256 } from "../src/canonical.js";
import { createGmailReadonlyReceiptsAdapter } from "../src/adapters/gmail-readonly-receipts.js";
import { verifyGmailReadonlyWorldState } from "../src/academic/gmail-readonly-world-state-verifier.js";
import { runIngestion } from "../src/ingest.js";
import { openStore } from "../src/store.js";

const fixture = JSON.parse(await readFile(new URL("./fixtures/gmail-readonly-hostile.json", import.meta.url), "utf8"));
const ACCOUNT = "default";
const SCOPE = "academic_mail_receipts";
const NOW_MS = 1_788_531_600_000;
const logger = Object.freeze({ info() {}, warn() {}, error() {} });
const config = Object.freeze({ operationMode: "read_only" });

async function withSyntheticState(fn, { zero = false, zeroAfterReceipt = false, oversized = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jarvis-gmail-verifier-"));
  const dbPath = path.join(dir, "synthetic.sqlite");
  const store = openStore(dbPath);
  const state = { zero };
  let nowMs = NOW_MS;
  const client = {
    async listMessages({ q }) {
      if (state.zero || !q.includes("from:vu.lt")) return { messages: [] };
      return { messages: [{ id: fixture.id, threadId: fixture.threadId }] };
    },
    async getMessage() {
      const message = structuredClone(fixture);
      if (oversized) {
        // a content-parser limit (inline bytes over the default 256 KiB): content-limited, identity kept
        const bytes = 300 * 1024;
        message.payload = {
          mimeType: "text/plain", filename: "", headers: [{ name: "Subject", value: "Large synthetic notice" }],
          body: { size: bytes, data: Buffer.alloc(bytes, 0x41).toString("base64url") },
        };
      }
      return message;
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
    await fn({ dbPath, dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function mutatePayload(dbPath, entityType, mutator) {
  const db = new DatabaseSync(dbPath);
  try {
    const row = db.prepare(`
      SELECT entity_key, payload_json FROM current_entity
      WHERE source_type = 'gmail' AND source_account = ? AND scope = ? AND entity_type = ?
      ORDER BY entity_key LIMIT 1
    `).get(ACCOUNT, SCOPE, entityType);
    const payload = JSON.parse(row.payload_json);
    mutator(payload);
    if (entityType === "gmail_acquisition_health") {
      delete payload.healthFingerprint;
      payload.healthFingerprint = sha256(payload);
    }
    const payloadJson = canonicalJson(payload);
    db.prepare(`
      UPDATE current_entity SET payload_json = ?, content_hash = ?
      WHERE source_type = 'gmail' AND source_account = ? AND scope = ?
        AND entity_type = ? AND entity_key = ?
    `).run(payloadJson, sha256(payloadJson), ACCOUNT, SCOPE, entityType, row.entity_key);
  } finally {
    db.close();
  }
}

function updateCheckpoint(dbPath, mutator) {
  const db = new DatabaseSync(dbPath);
  try {
    const row = db.prepare(`
      SELECT cursor_json FROM source_checkpoint
      WHERE source_type = 'gmail' AND source_account = ? AND scope = ?
    `).get(ACCOUNT, SCOPE);
    const cursor = JSON.parse(row.cursor_json);
    mutator(cursor);
    db.prepare(`
      UPDATE source_checkpoint SET cursor_json = ?
      WHERE source_type = 'gmail' AND source_account = ? AND scope = ?
    `).run(canonicalJson(cursor), ACCOUNT, SCOPE);
  } finally {
    db.close();
  }
}

function verify(dbPath) {
  return verifyGmailReadonlyWorldState({ dbPath, account: ACCOUNT });
}

test("healthy complete Gmail receipt scope is verified promotable", async () => {
  await withSyntheticState(async ({ dbPath }) => {
    const result = verify(dbPath);
    assert.equal(result.status, "verified_promotable", JSON.stringify(result));
    assert.equal(result.receiptCount, 1);
    assert.equal(result.healthCount, 1);
    assert.equal(result.scopeComplete, true);
    assert.equal(result.checkpointValid, true);
    assert.equal(result.projectionValid, true);
    assert.equal(result.replayEligible, true);
    assert.deepEqual(result.failureCodes, []);
  });
});

test("healthy zero-message scope remains promotable only for bounded Gmail queries", async () => {
  await withSyntheticState(async ({ dbPath }) => {
    const result = verify(dbPath);
    assert.equal(result.status, "verified_promotable");
    assert.equal(result.receiptCount, 1);
    assert.equal(result.zeroMatchingMessages, true);
    assert.equal(result.absenceClaimAllowed, false);
    assert.equal(result.teamsAbsenceClaimAllowed, false);
  }, { zeroAfterReceipt: true });
});

test("missing checkpoint is not promotable", async () => {
  await withSyntheticState(async ({ dbPath }) => {
    const db = new DatabaseSync(dbPath);
    db.prepare("DELETE FROM source_checkpoint WHERE source_type = 'gmail' AND source_account = ? AND scope = ?")
      .run(ACCOUNT, SCOPE);
    db.close();
    const result = verify(dbPath);
    assert.equal(result.status, "not_promotable");
    assert.equal(result.checkpointPresent, false);
    assert.ok(result.failureCodes.includes("checkpoint_missing"));
  });
});

test("stale projection is not promotable", async () => {
  await withSyntheticState(async ({ dbPath }) => {
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE projection_scope SET status = 'stale' WHERE source_type = 'gmail' AND source_account = ? AND scope = ?")
      .run(ACCOUNT, SCOPE);
    db.close();
    const result = verify(dbPath);
    assert.equal(result.status, "not_promotable");
    assert.equal(result.projectionStatus, "stale");
    assert.ok(result.failureCodes.includes("projection_stale"));
  });
});

test("degraded health is not promotable", async () => {
  await withSyntheticState(async ({ dbPath }) => {
    mutatePayload(dbPath, "gmail_acquisition_health", (health) => {
      health.state = "degraded";
      health.pollSucceeded = false;
      health.scopeComplete = false;
      health.checkpointAdvanced = false;
      health.failureCode = "network_error";
      // v2: a failed poll has no enumeration and no content assessment
      health.enumerationComplete = false;
      health.contentCoverage = "unknown";
      health.contentLimitedMessages = null;
    });
    const result = verify(dbPath);
    assert.equal(result.status, "not_promotable");
    assert.equal(result.healthState, "degraded");
    assert.ok(result.failureCodes.includes("health_not_promotable"));
  });
});

test("pagination and response truncation are never promotable", async () => {
  for (const field of ["paginationTruncated", "responseTruncated"]) {
    await withSyntheticState(async ({ dbPath }) => {
      mutatePayload(dbPath, "gmail_acquisition_health", (health) => {
        health.state = "degraded";
        health[field] = true;
        health.enumerationComplete = false;
        health.contentCoverage = "unknown";
        health.contentLimitedMessages = null;
      });
      const result = verify(dbPath);
      assert.equal(result.status, "not_promotable", field);
      assert.equal(result.scopeComplete, true);
    });
  }
});

test("H2.1: limited content with a complete enumeration is promotable (receipts follow the enumeration)", async () => {
  await withSyntheticState(async ({ dbPath }) => {
    const result = verify(dbPath);
    assert.equal(result.status, "verified_promotable", JSON.stringify(result.failureCodes));
    assert.equal(result.healthState, "healthy_content_limited");
    assert.equal(result.receiptCount, 1, "the content-limited message still has its receipt");
  }, { oversized: true });
});

test("H2.1 A12: a content assessment claimed without a complete enumeration is invalid", async () => {
  for (const mutate of [
    (health) => { health.enumerationComplete = false; },
    (health) => { health.contentCoverage = "unknown"; health.contentLimitedMessages = null; },
    (health) => { health.contentCoverage = "limited"; health.contentLimitedMessages = 0; health.bodyCoverageLimited = true; },
    (health) => { health.contentCoverage = "complete"; health.contentLimitedMessages = 1; },
    (health) => {
      health.pollSucceeded = false; health.scopeComplete = false; health.checkpointAdvanced = false;
      health.state = "degraded"; health.failureCode = "network_error"; health.enumerationComplete = false;
      health.contentCoverage = "complete"; health.contentLimitedMessages = 0;
    },
  ]) {
    await withSyntheticState(async ({ dbPath }) => {
      mutatePayload(dbPath, "gmail_acquisition_health", mutate);
      const result = verify(dbPath);
      assert.equal(result.status, "invalid_state");
      assert.ok(result.failureCodes.includes("health_consistency_invalid"), JSON.stringify(result.failureCodes));
    });
  }
});

test("forbidden raw durable fields fail closed", async () => {
  await withSyntheticState(async ({ dbPath }) => {
    mutatePayload(dbPath, "gmail_delivery_receipt", (receipt) => {
      receipt.rawBody = "synthetic hostile body";
    });
    const result = verify(dbPath);
    assert.equal(result.status, "invalid_state");
    assert.ok(result.failureCodes.includes("receipt_schema_invalid"));
  });
});

test("email address leakage fails closed", async () => {
  await withSyntheticState(async ({ dbPath }) => {
    mutatePayload(dbPath, "gmail_delivery_receipt", (receipt) => {
      receipt.senderDomain = "synthetic.user@example.test";
    });
    const result = verify(dbPath);
    assert.equal(result.status, "invalid_state");
    assert.ok(result.failureCodes.includes("email_address_leak_detected"));
    assert.ok(result.failureCodes.includes("sender_domain_invalid"));
  });
});

test("URL leakage fails closed", async () => {
  await withSyntheticState(async ({ dbPath }) => {
    mutatePayload(dbPath, "gmail_delivery_receipt", (receipt) => {
      receipt.senderDomain = "https://synthetic.invalid";
    });
    const result = verify(dbPath);
    assert.equal(result.status, "invalid_state");
    assert.ok(result.failureCodes.includes("url_leak_detected"));
  });
});

test("incorrect receipt authority flags fail closed", async () => {
  await withSyntheticState(async ({ dbPath }) => {
    mutatePayload(dbPath, "gmail_delivery_receipt", (receipt) => {
      receipt.externalWriteAuthorized = true;
    });
    const result = verify(dbPath);
    assert.equal(result.status, "invalid_state");
    assert.ok(result.failureCodes.includes("receipt_authority_invalid"));
  });
});

test("unexpected entity types and multiple health entities fail closed", async () => {
  await withSyntheticState(async ({ dbPath }) => {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      INSERT INTO current_entity
      SELECT source_type, source_account, scope, 'unexpected_gmail_fact', 'unexpected', content_hash,
             payload_json, evidence_json, first_observed_at, last_verified_at, last_event_id, last_run_id, verification_status
      FROM current_entity WHERE entity_type = 'gmail_delivery_receipt' LIMIT 1
    `);
    db.close();
    const result = verify(dbPath);
    assert.equal(result.status, "invalid_state");
    assert.ok(result.failureCodes.includes("unexpected_entity_type"));
  });

  await withSyntheticState(async ({ dbPath }) => {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      INSERT INTO current_entity
      SELECT source_type, source_account, scope, entity_type, 'duplicate-health', content_hash,
             payload_json, evidence_json, first_observed_at, last_verified_at, last_event_id, last_run_id, verification_status
      FROM current_entity WHERE entity_type = 'gmail_acquisition_health' LIMIT 1
    `);
    db.close();
    const result = verify(dbPath);
    assert.equal(result.status, "invalid_state");
    assert.equal(result.healthCount, 2);
    assert.ok(result.failureCodes.includes("health_entity_count_invalid"));
  });
});

test("malformed receipt hash and domain fail closed", async () => {
  await withSyntheticState(async ({ dbPath }) => {
    mutatePayload(dbPath, "gmail_delivery_receipt", (receipt) => {
      receipt.subjectHash = "not-a-sha256";
      receipt.senderDomain = "invalid..example";
    });
    const result = verify(dbPath);
    assert.equal(result.status, "invalid_state");
    assert.ok(result.failureCodes.includes("receipt_hash_invalid"));
    assert.ok(result.failureCodes.includes("sender_domain_invalid"));
  });
});

test("checkpoint and health disagreement fails closed", async () => {
  await withSyntheticState(async ({ dbPath }) => {
    updateCheckpoint(dbPath, (cursor) => {
      cursor.gmail_checkpoint_unix += 1;
    });
    const result = verify(dbPath);
    assert.equal(result.status, "invalid_state");
    assert.ok(result.failureCodes.includes("checkpoint_health_inconsistent"));
    assert.equal(result.replayEligible, false);
  });
});

test("read-only verification does not semantically change the synthetic database", async () => {
  await withSyntheticState(async ({ dbPath }) => {
    const beforeBytes = createHash("sha256").update(await readFile(dbPath)).digest("hex");
    const result = verify(dbPath);
    const afterBytes = createHash("sha256").update(await readFile(dbPath)).digest("hex");
    assert.equal(result.databaseReadOnly, true);
    assert.equal(afterBytes, beforeBytes);
  });
});

test("CLI output is bounded and privacy-minimal", async () => {
  await withSyntheticState(async ({ dbPath }) => {
    const cli = fileURLToPath(new URL("../src/cli/verify-gmail-readonly-world-state.js", import.meta.url));
    const result = spawnSync(process.execPath, [cli, "--db", dbPath, "--account", ACCOUNT], {
      encoding: "utf8",
      env: {
        JARVIS_OPERATION_MODE: "halt",
        JARVIS_ALLOW_NETWORK: "false",
        SYSTEMROOT: process.env.SYSTEMROOT,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
      },
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.status, "verified_promotable");
    assert.equal(output.networkUsed, false);
    assert.equal(output.credentialsLoaded, false);
    assert.equal("account" in output, false);
    for (const forbidden of [fixture.id, fixture.threadId, "teacher@vu-lt.example.test", "evil.example", "SECRET_TOKEN", dbPath]) {
      assert.equal(result.stdout.includes(forbidden), false, `CLI leaked ${forbidden}`);
    }
  });
});

test("CLI requires halt mode, disabled networking, and no credential or write authority", () => {
  const cli = fileURLToPath(new URL("../src/cli/verify-gmail-readonly-world-state.js", import.meta.url));
  const cases = [
    { mode: "read_only", network: "false", extra: {}, code: "unsafe_operation_mode" },
    { mode: "halt", network: "true", extra: {}, code: "network_not_disabled" },
    {
      mode: "halt",
      network: "false",
      extra: { GMAIL_READONLY_ACCESS_TOKEN: "SYNTHETIC_NOT_A_SECRET" },
      code: "provider_credentials_present",
    },
    {
      mode: "halt",
      network: "false",
      extra: { JARVIS_EXTERNAL_WRITE_AUTHORIZED: "true" },
      code: "external_write_authorized",
    },
  ];
  for (const item of cases) {
    const child = spawnSync(process.execPath, [cli, "--db", path.resolve("never-open.sqlite"), "--account", ACCOUNT], {
      encoding: "utf8",
      env: {
        JARVIS_OPERATION_MODE: item.mode,
        JARVIS_ALLOW_NETWORK: item.network,
        SYSTEMROOT: process.env.SYSTEMROOT,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        ...item.extra,
      },
      windowsHide: true,
    });
    assert.equal(child.status, 1);
    assert.equal(child.stdout, "");
    const output = JSON.parse(child.stderr);
    assert.equal(output.errorCode, item.code);
    assert.equal(output.networkUsed, false);
    assert.equal(output.credentialsLoaded, false);
    assert.equal(child.stderr.includes("SYNTHETIC_NOT_A_SECRET"), false);
    assert.equal(child.stderr.includes("never-open.sqlite"), false);
  }
});
