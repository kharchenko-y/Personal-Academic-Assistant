// #181 SDR-1 entry: publication of a verified self-contained generation after the real SDR-1
// post-run checks, on a synthetic World State. Offline; provider operations are stubs.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  SDR1_FILES,
  SDR1_GRANT_SCOPE,
  SDR1_GRANT_VERSION,
  runSdr1SupervisedRefresh,
  sdr1ExitCode,
} from "../src/academic/sdr1-supervised-refresh.js";
import { ACADEMIC_FRESHNESS_POLICY } from "../src/freshness.js";
import { createSdr1Publisher } from "../src/academic/sdr1-publication.js";
import { createPublicationCandidate, ownerClearStaging } from "../src/publication/publication-candidate.js";
import {
  PUBLICATION_LIMITS,
  PublicationError,
  commitPublicationAttempt,
  ownerEnablePublication,
  ownerResetPublication,
  ownerRevokePublication,
  publicationPaths,
  readPublicationPair,
  sha256File,
  startPublicationAttempt,
  withPublicationLock,
} from "../src/publication/publication-store.js";
import { verifyReplay } from "../src/replay.js";
import { openStore } from "../src/store.js";
import { acquireWorldStateWriteLease } from "../src/world-state-access-ownership.js";
import { computeWorldStateDurableFingerprint } from "../src/world-state-durable-fingerprint.js";

const OBSERVED = 1_800_000_000;
const START = OBSERVED + 2 * 86_400; // every Moodle scope is due
const ACCOUNT = "emokymai.vu.lt";
// The fixture is derived from what the standard plan schedules (the freshness policy), not from
// the publication's own scope list.
const SCHEDULED_MOODLE_SCOPES = Object.freeze(Object.values(ACADEMIC_FRESHNESS_POLICY.sources).map((entry) => entry.scope));
const BINDING = Object.freeze({
  moodle: { mode: "bound", account: ACCOUNT },
  calendar: { mode: "disabled", account: null },
  gmail: { mode: "disabled", account: null },
});

function createFixture(t, { omitScope = null, grantSources = ["moodle"] } = {}) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "jarvis-sdr1-pub-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir);
  const dbPath = path.join(dir, "world-state.sqlite");
  const observedAt = new Date(OBSERVED * 1_000).toISOString();
  const store = openStore(dbPath);
  try {
    for (const scope of SCHEDULED_MOODLE_SCOPES.filter((entry) => entry !== omitScope)) {
      const runId = `synthetic-${scope}`;
      store.startRun({ id: runId, triggerName: "sdr1-publication-test", sourceType: "vu_moodle", sourceAccount: ACCOUNT,
        scope, operationMode: "read_only", startedAt: observedAt });
      store.commitCompleteScope({ runId, sourceType: "vu_moodle", sourceAccount: ACCOUNT, scope, observedAt,
        cursor: { complete: true }, events: [] });
      store.finishRun({ id: runId, status: "verified", finishedAt: observedAt, stats: { fixture: true } });
    }
  } finally {
    store.close();
  }
  const grantPath = path.join(stateDir, "grant.json");
  fs.writeFileSync(grantPath, JSON.stringify({
    version: SDR1_GRANT_VERSION,
    scope: SDR1_GRANT_SCOPE,
    allowedSources: grantSources,
    issuedAt: new Date((START - 3_600) * 1_000).toISOString(),
    expiresAt: new Date((START + 20 * 86_400) * 1_000).toISOString(),
  }));
  const root = path.join(dir, "published");
  fs.mkdirSync(root);
  let now = START;
  return {
    dir, stateDir, dbPath, grantPath, root,
    nextRun() { now += 3_600; return now; },
    get now() { return now; },
  };
}

function run(fixture, {
  moodle = "verified", publisher = undefined, publisherOptions = {}, preflight = null, account = ACCOUNT, calls = null,
} = {}) {
  const at = fixture.nextRun();
  const counted = calls ?? { accounts: 0, preflights: 0, operations: 0, provider: 0 };
  return runSdr1SupervisedRefresh({
    stateDir: fixture.stateDir,
    grantPath: fixture.grantPath,
    dbPath: fixture.dbPath,
    nowUnix: () => at,
    publicationMaxWaitMs: 0,
    resolveAccount: async (source) => {
      counted.accounts += 1;
      return source === "moodle" ? account : "default";
    },
    preflights: {
      moodle: async (input) => {
        counted.preflights += 1;
        if (preflight) await preflight(input);
      },
    },
    createOperations: async () => {
      counted.operations += 1;
      return {
        operations: {
          moodle: async ({ dbPath }) => {
            counted.provider += 1;
            return moodle === "verified"
              ? { status: "verified_in_place", nextReplayDigest: verifyReplay(dbPath).actualDigest }
              : { status: "failed" };
          },
        },
      };
    },
    publisher: publisher === undefined
      ? createSdr1Publisher({ root: fixture.root, dbPath: fixture.dbPath, lockWaitMs: 500, ...publisherOptions })
      : publisher,
  });
}

async function manifestOf(root) {
  return withPublicationLock(root, { deadlineAt: Date.now() + 2_000 }, () => readPublicationPair(root).manifest);
}

test("#181 SDR-1: a completed run publishes a self-contained copy equal to the verified source", async (t) => {
  const fixture = createFixture(t);
  await ownerEnablePublication(fixture.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
  const receipt = await run(fixture);
  assert.equal(receipt.status, "completed");
  assert.deepEqual(receipt.postRunCheck, { ok: true, ownershipReleased: true, replayMatched: true });
  assert.equal(receipt.publication.status, "published");
  assert.equal(receipt.publication.generationChanged, true);
  assert.deepEqual(receipt.publication.restrictedSources, [], "every canonical scope verified after the enable");
  assert.equal(sdr1ExitCode(receipt), 0);

  const manifest = await manifestOf(fixture.root);
  const file = path.join(publicationPaths(fixture.root).generations, manifest.generation.name);
  for (const suffix of ["-journal", "-wal", "-shm"]) assert.equal(fs.existsSync(file + suffix), false);
  const header = Buffer.alloc(20);
  const fd = fs.openSync(file, "r");
  try { fs.readSync(fd, header, 0, 20, 0); } finally { fs.closeSync(fd); }
  assert.deepEqual([header[18], header[19]], [1, 1], "rollback-journal file format, not WAL");
  assert.equal(sha256File(file).sha256, manifest.generation.fileSha256);
  assert.equal(fs.statSync(file).size, manifest.generation.sizeBytes);
  const sourceFingerprint = computeWorldStateDurableFingerprint(fixture.dbPath);
  assert.equal(manifest.generation.durableFingerprint, sourceFingerprint);
  // verify a byte copy, so the published file itself gains no access area or sidecar
  const probe = path.join(fixture.dir, "probe.sqlite");
  fs.copyFileSync(file, probe);
  assert.equal(computeWorldStateDurableFingerprint(probe), sourceFingerprint);
  assert.equal(verifyReplay(probe).matched, true);
  const db = new DatabaseSync(probe, { readOnly: true });
  try { assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok"); } finally { db.close(); }
  assert.deepEqual(fs.readdirSync(publicationPaths(fixture.root).staging), []);
});

test("#181 SDR-1: a busy publication lock at start stops before any source contact; the admitted generation stays", async (t) => {
  const fixture = createFixture(t);
  await ownerEnablePublication(fixture.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
  await run(fixture);
  const before = await manifestOf(fixture.root);
  let release;
  const held = withPublicationLock(fixture.root, { deadlineAt: Date.now() + 10_000 }, () => new Promise((resolve) => { release = resolve; }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const calls = { accounts: 0, preflights: 0, operations: 0, provider: 0 };
  const receipt = await run(fixture, { publisherOptions: { lockWaitMs: 100 }, calls });
  release();
  await held;
  assert.equal(receipt.status, "stopped");
  assert.equal(receipt.stopReason, "publication_start_deferred");
  assert.deepEqual(calls, { accounts: 0, preflights: 0, operations: 0, provider: 0 }, "no source is contacted without a recorded attempt");
  assert.equal(receipt.publication.status, "deferred");
  assert.equal(receipt.publication.code, "publication_lock_contended");
  assert.ok(receipt.warnings.includes("publication_deferred"));
  const after = await manifestOf(fixture.root);
  assert.deepEqual(after.generation, before.generation);
  assert.deepEqual(after.attempt, before.attempt);
  assert.ok(fs.existsSync(path.join(publicationPaths(fixture.root).generations, before.generation.name)));
});

test("#181 SDR-1: a busy World State write slot defers the copy; verified sources are marked not applied", async (t) => {
  const fixture = createFixture(t);
  await ownerEnablePublication(fixture.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
  await run(fixture);
  const before = await manifestOf(fixture.root);
  const receipt = await run(fixture, {
    publisherOptions: {
      createCandidate: async (args) => {
        const lease = acquireWorldStateWriteLease(fixture.dbPath);
        try { return await createPublicationCandidate(args); } finally { lease.release(); }
      },
    },
  });
  assert.equal(receipt.publication.status, "deferred");
  assert.equal(receipt.publication.code, "publication_write_slot_busy");
  assert.deepEqual(receipt.publication.restrictedSources, ["moodle"]);
  const after = await manifestOf(fixture.root);
  assert.deepEqual(after.generation, before.generation);
  assert.equal(after.sourceState.moodle.restriction.reason, "publication_not_applied");
  assert.equal(after.attempt.publication, "not_attempted");
  assert.deepEqual(fs.readdirSync(publicationPaths(fixture.root).staging), []);
});

test("#181 SDR-1: a failed candidate keeps the previous generation and reports a bounded status", async (t) => {
  const fixture = createFixture(t);
  await ownerEnablePublication(fixture.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
  await run(fixture);
  const before = await manifestOf(fixture.root);
  const receipt = await run(fixture, {
    publisherOptions: { createCandidate: async () => { throw new PublicationError("generation_replay_mismatch"); } },
  });
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.publication.status, "failed");
  assert.equal(receipt.publication.code, "generation_replay_mismatch");
  assert.equal(sdr1ExitCode(receipt), 0, "publication never fails the refresh run");
  const after = await manifestOf(fixture.root);
  assert.deepEqual(after.generation, before.generation);
  assert.ok(fs.existsSync(path.join(publicationPaths(fixture.root).generations, before.generation.name)));
});

test("#181 SDR-1: a provider failure (stub) stops the run and restricts the source without lifting on old data", async (t) => {
  const fixture = createFixture(t);
  await ownerEnablePublication(fixture.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
  await run(fixture);
  const receipt = await run(fixture, { moodle: "failed" });
  assert.equal(receipt.status, "stopped");
  assert.deepEqual(receipt.postRunCheck, { ok: true, ownershipReleased: true, replayMatched: true });
  assert.ok(["published", "unchanged"].includes(receipt.publication.status));
  assert.deepEqual(receipt.publication.restrictedSources, ["moodle"]);
  const manifest = await manifestOf(fixture.root);
  assert.equal(manifest.sourceState.moodle.restriction.reason, "refresh_failed");
  assert.equal(manifest.attempt.outcome, "stopped");
  assert.equal(manifest.attempt.sources.moodle, "failed");
  // a later verified run without new commits does not lift it: the copy's checks predate the failure
  const again = await run(fixture);
  assert.deepEqual(again.publication.restrictedSources, ["moodle"]);
});

test("#181 SDR-1: an interrupted owner reset stops the run before any source contact; a repeated reset recovers", async (t) => {
  const fixture = createFixture(t);
  await ownerEnablePublication(fixture.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
  await run(fixture);
  await assert.rejects(ownerResetPublication(fixture.root, { nowUnix: fixture.now, faults: { throwAt: "after_authorization" } }),
    { code: "publication_fault_injected" });
  const calls = { accounts: 0, preflights: 0, operations: 0, provider: 0 };
  const refused = await run(fixture, { calls });
  assert.equal(refused.status, "stopped");
  assert.equal(refused.stopReason, "publication_start_refused");
  assert.deepEqual(calls, { accounts: 0, preflights: 0, operations: 0, provider: 0 });
  assert.equal(refused.publication.status, "refused");
  assert.equal(refused.publication.code, "publication_epoch_mismatch");
  await ownerResetPublication(fixture.root, { nowUnix: fixture.now });
  const recovered = await run(fixture);
  assert.equal(recovered.publication.status, "published");
  assert.deepEqual(recovered.publication.restrictedSources, ["moodle"], "old checks copied after a reset do not lift publication_reset");
  const manifest = await manifestOf(fixture.root);
  assert.equal(manifest.epoch, 3);
  assert.equal(manifest.sourceState.moodle.restriction.reason, "publication_reset");
});

test("#181 SDR-1: revoked publication stops before any source contact; the default run has no publication at all", async (t) => {
  const fixture = createFixture(t);
  await ownerEnablePublication(fixture.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
  await ownerRevokePublication(fixture.root, { nowUnix: OBSERVED });
  const calls = { accounts: 0, preflights: 0, operations: 0, provider: 0 };
  const revoked = await run(fixture, { calls });
  assert.equal(revoked.status, "stopped");
  assert.deepEqual(calls, { accounts: 0, preflights: 0, operations: 0, provider: 0 });
  assert.equal(revoked.publication.status, "refused");
  assert.equal(revoked.publication.code, "publication_revoked");
  assert.deepEqual(fs.readdirSync(publicationPaths(fixture.root).generations), []);
  const plain = await run(fixture, { publisher: null });
  assert.equal(plain.status, "completed");
  assert.equal(plain.publication, null);
});

// ------------------------------------------------------------------ REV7 review regressions

test("#181 REV7 P1-1: the attempt is recorded before the preflight; a sole preflight failure closes it as excluded_error", async (t) => {
  const fixture = createFixture(t);
  await ownerEnablePublication(fixture.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
  await run(fixture);
  const calls = { accounts: 0, preflights: 0, operations: 0, provider: 0 };
  let seenByPreflight = null;
  const receipt = await run(fixture, {
    calls,
    preflight: async () => {
      seenByPreflight = (await manifestOf(fixture.root)).attempt;
      throw Object.assign(new Error("synthetic preflight refusal"), { code: "synthetic_preflight_failed" });
    },
  });
  assert.equal(seenByPreflight.outcome, "started", "the preflight runs only after the attempt is recorded");
  assert.equal(receipt.status, "stopped");
  assert.equal(calls.operations, 0);
  assert.equal(calls.provider, 0);
  const manifest = await manifestOf(fixture.root);
  assert.equal(manifest.attempt.outcome, "stopped");
  assert.equal(manifest.attempt.sources.moodle, "excluded_error");
  assert.equal(manifest.sourceState.moodle.restriction.reason, "refresh_failed");
  assert.deepEqual(Object.keys(manifest.sourceState.moodle.restriction.scopes).sort(), [...SCHEDULED_MOODLE_SCOPES].sort(),
    "the restriction covers exactly the scopes the plan had due");
  assert.deepEqual(receipt.publication.restrictedSources, ["moodle"]);
});

test("#181 REV7 P1-1: a writer running under another account binding closes the attempt before any provider call", async (t) => {
  const fixture = createFixture(t);
  await ownerEnablePublication(fixture.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
  const calls = { accounts: 0, preflights: 0, operations: 0, provider: 0 };
  const receipt = await run(fixture, { calls, account: "other.example" });
  assert.equal(receipt.status, "stopped");
  assert.equal(receipt.stopReason, "publication_binding_mismatch");
  assert.equal(calls.accounts, 1);
  assert.deepEqual([calls.preflights, calls.operations, calls.provider], [0, 0, 0]);
  const manifest = await manifestOf(fixture.root);
  assert.equal(manifest.attempt.outcome, "stopped");
  assert.equal(manifest.attempt.sources.moodle, "blocked");
  assert.equal(manifest.generation, null);
});

test("#181 REV7 P1-1: a recovery latch is recorded as an observation; later starts are refused until the owner reset", async (t) => {
  const fixture = createFixture(t);
  await ownerEnablePublication(fixture.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
  await run(fixture);
  const before = await manifestOf(fixture.root);
  const latch = path.join(fixture.stateDir, SDR1_FILES.recoveryLatch);
  fs.writeFileSync(latch, JSON.stringify({ synthetic: true }));
  const calls = { accounts: 0, preflights: 0, operations: 0, provider: 0 };
  const blocked = await run(fixture, { calls });
  assert.equal(blocked.status, "blocked_recovery_required");
  assert.equal(blocked.publication.status, "recovery_observed");
  assert.deepEqual(calls, { accounts: 0, preflights: 0, operations: 0, provider: 0 });
  const observed = await manifestOf(fixture.root);
  assert.notEqual(observed.operational.writerRecoveryRequiredSinceUnix, null);
  assert.deepEqual(observed.attempt, before.attempt, "no sequence number is issued");
  fs.rmSync(latch); // SDR-1 recovered by the owner, publication not yet reset
  const refused = await run(fixture, { calls });
  assert.equal(refused.status, "stopped");
  assert.equal(refused.publication.code, "publication_writer_recovery_required");
  assert.deepEqual(calls, { accounts: 0, preflights: 0, operations: 0, provider: 0 });
  await ownerResetPublication(fixture.root, { nowUnix: fixture.now });
  const recovered = await run(fixture, { calls });
  assert.equal(recovered.publication.status, "published");
});

test("#181 REV7 P1-2: after enable, a copy with every scheduled scope lifts the reset; a missing one keeps exactly it", async (t) => {
  const complete = createFixture(t);
  await ownerEnablePublication(complete.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
  const ok = await run(complete);
  assert.equal(ok.publication.status, "published");
  assert.deepEqual(ok.publication.restrictedSources, [], "grades are not part of the scheduled set");
  assert.equal((await manifestOf(complete.root)).sourceState.moodle.restriction, null);

  const missing = createFixture(t, { omitScope: "recent_announcements" });
  await ownerEnablePublication(missing.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
  const kept = await run(missing);
  assert.equal(kept.publication.status, "published");
  assert.deepEqual(kept.publication.restrictedSources, ["moodle"]);
  const restriction = (await manifestOf(missing.root)).sourceState.moodle.restriction;
  assert.equal(restriction.reason, "publication_reset");
  assert.deepEqual(Object.keys(restriction.scopes), ["recent_announcements"]);
});

test("#181 REV7 P1-3: preparing a second candidate never removes a finished one that still awaits commit", async (t) => {
  const fixture = createFixture(t);
  await ownerEnablePublication(fixture.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
  const identity = await startPublicationAttempt(fixture.root, { boundSources: ["moodle"], nowUnix: START });
  const first = await createPublicationCandidate({ root: fixture.root, dbPath: fixture.dbPath, binding: BINDING });
  const second = await createPublicationCandidate({ root: fixture.root, dbPath: fixture.dbPath, binding: BINDING });
  assert.ok(fs.existsSync(first.stagingPath), "A stays private to its owner");
  assert.ok(fs.existsSync(second.stagingPath));
  const committed = await commitPublicationAttempt(fixture.root, identity, {
    outcome: "completed", sources: { moodle: "verified" }, candidate: first, nowUnix: START + 1,
  });
  assert.equal(committed.publication, "published");
  // the orphan B is removed only by the owner, with publication revoked and publishers stopped
  await assert.rejects(ownerClearStaging(fixture.root, { publishersStopped: true }), { code: "publication_staging_cleanup_requires_revoked" });
  await ownerRevokePublication(fixture.root, { nowUnix: START + 2 });
  await assert.rejects(ownerClearStaging(fixture.root), { code: "publication_publishers_not_confirmed_stopped" });
  assert.deepEqual(await ownerClearStaging(fixture.root, { publishersStopped: true }), { removed: 2, failed: 0, complete: true }, "the orphan candidate and its reservation");
  assert.equal(fs.existsSync(second.stagingPath), false);
});

test("#181 REV7: a source above the supported size or the root budget is refused before any staging file", async (t) => {
  const fixture = createFixture(t);
  await ownerEnablePublication(fixture.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
  const size = fs.statSync(fixture.dbPath).size;
  await assert.rejects(createPublicationCandidate({ root: fixture.root, dbPath: fixture.dbPath, binding: BINDING,
    limits: { ...PUBLICATION_LIMITS, maxGenerationBytes: size - 1 } }), { code: "publication_source_too_large" });
  await assert.rejects(createPublicationCandidate({ root: fixture.root, dbPath: fixture.dbPath, binding: BINDING,
    limits: { ...PUBLICATION_LIMITS, maxPublicationRootBytes: size - 1 } }), { code: "publication_budget_exceeded" });
  assert.deepEqual(fs.readdirSync(publicationPaths(fixture.root).staging), []);
  assert.equal(PUBLICATION_LIMITS.maxGenerationBytes, 64 * 1024 * 1024);
});

// ------------------------------------------------------------------ REV8 review regressions

function mixedRun(fixture, { calls, calendarPreflight = null }) {
  const at = fixture.nextRun();
  return runSdr1SupervisedRefresh({
    stateDir: fixture.stateDir,
    grantPath: fixture.grantPath,
    dbPath: fixture.dbPath,
    nowUnix: () => at,
    publicationMaxWaitMs: 0,
    resolveAccount: async (source) => {
      calls.accounts.push(source);
      return source === "moodle" ? ACCOUNT : `${source}-synthetic`;
    },
    preflights: {
      moodle: async () => { calls.preflights.push("moodle"); },
      calendar: async () => {
        calls.preflights.push("calendar");
        if (calendarPreflight) await calendarPreflight();
      },
      gmail: async () => { calls.preflights.push("gmail"); },
    },
    createOperations: async ({ plan }) => {
      calls.operations.push(plan.sources.filter((step) => step.decision === "refresh").map((step) => step.source));
      return {
        operations: {
          moodle: async ({ dbPath }) => ({ status: "verified_in_place", nextReplayDigest: verifyReplay(dbPath).actualDigest }),
        },
      };
    },
    publisher: createSdr1Publisher({ root: fixture.root, dbPath: fixture.dbPath, lockWaitMs: 500 }),
  });
}

for (const extra of ["calendar", "gmail"]) {
  test(`#181 REV8 P1-1: a grant with ${extra} outside a Moodle-only publication binding stops before any credential or provider stage`, async (t) => {
    const fixture = createFixture(t, { grantSources: ["moodle", extra] });
    await ownerEnablePublication(fixture.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
    const calls = { accounts: [], preflights: [], operations: [] };
    const receipt = await mixedRun(fixture, { calls });
    assert.equal(receipt.status, "stopped");
    assert.equal(receipt.stopReason, "publication_start_refused");
    assert.equal(receipt.publication.code, "publication_grant_outside_binding");
    assert.deepEqual(calls, { accounts: [], preflights: [], operations: [] }, `${extra} reaches no resolver, preflight or refresh callback`);
    const manifest = await manifestOf(fixture.root);
    assert.equal(manifest.attempt, null, "the previous manifest stays");
  });
}

test("#181 REV8 P1-1: with both sources bound, the attempt, accounts, preflights and outcome use the same set", async (t) => {
  const fixture = createFixture(t, { grantSources: ["moodle", "calendar"] });
  const binding = { ...BINDING, calendar: { mode: "bound", account: "calendar-synthetic" } };
  await ownerEnablePublication(fixture.root, { binding, nowUnix: OBSERVED - 1_000 });
  const calls = { accounts: [], preflights: [], operations: [] };
  let seen = null;
  const receipt = await mixedRun(fixture, {
    calls,
    calendarPreflight: async () => {
      seen = (await manifestOf(fixture.root)).attempt;
      throw Object.assign(new Error("synthetic calendar refusal"), { code: "calendar_credential_invalid" });
    },
  });
  assert.deepEqual(seen.boundSources, ["moodle", "calendar"]);
  assert.deepEqual(calls.accounts, ["moodle", "calendar"]);
  assert.deepEqual(calls.preflights, ["moodle", "calendar"]);
  assert.deepEqual(calls.operations, [["moodle"]], "the excluded source never reaches the refresh callback");
  assert.equal(receipt.status, "completed");
  const manifest = await manifestOf(fixture.root);
  assert.deepEqual(manifest.attempt.sources, { moodle: "verified", calendar: "excluded_error" });
  assert.equal(manifest.sourceState.calendar.restriction.reason, "refresh_failed");
  assert.ok(receipt.excludedSources.some((entry) => entry.source === "calendar" && entry.reason === "calendar_credential_invalid"));
});

test("#181 REV8 P1-1: a writer account different from the authorization is still refused (existing case)", async (t) => {
  const fixture = createFixture(t);
  await ownerEnablePublication(fixture.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
  const receipt = await run(fixture, { account: "other.example" });
  assert.equal(receipt.stopReason, "publication_binding_mismatch");
});

function sourceBytesOf(dbPath) {
  return fs.statSync(dbPath).size + (fs.existsSync(`${dbPath}-wal`) ? fs.statSync(`${dbPath}-wal`).size : 0);
}

function stagingFiles(root) {
  return fs.readdirSync(publicationPaths(root).staging).filter((name) => !name.endsWith(".acq-access"));
}

test("#181 REV8 P1-2: two publishers cannot both pass the shared budget; the first candidate survives the refusal", async (t) => {
  const a = createFixture(t);
  const b = createFixture(t);
  const one = Math.max(sourceBytesOf(a.dbPath), sourceBytesOf(b.dbPath));
  const limits = { ...PUBLICATION_LIMITS, maxPublicationRootBytes: Math.floor(one * 1.5) };
  let releaseFirst;
  const firstReserved = new Promise((resolve) => { releaseFirst = resolve; });
  let continueFirst;
  const gate = new Promise((resolve) => { continueFirst = resolve; });
  const first = createPublicationCandidate({ root: a.root, dbPath: a.dbPath, binding: BINDING, limits,
    afterReservation: async () => { releaseFirst(); await gate; } });
  await firstReserved;
  await assert.rejects(createPublicationCandidate({ root: a.root, dbPath: b.dbPath, binding: BINDING, limits }),
    { code: "publication_budget_exceeded" });
  continueFirst();
  const prepared = await first;
  assert.ok(fs.existsSync(prepared.stagingPath), "the refusal did not touch the first candidate");
  assert.ok(fs.existsSync(prepared.reservationPath));

  // the first publisher fails: its own cleanup releases the capacity; the second may then prepare
  fs.rmSync(prepared.stagingPath);
  fs.rmSync(prepared.reservationPath);
  const second = await createPublicationCandidate({ root: a.root, dbPath: b.dbPath, binding: BINDING, limits });
  assert.ok(fs.existsSync(second.stagingPath));

  // committed: the reservation is released and the generation holds the capacity
  await ownerEnablePublication(a.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
  const identity = await startPublicationAttempt(a.root, { boundSources: ["moodle"], nowUnix: START });
  await commitPublicationAttempt(a.root, identity, { outcome: "completed", sources: { moodle: "verified" }, candidate: second, nowUnix: START + 1 });
  assert.equal(fs.existsSync(second.reservationPath), false);
  await assert.rejects(createPublicationCandidate({ root: a.root, dbPath: a.dbPath, binding: BINDING, limits }),
    { code: "publication_budget_exceeded" }, "the current generation counts against the budget");
  assert.deepEqual(stagingFiles(a.root), []);
});

test("#181 REV8 P1-2: a crashed publisher's reservation keeps counting until the owner clears staging", async (t) => {
  const a = createFixture(t);
  await ownerEnablePublication(a.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
  const one = sourceBytesOf(a.dbPath);
  const limits = { ...PUBLICATION_LIMITS, maxPublicationRootBytes: Math.floor(one * 1.5) };
  const staging = publicationPaths(a.root).staging;
  fs.mkdirSync(staging, { recursive: true });
  fs.writeFileSync(path.join(staging, "res-00000000000000aa-11111111-2222-4333-8444-555555555555.json"), JSON.stringify({ bytes: one }));
  await assert.rejects(createPublicationCandidate({ root: a.root, dbPath: a.dbPath, binding: BINDING, limits }),
    { code: "publication_budget_exceeded" });
  await ownerRevokePublication(a.root, { nowUnix: START });
  assert.deepEqual(await ownerClearStaging(a.root, { publishersStopped: true }), { removed: 1, failed: 0, complete: true });
  const prepared = await createPublicationCandidate({ root: a.root, dbPath: a.dbPath, binding: BINDING, limits });
  assert.ok(fs.existsSync(prepared.stagingPath));
});

test("#181 REV8 P1-2: rotation frees capacity for the next candidate", async (t) => {
  const a = createFixture(t);
  await ownerEnablePublication(a.root, { binding: BINDING, nowUnix: OBSERVED - 1_000 });
  const one = sourceBytesOf(a.dbPath);
  const limits = { ...PUBLICATION_LIMITS, maxPublicationRootBytes: Math.floor(one * 2.5) };
  for (let index = 0; index < 3; index += 1) {
    const identity = await startPublicationAttempt(a.root, { boundSources: ["moodle"], nowUnix: START + index * 10 });
    const candidate = await createPublicationCandidate({ root: a.root, dbPath: a.dbPath, binding: BINDING, limits });
    // make each candidate distinct so it is published (not "unchanged")
    const committed = await commitPublicationAttempt(a.root, identity, { outcome: "completed", sources: { moodle: "verified" },
      candidate: { ...candidate, fileSha256: index.toString(16).padStart(64, "0") }, nowUnix: START + index * 10 + 1 });
    assert.equal(committed.publication, "published");
    assert.equal(fs.readdirSync(publicationPaths(a.root).generations).length, 1, "the previous unpinned copy was rotated out");
  }
});

test("#192 P2: a corrupted or oversized reservation makes the budget scan incomplete (refused)", async (t) => {
  const a = createFixture(t);
  const staging = publicationPaths(a.root).staging;
  fs.mkdirSync(staging, { recursive: true });
  const file = path.join(staging, "res-00000000000000aa-11111111-2222-4333-8444-555555555555.json");
  for (const content of ["{not json", JSON.stringify({ bytes: 5, extra: 1 }), JSON.stringify({ bytes: 5, pad: "x".repeat(400) }), JSON.stringify({ bytes: -1 })]) {
    fs.writeFileSync(file, content);
    await assert.rejects(createPublicationCandidate({ root: a.root, dbPath: a.dbPath, binding: BINDING }), { code: "publication_budget_unknown" });
  }
  fs.rmSync(file);
  const prepared = await createPublicationCandidate({ root: a.root, dbPath: a.dbPath, binding: BINDING });
  assert.ok(fs.existsSync(prepared.stagingPath));
});
