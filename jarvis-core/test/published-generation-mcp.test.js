// #181 integration: the real MCP request worker reading a published generation of a synthetic
// World State. Offline only: temp World State, temp publication root, real worker threads, real
// SQLite, the real pipe/abstract-socket lock. No provider, no network, no Jarvis data.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createAcademicRefreshHttpServer,
  createAcademicRefreshMcpApp,
  createPublishedRequestRunner,
  executeAcademicRefreshTool,
  runRequestWorker,
} from "../src/mcp/academic-refresh-server.js";
import { computeBindingSetId, publicationBindingFromConfig } from "../src/mcp/academic-refresh-config.js";
import { createPublicationCandidate } from "../src/publication/publication-candidate.js";
import {
  PUBLICATION_CANONICAL_SCOPES,
  commitPublicationAttempt,
  ownerEnablePublication,
  ownerResetPublication,
  ownerRevokePublication,
  publicationPaths,
  startPublicationAttempt,
} from "../src/publication/publication-store.js";
import { openStore } from "../src/store.js";

const OBSERVED = 1_800_000_000;
const EVALUATION = OBSERVED + 60;
const ACCOUNT = "emokymai.vu.lt";

function keepAlive(t) {
  const handle = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(handle));
}

function createWorldState(dbPath) {
  const observedAt = new Date(OBSERVED * 1_000).toISOString();
  const store = openStore(dbPath);
  try {
    for (const scope of PUBLICATION_CANONICAL_SCOPES.moodle.scopes) {
      const runId = `synthetic-${scope}`;
      store.startRun({
        id: runId, triggerName: "published-generation-test", sourceType: "vu_moodle", sourceAccount: ACCOUNT,
        scope, operationMode: "read_only", startedAt: observedAt,
      });
      store.commitCompleteScope({
        runId, sourceType: "vu_moodle", sourceAccount: ACCOUNT, scope, observedAt, cursor: { complete: true }, events: [],
      });
      store.finishRun({ id: runId, status: "verified", finishedAt: observedAt, stats: { fixture: true } });
    }
  } finally {
    store.close();
  }
}

function baseConfig(dbPath, overrides = {}) {
  const config = {
    dbPath,
    moodleAccount: ACCOUNT,
    calendarMode: "disabled",
    calendarAccount: null,
    gmailMode: "disabled",
    gmailAccount: null,
    mcpKey: "k".repeat(32),
    allowedHosts: ["127.0.0.1", "localhost"],
    port: 3100,
    storeRole: "test",
    runningSha: "unknown",
    instanceId: "test",
    readSource: "live_world_state",
    publicationRoot: null,
    horizonDays: 14,
    ...overrides,
  };
  config.bindingSetId = computeBindingSetId(publicationBindingFromConfig(config));
  return Object.freeze(config);
}

async function publish(root, dbPath, config, { at = OBSERVED + 10, sources = { moodle: "verified" }, copy = true } = {}) {
  const identity = await startPublicationAttempt(root, { boundSources: Object.keys(sources), nowUnix: at });
  const candidate = copy ? await createPublicationCandidate({ root, dbPath, binding: identity.binding }) : null;
  return commitPublicationAttempt(root, identity, { outcome: copy ? "completed" : "stopped", sources, candidate, nowUnix: at + 1 });
}

async function setup(t) {
  keepAlive(t);
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "jarvis-pub-mcp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "world-state.sqlite");
  createWorldState(dbPath);
  const root = path.join(dir, "published");
  fs.mkdirSync(root);
  const live = baseConfig(dbPath);
  const published = baseConfig(dbPath, { readSource: "published_generation", publicationRoot: root });
  await ownerEnablePublication(root, { binding: publicationBindingFromConfig(published), nowUnix: OBSERVED - 1_000 });
  const committed = await publish(root, dbPath, published);
  assert.equal(committed.publication, "published");
  assert.equal(committed.restrictedSources.length, 0, "every canonical Moodle scope verified after the enable");
  return { dir, dbPath, root, live, published };
}

function call(config, runner, { signal, testLifecycleControl = null, evaluation = EVALUATION } = {}) {
  const workerRunner = testLifecycleControl
    ? (args) => runner({ ...args, testLifecycleControl })
    : runner;
  return executeAcademicRefreshTool({
    args: {},
    config,
    deadlineAtMs: Date.now() + 15_000,
    requestEvaluationUnix: evaluation,
    signal,
    workerRunner,
  });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

function failureCode(result) {
  return result.structuredContent.kind === "adapter_failure" ? result.structuredContent.failure.domainCode : "not_a_failure";
}

test("#181 MCP: the standard summary request on a published copy equals the live path on the same World State", async (t) => {
  const { live, published, root } = await setup(t);
  const runner = createPublishedRequestRunner();
  const liveResult = await call(live, runRequestWorker);
  const publishedResult = await call(published, runner);
  assert.equal(liveResult.structuredContent.kind, "academic_refresh");
  assert.equal(liveResult.structuredContent.academicRefresh.outcome, "success");
  assert.deepEqual(publishedResult.structuredContent, liveResult.structuredContent);
  assert.equal(publishedResult.content[0].text, liveResult.content[0].text);
  await settle();
  assert.equal(runner.pool.used, 0);
  assert.deepEqual(fs.readdirSync(publicationPaths(root).pins), []);
});

test("#181 MCP: the HTTP tools/call path serves the published copy through the standard app", async (t) => {
  const { published } = await setup(t);
  // The synthetic World State is observed at OBSERVED; evaluate the request just after it.
  const offsetMs = EVALUATION * 1_000 - Date.now();
  const app = createAcademicRefreshMcpApp({ config: published, nowMs: () => Date.now() + offsetMs });
  const server = createAcademicRefreshHttpServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const body = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "jarvis_academic_refresh", arguments: {} } });
  const response = await new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port, method: "POST", path: "/mcp",
      headers: {
        Host: `localhost:${port}`,
        Authorization: `Bearer ${published.mcpKey}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
        "Content-Length": Buffer.byteLength(body),
      },
    }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, data }));
    });
    req.on("error", reject);
    req.end(body);
  });
  assert.equal(response.status, 200);
  const payload = JSON.parse(response.data);
  assert.equal(payload.result.structuredContent.kind, "academic_refresh", JSON.stringify(payload.result.structuredContent.failure));
  assert.equal(payload.result.structuredContent.academicRefresh.outcome, "success");
  await settle();
  assert.equal(app.locals.academicRefreshPublishedReader.snapshot().used, 0);
});

test("#181 MCP: a restriction is applied only as a downgrade, in the structured object and in its text", async (t) => {
  const { dbPath, root, live, published } = await setup(t);
  await publish(root, dbPath, published, { at: OBSERVED + 20, sources: { moodle: "failed" }, copy: false });
  const runner = createPublishedRequestRunner();
  for (const evaluation of [EVALUATION, OBSERVED + 40 * 86_400]) {
    const liveSource = (await call(live, runRequestWorker, { evaluation })).structuredContent.academicRefresh.sources[0];
    const result = await call(published, runner, { evaluation });
    const refresh = result.structuredContent.academicRefresh;
    const moodle = refresh.sources[0];
    assert.equal(moodle.status, liveSource.status === "fresh_verified" ? "stale_verified" : liveSource.status);
    assert.equal(moodle.freshnessState, liveSource.freshnessState === "fresh" ? "stale" : liveSource.freshnessState,
      "expired / unknown are never upgraded");
    assert.equal(moodle.lastVerifiedAtUnix, liveSource.lastVerifiedAtUnix);
    assert.equal(moodle.absenceClaimAllowed, false);
    assert.ok(moodle.limitations.includes("publication_refresh_failed"));
    assert.notEqual(refresh.coverage.state, "complete");
    assert.equal(refresh.coverage.globalAbsenceClaimAllowed, false);
    assert.ok(!refresh.coverage.freshVerifiedSources.includes("moodle"));
    assert.ok(refresh.coverage.limitedSources.includes("moodle"));
    assert.ok(refresh.warnings.some((warning) => warning.sourceId === "moodle" && warning.code === "publication_refresh_failed"));
    const text = result.content[0].text;
    assert.ok(text.includes("\"publication_refresh_failed\""));
    assert.ok(text.includes("\"globalAbsenceClaimAllowed\":false"));
    assert.ok(!text.includes("\"absenceClaimAllowed\":true"));
  }
});

test("#181 MCP: revocation before the pin refuses; after the pin the admitted copy completes and the next request is refused", async (t) => {
  const { root, published } = await setup(t);
  const runner = createPublishedRequestRunner();
  const control = { stateBuffer: new SharedArrayBuffer(8), blockAfterStoreOpen: true };
  const state = new Int32Array(control.stateBuffer);
  const inFlight = call(published, runner, { testLifecycleControl: control });
  const started = Date.now();
  while (Atomics.load(state, 0) !== 1) {
    assert.ok(Date.now() - started < 10_000, "the reader reached its pin");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(fs.readdirSync(publicationPaths(root).pins).length, 1);
  await ownerRevokePublication(root, { nowUnix: OBSERVED + 100 });
  Atomics.store(state, 1, 1);
  Atomics.notify(state, 1);
  const completed = await inFlight;
  assert.equal(completed.structuredContent.kind, "academic_refresh", "the pinned copy is read to the end");
  const refused = await call(published, runner);
  assert.equal(failureCode(refused), "publication_revoked");
  await settle();
  assert.equal(runner.pool.used, 0);
  assert.deepEqual(fs.readdirSync(publicationPaths(root).pins), []);
});

test("#181 MCP: cancellation after the pin terminates the worker; the next request cleans the pin by its exact path", async (t) => {
  const { root, published } = await setup(t);
  const runner = createPublishedRequestRunner();
  const control = { stateBuffer: new SharedArrayBuffer(8), blockAfterStoreOpen: true };
  const state = new Int32Array(control.stateBuffer);
  const controller = new AbortController();
  const inFlight = call(published, runner, { testLifecycleControl: control, signal: controller.signal });
  const started = Date.now();
  while (Atomics.load(state, 0) !== 1) {
    assert.ok(Date.now() - started < 10_000);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  controller.abort();
  const cancelled = await inFlight;
  assert.equal(cancelled.structuredContent.failure.code, "request_deadline_exceeded");
  await settle();
  assert.equal(runner.pool.snapshot().pendingCleanup, 1);
  assert.equal(fs.readdirSync(publicationPaths(root).pins).length, 1, "the pin stays until an exact cleanup");
  const next = await call(published, runner);
  assert.equal(next.structuredContent.kind, "academic_refresh");
  await settle();
  assert.equal(runner.pool.used, 0);
  assert.deepEqual(fs.readdirSync(publicationPaths(root).pins), []);
});

test("#181 MCP: published mode never falls back to the live database", async (t) => {
  const { dir, dbPath, root, published } = await setup(t);
  const runner = createPublishedRequestRunner();
  const p = publicationPaths(root);
  const name = fs.readdirSync(p.generations)[0];
  const file = path.join(p.generations, name);

  // not enabled: a different, empty root while the live database stays valid
  const empty = path.join(dir, "empty-root");
  fs.mkdirSync(empty);
  const unconfigured = baseConfig(dbPath, { readSource: "published_generation", publicationRoot: empty });
  assert.equal(failureCode(await call(unconfigured, runner)), "publication_not_enabled");

  // binding mismatch
  const otherBinding = baseConfig(dbPath, { readSource: "published_generation", publicationRoot: root, moodleAccount: "other.account" });
  assert.equal(failureCode(await call(otherBinding, runner)), "publication_binding_mismatch");

  // unsupported sidecar
  fs.writeFileSync(`${file}-journal`, "x");
  assert.equal(failureCode(await call(published, runner)), "generation_sidecar_present");
  fs.rmSync(`${file}-journal`);

  // checksum mismatch (same size)
  const original = fs.readFileSync(file);
  const changed = Buffer.from(original);
  changed[changed.length - 1] ^= 0xff;
  fs.writeFileSync(file, changed);
  assert.equal(failureCode(await call(published, runner)), "generation_checksum_mismatch");
  fs.writeFileSync(file, original);

  // missing file: one retry with the same request id, then a bounded failure
  fs.renameSync(file, `${file}.moved`);
  assert.equal(failureCode(await call(published, runner)), "generation_missing");
  fs.renameSync(`${file}.moved`, file);

  // reset: no admitted generation -> unknown, not the live data
  await ownerResetPublication(root, { nowUnix: OBSERVED + 500 });
  assert.equal(failureCode(await call(published, runner)), "publication_generation_unavailable");
  await settle();
  assert.equal(runner.pool.used, 0);
  assert.deepEqual(fs.readdirSync(p.pins), []);
});

// ------------------------------------------------------------------ #193 review 03: Gmail bound end to end

const GMAIL_ACCOUNT = "gmail.0123456789abcdef01234567";

async function ingestGmail(dbPath, { limited }) {
  const { createGmailReadonlyReceiptsAdapter } = await import("../src/adapters/gmail-readonly-receipts.js");
  const { runIngestion } = await import("../src/ingest.js");
  const internalDate = String((OBSERVED - 600) * 1_000);
  const message = (id, bodyBytes) => ({
    id, threadId: `thread-${id}`, internalDate, sizeEstimate: bodyBytes,
    payload: {
      mimeType: "text/plain", filename: "",
      headers: [{ name: "Subject", value: `Subject ${id}` }, { name: "From", value: "sender@vu-lt.example.test" }],
      body: { size: bodyBytes, data: Buffer.alloc(bodyBytes, 0x41).toString("base64url") },
    },
  });
  const ids = ["normal", ...Array.from({ length: limited }, (_, index) => `big-${index}`)];
  const client = {
    async listMessages({ q }) {
      return { messages: q.includes("from:vu.lt") ? ids.map((id) => ({ id, threadId: `thread-${id}` })) : [] };
    },
    async getMessage({ id }) { return message(id, id === "normal" ? 64 : 5_000); },
  };
  const store = openStore(dbPath);
  try {
    const adapter = createGmailReadonlyReceiptsAdapter({
      client, account: GMAIL_ACCOUNT, store, now: () => OBSERVED * 1_000, maxPagesPerFamily: 1, maxRawMessageBytes: 4_096,
    });
    await runIngestion({
      store, adapter, config: { operationMode: "read_only" }, logger: { info() {}, warn() {}, error() {} },
      scope: "academic_mail_receipts", now: () => new Date(OBSERVED * 1_000),
    });
  } finally {
    store.close();
  }
}

test("#193 r3: Gmail bound end to end; live and published carry limited/2, a Gmail restriction downgrades it to unknown/null", async (t) => {
  keepAlive(t);
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "jarvis-pub-gmail-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "world-state.sqlite");
  createWorldState(dbPath);
  await ingestGmail(dbPath, { limited: 2 });
  const root = path.join(dir, "published");
  fs.mkdirSync(root);
  const gmail = { gmailMode: "bound", gmailAccount: GMAIL_ACCOUNT };
  const live = baseConfig(dbPath, gmail);
  const published = baseConfig(dbPath, { ...gmail, readSource: "published_generation", publicationRoot: root });
  await ownerEnablePublication(root, { binding: publicationBindingFromConfig(published), nowUnix: OBSERVED - 1_000 });
  const committed = await publish(root, dbPath, published, { sources: { moodle: "verified", gmail: "verified" } });
  assert.equal(committed.restrictedSources.length, 0);
  const runner = createPublishedRequestRunner();
  const assessment = (result) => {
    const block = result.structuredContent.gmailContentAssessment;
    return [block.assessment, block.limitedMessages];
  };

  const liveResult = await call(live, runRequestWorker);
  assert.equal(liveResult.structuredContent.academicRefresh.outcome, "success");
  assert.deepEqual(assessment(liveResult), ["limited", 2]);
  const publishedResult = await call(published, runner);
  assert.deepEqual(publishedResult.structuredContent, liveResult.structuredContent);
  assert.deepEqual(assessment(publishedResult), ["limited", 2]);

  // a failed Gmail refresh restricts Gmail in the next publication attempt (no new copy)
  await publish(root, dbPath, published, { at: OBSERVED + 20, sources: { moodle: "verified", gmail: "failed" }, copy: false });
  const restricted = await call(published, runner);
  assert.equal(restricted.isError, false);
  assert.deepEqual(assessment(restricted), ["unknown", null]);
  const gmailSource = restricted.structuredContent.academicRefresh.sources.find((source) => source.sourceId === "gmail");
  assert.equal(gmailSource.status, "stale_verified");
  assert.equal(gmailSource.freshnessState, "stale");
  assert.ok(gmailSource.limitations.includes("publication_refresh_failed"));
  const parsed = JSON.parse(restricted.content[0].text);
  assert.deepEqual(parsed.gmailContentAssessment, restricted.structuredContent.gmailContentAssessment);
  assert.ok(!restricted.content[0].text.includes("\"limitedMessages\":2"));
  await settle();
  assert.equal(runner.pool.used, 0);
  assert.deepEqual(fs.readdirSync(publicationPaths(root).pins), []);
});
