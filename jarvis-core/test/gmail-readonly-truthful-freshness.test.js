import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { verifyGmailReadonlyWorldState } from "../src/academic/gmail-readonly-world-state-verifier.js";
import { createGmailReadonlyReceiptsAdapter } from "../src/adapters/gmail-readonly-receipts.js";
import { runIngestion } from "../src/ingest.js";
import { verifyReplay } from "../src/replay.js";
import { openStore } from "../src/store.js";

const BASE_UNIX = 1_788_531_600;
const SCOPE = "academic_mail_receipts";
const ACCOUNT = "default";
const logger = Object.freeze({ info() {}, warn() {}, error() {} });
const config = Object.freeze({ operationMode: "read_only" });

function gmailMessage() {
  return {
    id: "provider-message-1",
    threadId: "provider-thread-1",
    internalDate: String((BASE_UNIX - 60) * 1000),
    sizeEstimate: 512,
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: "Teacher <teacher@vu-lt.example.test>" },
        { name: "Subject", value: "Synthetic academic notice" },
        { name: "Message-ID", value: "<synthetic@example.test>" },
      ],
      body: { size: 4, data: "VGVzdA" },
      parts: [],
    },
  };
}

function controlledClient(state) {
  return {
    async listMessages({ q }) {
      if (!q.includes("from:vu.lt")) return { messages: [] };
      if (state.mode === "zero") return { messages: [] };
      return { messages: [{ id: "provider-message-1", threadId: "provider-thread-1" }] };
    },
    async getMessage() {
      return gmailMessage();
    },
  };
}

function currentReceipt(store) {
  return store.getCurrentEntities({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE })
    .find((item) => item.entityType === "gmail_delivery_receipt");
}

test("carried Gmail receipts keep their provider-verification freshness until Gmail returns them again", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-gmail-freshness-"));
  const dbPath = path.join(directory, "world.sqlite");
  const store = openStore(dbPath);
  t.after(() => {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const state = { mode: "one" };
  let nowMs = BASE_UNIX * 1000;
  const adapter = createGmailReadonlyReceiptsAdapter({
    client: controlledClient(state),
    account: ACCOUNT,
    store,
    now: () => nowMs,
    maxPagesPerFamily: 1,
  });
  const ingest = () => runIngestion({
    store,
    adapter,
    config,
    logger,
    scope: SCOPE,
    now: () => new Date(nowMs),
  });

  const first = await ingest();
  const firstReceipt = currentReceipt(store);
  assert.ok(firstReceipt);
  assert.equal(firstReceipt.lastRunId, first.runId);
  assert.equal(firstReceipt.lastVerifiedAt, new Date(nowMs).toISOString());
  const firstEvidence = structuredClone(firstReceipt.evidence);
  const firstPayload = structuredClone(firstReceipt.payload);

  state.mode = "zero";
  nowMs += 600_000;
  await ingest();
  const carried = currentReceipt(store);
  assert.equal(carried.lastVerifiedAt, firstReceipt.lastVerifiedAt);
  assert.equal(carried.lastRunId, firstReceipt.lastRunId);
  assert.notEqual(carried.lastEventId, firstReceipt.lastEventId);
  assert.deepEqual(carried.evidence, firstEvidence);
  assert.deepEqual(carried.payload, firstPayload);
  const firstCarriedEventId = carried.lastEventId;
  const firstZeroVerification = verifyGmailReadonlyWorldState({ dbPath, account: ACCOUNT });
  assert.equal(firstZeroVerification.status, "verified_promotable");
  assert.equal(firstZeroVerification.verificationLineageValid, true);
  assert.equal(firstZeroVerification.absenceClaimAllowed, false);
  assert.equal(firstZeroVerification.teamsAbsenceClaimAllowed, false);

  nowMs += 600_000;
  await ingest();
  const carriedAgain = currentReceipt(store);
  assert.equal(carriedAgain.lastVerifiedAt, firstReceipt.lastVerifiedAt);
  assert.equal(carriedAgain.lastRunId, firstReceipt.lastRunId);
  assert.equal(carriedAgain.lastEventId, firstCarriedEventId);
  assert.equal(verifyReplay(dbPath).matched, true);
  const repeatedZeroVerification = verifyGmailReadonlyWorldState({ dbPath, account: ACCOUNT });
  assert.equal(repeatedZeroVerification.status, "verified_promotable");
  assert.equal(repeatedZeroVerification.verificationLineageValid, true);
  assert.equal(repeatedZeroVerification.absenceClaimAllowed, false);
  assert.equal(repeatedZeroVerification.teamsAbsenceClaimAllowed, false);

  state.mode = "one";
  nowMs += 300_000;
  const reverifiedRun = await ingest();
  const reverified = currentReceipt(store);
  assert.equal(reverified.lastVerifiedAt, new Date(nowMs).toISOString());
  assert.equal(reverified.lastRunId, reverifiedRun.runId);
  assert.notEqual(reverified.lastEventId, firstCarriedEventId);
  assert.deepEqual(reverified.evidence, firstEvidence);
  assert.deepEqual(reverified.payload, firstPayload);
  assert.equal(verifyReplay(dbPath).matched, true);
  const reverifiedState = verifyGmailReadonlyWorldState({ dbPath, account: ACCOUNT });
  assert.equal(reverifiedState.status, "verified_promotable");
  assert.equal(reverifiedState.verificationLineageValid, true);

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare(`
      SELECT operation, evidence_json
      FROM observation_event
      WHERE source_type = 'gmail'
        AND source_account = ?
        AND scope = ?
        AND entity_type = 'gmail_delivery_receipt'
      ORDER BY id
    `).all(ACCOUNT, SCOPE);
    assert.deepEqual(rows.map((row) => row.operation), ["observed", "carried", "verified"]);
    const carriedEvidence = JSON.parse(rows[1].evidence_json);
    assert.equal(carriedEvidence.journal, "verification-preservation-v1");
    assert.equal(carriedEvidence.preservedLastVerifiedAt, firstReceipt.lastVerifiedAt);
    assert.equal(carriedEvidence.preservedLastRunId, firstReceipt.lastRunId);
    assert.equal(rows[1].evidence_json.includes("teacher@vu-lt.example.test"), false);
    assert.equal(rows[1].evidence_json.includes("Synthetic academic notice"), false);
  } finally {
    db.close();
  }
});

test("preserveVerification fails closed if a carried entity tries to change durable content", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-preserve-contract-"));
  const dbPath = path.join(directory, "world.sqlite");
  const store = openStore(dbPath);
  t.after(() => {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  let mode = "initial";
  const adapter = Object.freeze({
    sourceType: "fixture",
    sourceAccount: "test",
    readOnly: true,
    async read() {
      return {
        complete: true,
        cursor: { page: mode === "initial" ? 1 : 2 },
        items: [{
          entityType: "fact",
          entityKey: "one",
          payload: { value: mode === "initial" ? "A" : "B" },
          evidence: { source: "fixture" },
          preserveVerification: mode !== "initial",
        }],
      };
    },
  });

  const first = await runIngestion({ store, adapter, config, logger, scope: "facts" });
  const checkpoint = store.getCheckpoint({ sourceType: "fixture", sourceAccount: "test", scope: "facts" });
  const before = store.getCurrentEntities({ sourceType: "fixture", sourceAccount: "test", scope: "facts" })[0];
  mode = "changed";

  await assert.rejects(
    runIngestion({ store, adapter, config, logger, scope: "facts" }),
    (error) => error?.name === "IngestionError" && error?.code === "verification_preservation_conflict",
  );

  const after = store.getCurrentEntities({ sourceType: "fixture", sourceAccount: "test", scope: "facts" })[0];
  assert.deepEqual(after.payload, before.payload);
  assert.equal(after.lastVerifiedAt, before.lastVerifiedAt);
  assert.equal(after.lastRunId, first.runId);
  assert.deepEqual(store.getCheckpoint({ sourceType: "fixture", sourceAccount: "test", scope: "facts" }), checkpoint);
  assert.equal(store.getProjectionScope({ sourceType: "fixture", sourceAccount: "test", scope: "facts" }).status, "stale");
  assert.equal(store.getStatus().activeLocks, 0);
});