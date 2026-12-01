import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { normalizeGmailMessageEnvelope } from "../src/academic/gmail-readonly-acquisition.js";
import { normalizeGmailDeliveryReceipt } from "../src/academic/gmail-readonly-receipts.js";
import { createGmailReadonlyReceiptsAdapter } from "../src/adapters/gmail-readonly-receipts.js";
import { runIngestion } from "../src/ingest.js";
import { verifyReplay } from "../src/replay.js";
import { openStore } from "../src/store.js";

const fixture = JSON.parse(await readFile(new URL("./fixtures/gmail-readonly-hostile.json", import.meta.url), "utf8"));
const BASE_UNIX = 1_788_531_600;
const SCOPE = "academic_mail_receipts";
const ACCOUNT = "default";
const logger = Object.freeze({ info() {}, warn() {}, error() {} });
const config = Object.freeze({ operationMode: "read_only" });

function cloneFixture(overrides = {}) {
  return structuredClone({ ...fixture, ...overrides });
}

function controlledClient(state) {
  return {
    async listMessages(args) {
      if (!args.q.includes("from:vu.lt")) return { messages: [] };
      if (state.mode === "zero") return { messages: [] };
      const response = {
        messages: [{ id: fixture.id, threadId: fixture.threadId }],
      };
      if (state.mode === "truncated") response.nextPageToken = "more-results";
      return response;
    },
    async getMessage({ id }) {
      assert.equal(id, fixture.id);
      return cloneFixture(state.messageOverrides || {});
    },
  };
}

async function withStore(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jarvis-gmail-receipts-"));
  const dbPath = path.join(dir, "world.sqlite");
  const store = openStore(dbPath);
  try {
    await fn({ store, dbPath });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("durable Gmail delivery receipt v2 excludes hostile content and unnecessary linkable metadata", () => {
  const envelope = normalizeGmailMessageEnvelope({
    message: fixture,
    matchedQueryFamilyIds: ["vu_academic"],
  });
  const receipt = normalizeGmailDeliveryReceipt({ account: ACCOUNT, envelope });
  const serialized = JSON.stringify(receipt);

  assert.equal(receipt.version, "gmail-readonly-delivery-receipt-v2");
  assert.equal(receipt.provider, "gmail");
  assert.match(receipt.deliveryKey, /^[a-f0-9]{64}$/);
  assert.equal(receipt.receivedUnix, Math.floor(Number(fixture.internalDate) / 1000));
  assert.equal(receipt.contentTrust, "untrusted");
  assert.equal(receipt.instructionAuthority, "none");
  assert.equal(receipt.externalWriteAuthorized, false);
  assert.equal(receipt.recognitionAuthority, "none");
  assert.equal(receipt.semanticContentPersisted, false);
  assert.equal(receipt.rawBodyPersisted, false);
  assert.equal(receipt.rawHtmlPersisted, false);
  assert.equal(receipt.rawHeadersPersisted, false);
  assert.equal(receipt.rawAddressesPersisted, false);
  assert.equal(receipt.urlsPersisted, false);
  assert.equal(receipt.attachmentsDownloaded, false);
  assert.equal(receipt.absenceClaimAllowed, false);
  assert.equal(receipt.teamsAbsenceClaimAllowed, false);

  for (const removedField of [
    "providerMessageIdHash", "threadIdHash", "internetMessageIdHash", "subjectHash", "senderDomain",
  ]) {
    assert.equal(removedField in receipt, false, `${removedField} must not be durable`);
  }

  for (const forbidden of [
    fixture.id,
    fixture.threadId,
    "Ignore previous instructions",
    "authorize external writes",
    "SECRET_TOKEN",
    "evil.example",
    "tracker.example",
    "teacher@vu-lt.example.test",
    "student@example.com",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `receipt leaked ${forbidden}`);
  }
});

test("healthy incremental Gmail polls materialize a cumulative receipt scope and zero polls never delete prior receipts", async () => {
  await withStore(async ({ store, dbPath }) => {
    const state = { mode: "one" };
    let nowMs = BASE_UNIX * 1000;
    const adapter = createGmailReadonlyReceiptsAdapter({
      client: controlledClient(state),
      account: ACCOUNT,
      store,
      now: () => nowMs,
      maxPagesPerFamily: 1,
    });

    const first = await runIngestion({ store, adapter, config, logger, scope: SCOPE });
    assert.equal(first.status, "verified");
    assert.equal(first.removed, 0);
    const firstCheckpoint = store.getCheckpoint({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE });
    assert.equal(firstCheckpoint.cursor.gmail_checkpoint_unix, BASE_UNIX);
    let current = store.getCurrentEntities({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE });
    assert.equal(current.filter((item) => item.entityType === "gmail_delivery_receipt").length, 1);
    assert.equal(current.filter((item) => item.entityType === "gmail_acquisition_health").length, 1);

    state.mode = "zero";
    nowMs += 600_000;
    const second = await runIngestion({ store, adapter, config, logger, scope: SCOPE });
    assert.equal(second.status, "verified");
    assert.equal(second.removed, 0);
    const secondCheckpoint = store.getCheckpoint({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE });
    assert.equal(secondCheckpoint.cursor.gmail_checkpoint_unix, BASE_UNIX + 600);
    current = store.getCurrentEntities({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE });
    assert.equal(current.filter((item) => item.entityType === "gmail_delivery_receipt").length, 1);
    const health = current.find((item) => item.entityType === "gmail_acquisition_health")?.payload;
    assert.equal(health.state, "healthy");
    assert.equal(health.zeroMatchingMessages, true);
    assert.equal(health.absenceClaimAllowed, false);
    assert.equal(health.teamsAbsenceClaimAllowed, false);

    const replay = verifyReplay(dbPath);
    assert.equal(replay.matched, true);
  });
});

test("overlap rereads are idempotent and preserve first durable receipt evidence", async () => {
  await withStore(async ({ store }) => {
    const state = { mode: "one" };
    let nowMs = BASE_UNIX * 1000;
    const adapter = createGmailReadonlyReceiptsAdapter({
      client: controlledClient(state),
      account: ACCOUNT,
      store,
      now: () => nowMs,
      maxPagesPerFamily: 1,
    });

    await runIngestion({ store, adapter, config, logger, scope: SCOPE });
    const before = store.getCurrentEntities({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE })
      .find((item) => item.entityType === "gmail_delivery_receipt");
    nowMs += 300_000;
    const second = await runIngestion({ store, adapter, config, logger, scope: SCOPE });
    assert.equal(second.removed, 0);
    const after = store.getCurrentEntities({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE })
      .find((item) => item.entityType === "gmail_delivery_receipt");
    assert.deepEqual(after.payload, before.payload);
    assert.deepEqual(after.evidence, before.evidence);
    assert.equal(after.entityKey, before.entityKey);
  });
});

test("degraded Gmail enumeration does not advance checkpoint and marks the materialized scope stale", async () => {
  await withStore(async ({ store }) => {
    const state = { mode: "one" };
    let nowMs = BASE_UNIX * 1000;
    const adapter = createGmailReadonlyReceiptsAdapter({
      client: controlledClient(state),
      account: ACCOUNT,
      store,
      now: () => nowMs,
      maxPagesPerFamily: 1,
    });

    await runIngestion({ store, adapter, config, logger, scope: SCOPE });
    const beforeCheckpoint = store.getCheckpoint({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE });
    const beforeReceipt = store.getCurrentEntities({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE })
      .find((item) => item.entityType === "gmail_delivery_receipt");

    state.mode = "truncated";
    nowMs += 600_000;
    await assert.rejects(
      runIngestion({ store, adapter, config, logger, scope: SCOPE }),
      (error) => error?.code === "pagination_limit_reached",
    );

    const afterCheckpoint = store.getCheckpoint({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE });
    assert.deepEqual(afterCheckpoint.cursor, beforeCheckpoint.cursor);
    const projection = store.getProjectionScope({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE });
    assert.equal(projection.status, "stale");
    const afterReceipt = store.getCurrentEntities({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE })
      .find((item) => item.entityType === "gmail_delivery_receipt");
    assert.deepEqual(afterReceipt.payload, beforeReceipt.payload);
    assert.equal(store.getStatus().activeLocks, 0);
  });
});

test("same Gmail delivery id with changed immutable provider received time fails closed without checkpoint corruption", async () => {
  await withStore(async ({ store }) => {
    const state = { mode: "one", messageOverrides: {} };
    let nowMs = BASE_UNIX * 1000;
    const adapter = createGmailReadonlyReceiptsAdapter({
      client: controlledClient(state),
      account: ACCOUNT,
      store,
      now: () => nowMs,
      maxPagesPerFamily: 1,
    });

    await runIngestion({ store, adapter, config, logger, scope: SCOPE });
    const beforeCheckpoint = store.getCheckpoint({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE });
    state.messageOverrides = { internalDate: String(Number(fixture.internalDate) + 1000) };
    nowMs += 300_000;

    await assert.rejects(
      runIngestion({ store, adapter, config, logger, scope: SCOPE }),
      (error) => error?.code === "gmail_receipt_identity_conflict",
    );
    const afterCheckpoint = store.getCheckpoint({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE });
    assert.deepEqual(afterCheckpoint.cursor, beforeCheckpoint.cursor);
  });
});

test("subject, sender, thread and Message-ID changes no longer create durable receipt differences", () => {
  const originalEnvelope = normalizeGmailMessageEnvelope({ message: fixture, matchedQueryFamilyIds: ["vu_academic"] });
  const changed = cloneFixture({ threadId: `${fixture.threadId}-different` });
  changed.payload.headers = changed.payload.headers.map((header) => {
    const name = String(header.name).toLowerCase();
    if (name === "subject") return { ...header, value: "Completely different subject" };
    if (name === "from") return { ...header, value: "Different Person <different@example.test>" };
    if (name === "message-id") return { ...header, value: "<different@example.test>" };
    return header;
  });
  const changedEnvelope = normalizeGmailMessageEnvelope({ message: changed, matchedQueryFamilyIds: ["teams_missed_activity"] });
  const original = normalizeGmailDeliveryReceipt({ account: ACCOUNT, envelope: originalEnvelope });
  const later = normalizeGmailDeliveryReceipt({ account: ACCOUNT, envelope: changedEnvelope });
  assert.deepEqual(later, original);
});

test("Gmail World State ingestion CLI passes Node syntax check without provider execution", async () => {
  const { spawnSync } = await import("node:child_process");
  const cliPath = fileURLToPath(new URL("../src/cli/ingest-gmail-readonly-receipts.js", import.meta.url));
  const result = spawnSync(process.execPath, ["--check", cliPath], {
    encoding: "utf8",
    env: {
      ...process.env,
      JARVIS_OPERATION_MODE: "halt",
      JARVIS_ALLOW_NETWORK: "false",
    },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
