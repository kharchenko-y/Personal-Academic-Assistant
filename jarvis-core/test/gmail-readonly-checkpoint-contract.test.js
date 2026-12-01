import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createGmailReadonlyReceiptsAdapter } from "../src/adapters/gmail-readonly-receipts.js";
import { runIngestion } from "../src/ingest.js";
import { openStore } from "../src/store.js";

const BASE_UNIX = 1_788_531_600;
const ACCOUNT = "gmail.syntheticbinding000001";
const SCOPE = "academic_mail_receipts";
const logger = Object.freeze({ info() {}, warn() {}, error() {} });
const config = Object.freeze({ operationMode: "read_only" });

async function withStore(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jarvis-gmail-checkpoint-contract-"));
  const dbPath = path.join(dir, "world.sqlite");
  const store = openStore(dbPath);
  try { await fn({ store, dbPath }); }
  finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function zeroClient(counter = { lists: 0, gets: 0 }) {
  return {
    async listMessages(args) {
      counter.lists += 1;
      if (Array.isArray(counter.queries)) counter.queries.push(args.q);
      return { messages: [] };
    },
    async getMessage() {
      counter.gets += 1;
      throw new Error("zero client must never fetch a message");
    },
  };
}

test("first healthy zero stores stable query-contract and bootstrap-window provenance", async () => {
  await withStore(async ({ store }) => {
    const adapter = createGmailReadonlyReceiptsAdapter({
      client: zeroClient(),
      account: ACCOUNT,
      store,
      now: () => BASE_UNIX * 1000,
      maxPagesPerFamily: 1,
    });
    const result = await runIngestion({ store, adapter, config, logger, scope: SCOPE });
    assert.equal(result.status, "verified");
    const checkpoint = store.getCheckpoint({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE });
    assert.equal(checkpoint.cursor.version, "gmail-readonly-receipts-cursor-v2");
    assert.match(checkpoint.cursor.query_contract_fingerprint, /^[a-f0-9]{64}$/);
    assert.equal(checkpoint.cursor.gmail_checkpoint_unix, BASE_UNIX);
    assert.equal(checkpoint.cursor.bootstrap_window_start_unix, BASE_UNIX - (7 * 86_400));
    assert.equal(checkpoint.cursor.bootstrap_window_end_unix, BASE_UNIX);
    assert.equal(checkpoint.cursor.absence_claim_allowed, false);
    assert.equal(checkpoint.cursor.teams_absence_claim_allowed, false);
  });
});

test("incremental polls preserve the original bootstrap provenance", async () => {
  await withStore(async ({ store }) => {
    let nowMs = BASE_UNIX * 1000;
    const adapter = createGmailReadonlyReceiptsAdapter({
      client: zeroClient(),
      account: ACCOUNT,
      store,
      now: () => nowMs,
      maxPagesPerFamily: 1,
    });
    await runIngestion({ store, adapter, config, logger, scope: SCOPE });
    const first = store.getCheckpoint({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE }).cursor;
    nowMs += 600_000;
    await runIngestion({ store, adapter, config, logger, scope: SCOPE });
    const second = store.getCheckpoint({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE }).cursor;
    assert.equal(second.gmail_checkpoint_unix, BASE_UNIX + 600);
    assert.equal(second.query_contract_fingerprint, first.query_contract_fingerprint);
    assert.equal(second.bootstrap_window_start_unix, first.bootstrap_window_start_unix);
    assert.equal(second.bootstrap_window_end_unix, first.bootstrap_window_end_unix);
  });
});

test("changed completeness-relevant query contract cannot reuse a prior checkpoint or contact provider", async () => {
  await withStore(async ({ store }) => {
    const firstCounter = { lists: 0, gets: 0 };
    const first = createGmailReadonlyReceiptsAdapter({
      client: zeroClient(firstCounter),
      account: ACCOUNT,
      store,
      now: () => BASE_UNIX * 1000,
      maxPagesPerFamily: 1,
    });
    await runIngestion({ store, adapter: first, config, logger, scope: SCOPE });
    const before = store.getCheckpoint({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE });

    const changedCounter = { lists: 0, gets: 0 };
    const changed = createGmailReadonlyReceiptsAdapter({
      client: zeroClient(changedCounter),
      account: ACCOUNT,
      store,
      now: () => (BASE_UNIX + 600) * 1000,
      maxPagesPerFamily: 1,
      queryFamilies: [{ id: "vu_academic", query: "from:example.invalid" }],
    });
    await assert.rejects(
      runIngestion({ store, adapter: changed, config, logger, scope: SCOPE }),
      (error) => error?.code === "gmail_query_contract_changed",
    );
    assert.equal(changedCounter.lists, 0);
    assert.equal(changedCounter.gets, 0);
    const after = store.getCheckpoint({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE });
    assert.deepEqual(after.cursor, before.cursor);
    assert.equal(store.getProjectionScope({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE }).status, "stale");
  });
});


function arbitraryCheckpointAdapter(cursor) {
  return Object.freeze({
    sourceType: "gmail",
    sourceAccount: ACCOUNT,
    readOnly: true,
    async read() {
      return { complete: true, cursor, items: [] };
    },
  });
}

function mismatchedFingerprint(current) {
  return `${current[0] === "0" ? "1" : "0"}${current.slice(1)}`;
}

test("explicit rebootstrap uses a fresh bootstrap window and commits the new query contract", async () => {
  await withStore(async ({ store }) => {
    const first = createGmailReadonlyReceiptsAdapter({
      client: zeroClient(),
      account: ACCOUNT,
      store,
      now: () => BASE_UNIX * 1000,
      maxPagesPerFamily: 1,
    });
    await runIngestion({ store, adapter: first, config, logger, scope: SCOPE });
    const oldCheckpoint = store.getCheckpoint({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE }).cursor;

    const counter = { lists: 0, gets: 0, queries: [] };
    const changed = createGmailReadonlyReceiptsAdapter({
      client: zeroClient(counter),
      account: ACCOUNT,
      store,
      now: () => (BASE_UNIX + 600) * 1000,
      maxPagesPerFamily: 1,
      queryFamilies: [{ id: "vu_academic", query: "from:example.invalid" }],
      rebootstrapQueryContract: true,
    });
    assert.notEqual(changed.queryContractFingerprint, oldCheckpoint.query_contract_fingerprint);

    const result = await runIngestion({ store, adapter: changed, config, logger, scope: SCOPE });
    assert.equal(result.status, "verified");
    assert.equal(counter.lists, 1);
    assert.equal(counter.gets, 0);
    assert.equal(counter.queries.length, 1);
    const freshStart = BASE_UNIX + 600 - (7 * 86_400);
    assert.equal(counter.queries[0].includes(`after:${freshStart - 1}`), true);

    const checkpoint = store.getCheckpoint({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE }).cursor;
    assert.equal(checkpoint.gmail_checkpoint_unix, BASE_UNIX + 600);
    assert.equal(checkpoint.query_contract_fingerprint, changed.queryContractFingerprint);
    assert.equal(checkpoint.bootstrap_window_start_unix, freshStart);
    assert.equal(checkpoint.bootstrap_window_end_unix, BASE_UNIX + 600);
    assert.equal(checkpoint.absence_claim_allowed, false);
    assert.equal(checkpoint.teams_absence_claim_allowed, false);
  });
});

test("explicit rebootstrap does not bypass malformed checkpoint provenance", async () => {
  await withStore(async ({ store }) => {
    const counter = { lists: 0, gets: 0 };
    const adapter = createGmailReadonlyReceiptsAdapter({
      client: zeroClient(counter),
      account: ACCOUNT,
      store,
      now: () => (BASE_UNIX + 600) * 1000,
      maxPagesPerFamily: 1,
      rebootstrapQueryContract: true,
    });
    await runIngestion({
      store,
      adapter: arbitraryCheckpointAdapter({
        version: "gmail-readonly-receipts-cursor-v2",
        gmail_checkpoint_unix: BASE_UNIX,
        query_contract_fingerprint: mismatchedFingerprint(adapter.queryContractFingerprint),
        bootstrap_window_start_unix: BASE_UNIX - (7 * 86_400),
        bootstrap_window_end_unix: BASE_UNIX + 1,
        coverage_claim: "gmail_query_scope_only",
        absence_claim_allowed: false,
        teams_absence_claim_allowed: false,
      }),
      config,
      logger,
      scope: SCOPE,
    });

    await assert.rejects(
      runIngestion({ store, adapter, config, logger, scope: SCOPE }),
      (error) => error?.code === "configuration_error",
    );
    assert.equal(counter.lists, 0);
    assert.equal(counter.gets, 0);
  });
});

test("explicit rebootstrap does not bypass malformed query-contract fingerprint", async () => {
  await withStore(async ({ store }) => {
    const counter = { lists: 0, gets: 0 };
    await runIngestion({
      store,
      adapter: arbitraryCheckpointAdapter({
        version: "gmail-readonly-receipts-cursor-v2",
        gmail_checkpoint_unix: BASE_UNIX,
        query_contract_fingerprint: "not-a-sha256",
        bootstrap_window_start_unix: BASE_UNIX - (7 * 86_400),
        bootstrap_window_end_unix: BASE_UNIX,
        coverage_claim: "gmail_query_scope_only",
        absence_claim_allowed: false,
        teams_absence_claim_allowed: false,
      }),
      config,
      logger,
      scope: SCOPE,
    });
    const adapter = createGmailReadonlyReceiptsAdapter({
      client: zeroClient(counter),
      account: ACCOUNT,
      store,
      now: () => (BASE_UNIX + 600) * 1000,
      maxPagesPerFamily: 1,
      rebootstrapQueryContract: true,
    });

    await assert.rejects(
      runIngestion({ store, adapter, config, logger, scope: SCOPE }),
      (error) => error?.code === "configuration_error",
    );
    assert.equal(counter.lists, 0);
    assert.equal(counter.gets, 0);
  });
});

test("explicit rebootstrap does not bypass unsupported cursor versions", async () => {
  await withStore(async ({ store }) => {
    const counter = { lists: 0, gets: 0 };
    const adapter = createGmailReadonlyReceiptsAdapter({
      client: zeroClient(counter),
      account: ACCOUNT,
      store,
      now: () => (BASE_UNIX + 600) * 1000,
      maxPagesPerFamily: 1,
      rebootstrapQueryContract: true,
    });
    await runIngestion({
      store,
      adapter: arbitraryCheckpointAdapter({
        version: "gmail-readonly-receipts-cursor-v1",
        gmail_checkpoint_unix: BASE_UNIX,
        query_contract_fingerprint: mismatchedFingerprint(adapter.queryContractFingerprint),
        bootstrap_window_start_unix: BASE_UNIX - (7 * 86_400),
        bootstrap_window_end_unix: BASE_UNIX,
        coverage_claim: "gmail_query_scope_only",
        absence_claim_allowed: false,
        teams_absence_claim_allowed: false,
      }),
      config,
      logger,
      scope: SCOPE,
    });

    await assert.rejects(
      runIngestion({ store, adapter, config, logger, scope: SCOPE }),
      (error) => error?.code === "gmail_checkpoint_contract_migration_required",
    );
    assert.equal(counter.lists, 0);
    assert.equal(counter.gets, 0);
  });
});


test("explicit rebootstrap rejects a future checkpoint timestamp before provider read", async () => {
  await withStore(async ({ store }) => {
    const counter = { lists: 0, gets: 0 };
    const adapter = createGmailReadonlyReceiptsAdapter({
      client: zeroClient(counter),
      account: ACCOUNT,
      store,
      now: () => (BASE_UNIX + 600) * 1000,
      maxPagesPerFamily: 1,
      rebootstrapQueryContract: true,
    });
    await runIngestion({
      store,
      adapter: arbitraryCheckpointAdapter({
        version: "gmail-readonly-receipts-cursor-v2",
        gmail_checkpoint_unix: BASE_UNIX + 1_200,
        query_contract_fingerprint: mismatchedFingerprint(adapter.queryContractFingerprint),
        bootstrap_window_start_unix: BASE_UNIX - (7 * 86_400),
        bootstrap_window_end_unix: BASE_UNIX,
        coverage_claim: "gmail_query_scope_only",
        absence_claim_allowed: false,
        teams_absence_claim_allowed: false,
      }),
      config,
      logger,
      scope: SCOPE,
    });

    await assert.rejects(
      runIngestion({ store, adapter, config, logger, scope: SCOPE }),
      (error) => error?.code === "configuration_error",
    );
    assert.equal(counter.lists, 0);
    assert.equal(counter.gets, 0);
  });
});


test("rebootstrap authorization does not alter a same-contract incremental poll", async () => {
  await withStore(async ({ store }) => {
    const first = createGmailReadonlyReceiptsAdapter({
      client: zeroClient(),
      account: ACCOUNT,
      store,
      now: () => BASE_UNIX * 1000,
      maxPagesPerFamily: 1,
    });
    await runIngestion({ store, adapter: first, config, logger, scope: SCOPE });
    const before = store.getCheckpoint({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE }).cursor;

    const counter = { lists: 0, gets: 0, queries: [] };
    const second = createGmailReadonlyReceiptsAdapter({
      client: zeroClient(counter),
      account: ACCOUNT,
      store,
      now: () => (BASE_UNIX + 600) * 1000,
      maxPagesPerFamily: 1,
      rebootstrapQueryContract: true,
    });
    await runIngestion({ store, adapter: second, config, logger, scope: SCOPE });

    assert.equal(counter.lists > 0, true);
    const incrementalStart = BASE_UNIX - 300;
    assert.equal(counter.queries.every((query) => query.includes(`after:${incrementalStart - 1}`)), true);
    const after = store.getCheckpoint({ sourceType: "gmail", sourceAccount: ACCOUNT, scope: SCOPE }).cursor;
    assert.equal(after.bootstrap_window_start_unix, before.bootstrap_window_start_unix);
    assert.equal(after.bootstrap_window_end_unix, before.bootstrap_window_end_unix);
    assert.equal(after.query_contract_fingerprint, before.query_contract_fingerprint);
  });
});
