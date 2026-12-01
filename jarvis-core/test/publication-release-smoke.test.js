// #191 offline release check for the published generation. Synthetic World State only: temp
// SQLite, temp publication roots, real owner CLI, real SDR-1 publisher, real MCP readers (live and
// published worker threads). No provider, no network, no Jarvis data.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { publicationDowngradeDifferences, runPublicationReleaseSmoke } from "../src/publication/publication-release-smoke.js";
import { PUBLICATION_CANONICAL_SCOPES } from "../src/publication/publication-store.js";
import { computeBindingSetId, publicationBindingFromConfig } from "../src/mcp/academic-refresh-config.js";
import { executeAcademicRefreshTool, runRequestWorker } from "../src/mcp/academic-refresh-server.js";
import { openStore } from "../src/store.js";

const OBSERVED = 1_800_000_000;
const NOW = OBSERVED + 60;
const MOODLE = "emokymai.vu.lt";
const GMAIL = "gmail.0123456789abcdef01234567";

function keepAlive(t) {
  const handle = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(handle));
}

function createWorldState(dbPath, observed = OBSERVED) {
  const observedAt = new Date(observed * 1_000).toISOString();
  const store = openStore(dbPath);
  try {
    for (const scope of PUBLICATION_CANONICAL_SCOPES.moodle.scopes) {
      const runId = `synthetic-${scope}`;
      store.startRun({
        id: runId, triggerName: "release-smoke-test", sourceType: "vu_moodle", sourceAccount: MOODLE,
        scope, operationMode: "read_only", startedAt: observedAt,
      });
      store.commitCompleteScope({
        runId, sourceType: "vu_moodle", sourceAccount: MOODLE, scope, observedAt, cursor: { complete: true }, events: [],
      });
      store.finishRun({ id: runId, status: "verified", finishedAt: observedAt, stats: { fixture: true } });
    }
  } finally {
    store.close();
  }
}

async function ingestGmail(dbPath, limited) {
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
      client, account: GMAIL, store, now: () => OBSERVED * 1_000, maxPagesPerFamily: 1, maxRawMessageBytes: 4_096,
    });
    await runIngestion({
      store, adapter, config: { operationMode: "read_only" }, logger: { info() {}, warn() {}, error() {} },
      scope: "academic_mail_receipts", now: () => new Date(OBSERVED * 1_000),
    });
  } finally {
    store.close();
  }
}

async function fixture(t, { gmail = false, observed = OBSERVED } = {}) {
  keepAlive(t);
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "jarvis-release-pub-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const copyPath = path.join(dir, "copy.sqlite");
  createWorldState(copyPath, observed);
  if (gmail) await ingestGmail(copyPath, 2);
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir);
  return { dir, copyPath, workDir };
}

const MOODLE_ONLY = Object.freeze({ moodleAccount: MOODLE, calendarMode: "disabled", calendarAccount: null, gmailMode: "disabled", gmailAccount: null });

test("#191 release smoke: Moodle only — restricted right after enable (downgrade only), lifted with later evidence, revoke refuses, nothing left", async (t) => {
  const { copyPath, workDir } = await fixture(t);
  const before = fs.readFileSync(copyPath);
  const result = await runPublicationReleaseSmoke({ copyPath, workDir, binding: MOODLE_ONLY, grantedSources: ["moodle"], nowUnix: NOW });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.liveKind, "academic_refresh:success");
  assert.equal(result.bindingSetIdMatches, true);
  assert.deepEqual(result.restrictionChecks, { initialResetConfirmed: true, grantedSourcesLifted: ["moodle"] });
  const [now, simulated] = result.passes;
  assert.equal(now.name, "enable_now");
  assert.equal(now.publication, "published");
  assert.deepEqual(now.restrictedSources, ["moodle"], "the copy's evidence predates the enable");
  assert.deepEqual(now.resetSourcesInAnswer, ["moodle"]);
  assert.equal(now.comparison.identical, false);
  assert.deepEqual(now.comparison.downgradedSources, ["moodle"]);
  assert.deepEqual(now.comparison.violations, []);
  assert.equal(simulated.name, "enable_before_evidence_simulated");
  assert.deepEqual(simulated.restrictedSources, []);
  assert.equal(simulated.comparison.identical, true, "a lifted source answers exactly like the live path");
  assert.deepEqual(result.revoke, { refusedWith: "publication_revoked" });
  assert.deepEqual(result.leftovers, { readersDrained: true, pins: [0, 0], staging: [0, 0] });
  assert.ok(fs.readFileSync(copyPath).equals(before), "the copy itself is never written");
  // the result is bounded: no World State content, only codes, ids, counts and booleans
  assert.ok(JSON.stringify(result).length < 4_000);
});

test("#191 release smoke: Gmail bound in the MCP but outside the SDR-1 grant; the Gmail assessment is only lowered", async (t) => {
  const { copyPath, workDir } = await fixture(t, { gmail: true });
  const binding = { ...MOODLE_ONLY, gmailMode: "bound", gmailAccount: GMAIL };
  const result = await runPublicationReleaseSmoke({ copyPath, workDir, binding, grantedSources: ["moodle"], nowUnix: NOW });
  assert.equal(result.ok, true, JSON.stringify(result));
  const [now, simulated] = result.passes;
  assert.deepEqual(now.restrictedSources, ["moodle", "gmail"]);
  assert.deepEqual(now.comparison.downgradedSources, ["moodle", "gmail"]);
  assert.deepEqual(simulated.restrictedSources, [], "a bound source outside the attempt is lifted by the copy's evidence");
  assert.equal(simulated.comparison.identical, true);
});

test("#191 release smoke: evidence in the same second as enable keeps the reset restriction", async (t) => {
  const { copyPath, workDir } = await fixture(t);
  const result = await runPublicationReleaseSmoke({
    copyPath, workDir, binding: MOODLE_ONLY, grantedSources: ["moodle"], nowUnix: OBSERVED,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.passes[0].restrictedSources, ["moodle"]);
  assert.deepEqual(result.passes[1].restrictedSources, []);
});

test("#191 release smoke: successful reads do not pass when no granted source lifts a restriction", async (t) => {
  const { copyPath, workDir } = await fixture(t, { observed: 999_999_900 });
  const result = await runPublicationReleaseSmoke({
    copyPath, workDir, binding: MOODLE_ONLY, grantedSources: ["moodle"], nowUnix: 1_000_000_060,
  });
  assert.equal(result.liveKind, "academic_refresh:success");
  assert.ok(result.passes.every((pass) => pass.publication === "published" && pass.comparison.violations.length === 0));
  assert.deepEqual(result.passes.map((pass) => pass.restrictedSources), [["moodle"], ["moodle"]]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.restrictionChecks, { initialResetConfirmed: true, grantedSourcesLifted: [] });
});

test("#191 release smoke: a grant outside the binding is refused before any copy; the check fails", async (t) => {
  const { copyPath, workDir } = await fixture(t);
  const result = await runPublicationReleaseSmoke({ copyPath, workDir, binding: MOODLE_ONLY, grantedSources: ["moodle", "calendar"], nowUnix: NOW });
  assert.equal(result.ok, false);
  assert.ok(result.passes.every((pass) => pass.begin.startsWith("refused:") && pass.publication === null), JSON.stringify(result.passes));
});

test("#191 release smoke: the work directory must be empty and the paths absolute", async (t) => {
  const { copyPath, workDir } = await fixture(t);
  fs.writeFileSync(path.join(workDir, "x"), "x");
  await assert.rejects(runPublicationReleaseSmoke({ copyPath, workDir, binding: MOODLE_ONLY, grantedSources: ["moodle"], nowUnix: NOW }));
  await assert.rejects(runPublicationReleaseSmoke({ copyPath: "copy.sqlite", workDir, binding: MOODLE_ONLY, grantedSources: ["moodle"], nowUnix: NOW }));
});

test("#191 release smoke: the comparison refuses anything but the overlay's downgrades", async (t) => {
  const { copyPath } = await fixture(t, { gmail: true });
  const config = {
    dbPath: copyPath, moodleAccount: MOODLE, calendarMode: "disabled", calendarAccount: null, gmailMode: "bound",
    gmailAccount: GMAIL, storeRole: "test", runningSha: "unknown", instanceId: "t",
  };
  config.bindingSetId = computeBindingSetId(publicationBindingFromConfig(config));
  const live = (await executeAcademicRefreshTool({
    args: {}, config, deadlineAtMs: Date.now() + 15_000, requestEvaluationUnix: NOW, workerRunner: runRequestWorker,
  })).structuredContent;
  assert.equal(live.academicRefresh.outcome, "success");
  assert.deepEqual(publicationDowngradeDifferences(live, live), { identical: true, downgradedSources: [], violations: [] });

  const variant = (mutate) => {
    const next = structuredClone(live);
    mutate(next);
    return publicationDowngradeDifferences(live, next).violations;
  };
  const moodle = (next) => next.academicRefresh.sources[0];
  // allowed: the overlay's own downgrade
  assert.deepEqual(variant((next) => {
    moodle(next).status = "stale_verified";
    moodle(next).freshnessState = "stale";
    moodle(next).limitations.push("publication_reset");
    next.academicRefresh.warnings.push({ sourceId: "moodle", code: "publication_reset" });
    next.academicRefresh.coverage.state = "partial";
    next.academicRefresh.coverage.freshVerifiedSources = next.academicRefresh.coverage.freshVerifiedSources.filter((id) => id !== "moodle");
    if (!next.academicRefresh.coverage.limitedSources.includes("moodle")) next.academicRefresh.coverage.limitedSources.unshift("moodle");
    next.gmailContentAssessment = { ...next.gmailContentAssessment, assessment: "unknown", limitedMessages: null };
  }), []);
  // refused: anything else
  assert.ok(variant((next) => { moodle(next).limitations.push("moodle_scope_stale"); }).includes("limitation_added_not_publication:moodle"));
  assert.ok(variant((next) => { moodle(next).lastVerifiedAtUnix += 1; }).includes("source_changed:moodle:lastVerifiedAtUnix"));
  assert.ok(variant((next) => { moodle(next).status = "refresh_failed"; }).includes("status_not_downgrade:moodle"));
  assert.ok(variant((next) => { next.academicRefresh.generatedAtUnix += 1; }).includes("core_changed:generatedAtUnix"));
  assert.ok(variant((next) => { next.academicRefresh.warnings.push({ sourceId: "moodle", code: "moodle_refresh_failed_synthetic" }); })
    .includes("warning_added_not_publication"));
  assert.ok(variant((next) => { next.gmailContentAssessment = { ...next.gmailContentAssessment, limitedMessages: 3 }; })
    .includes("gmail_assessment_not_downgrade"));
  assert.ok(variant((next) => { next.runtimeBoundary.storeRoleConfigured = "production"; }).includes("field_changed:runtimeBoundary"));
  const failed = structuredClone(live);
  failed.academicRefresh = { version: "academic-refresh-v2", outcome: "failed", failure: { code: "inconsistent_snapshot" } };
  assert.deepEqual(publicationDowngradeDifferences(live, failed).violations, ["published_not_success"]);
});

test("#191 release smoke CLI: scripts/release/smoke-publication.mjs runs on the copy and refuses unsafe arguments", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "release", "smoke-publication.mjs");
  // the CLI evaluates at the real clock: the synthetic evidence is an hour old
  const { dir, copyPath } = await fixture(t, { observed: Math.floor(Date.now() / 1_000) - 3_600 });
  const env = { ...process.env, JARVIS_OPERATION_MODE: "halt", JARVIS_ALLOW_NETWORK: "false" };
  const binding = ["--moodle-account", MOODLE, "--calendar-mode", "disabled", "--gmail-mode", "disabled", "--granted", "moodle"];
  const run = (args, runEnv = env) => {
    const child = spawnSync(process.execPath, [script, ...args], { env: runEnv, encoding: "utf8", timeout: 120_000 });
    const lines = child.stdout.trim().split(/\r?\n/);
    return { status: child.status, result: JSON.parse(lines[lines.length - 1]) };
  };

  const ok = run(["--copy", copyPath, "--work", path.join(dir, "publication"), ...binding]);
  assert.equal(ok.status, 0, JSON.stringify(ok.result));
  assert.equal(ok.result.ok, true);
  assert.deepEqual(ok.result.passes.map((pass) => pass.publication), ["published", "published"]);

  assert.deepEqual(run(["--copy", copyPath, "--work", path.join(dir, "publication"), ...binding]),
    { status: 1, result: { ok: false, code: "work_dir_exists" } });
  assert.deepEqual(run(["--copy", copyPath, "--work", path.join(dir, "nested", "publication"), ...binding]),
    { status: 1, result: { ok: false, code: "work_not_next_to_copy" } });
  assert.deepEqual(run(["--copy", copyPath, "--work", path.join(dir, "p2"), "--moodle-account", MOODLE, "--granted", "moodle"]),
    { status: 1, result: { ok: false, code: "invalid_arguments" } }, "the MCP's modes have no defaults");
  assert.deepEqual(run(["--copy", copyPath, "--work", path.join(dir, "p3"), ...binding], { ...env, JARVIS_ALLOW_NETWORK: "true" }),
    { status: 1, result: { ok: false, code: "requires_halt_offline" } });
  assert.equal(fs.existsSync(path.join(dir, "p3")), false);
});
