// SDR-1 hardening: pre/post World State checks, Moodle preflight, lock aging,
// warnings and refusal receipts. Offline only; synthetic values only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  SDR1_FILES,
  SDR1_GRANT_SCOPE,
  SDR1_GRANT_VERSION,
  SDR1_MOODLE_REQUIRED_FUNCTIONS,
  SDR1_STUCK_LOCK_SECONDS,
  createMoodlePreflight,
  inspectPreRunWorldState,
  runSdr1SupervisedRefresh,
  sdr1ExitCode,
  verifyPostRunWorldState,
  writeSdr1RefusalReceipt,
} from "../src/academic/sdr1-supervised-refresh.js";
import { buildSupervisedAcademicAcquisitionPlan } from "../src/academic/supervised-acquisition-cycle.js";
import { verifyReplay } from "../src/replay.js";
import { openStore } from "../src/store.js";
import { acquireWorldStateOwnership, inspectWorldStateAccess } from "../src/world-state-access-ownership.js";

const NOW = 1_800_200_000;
const CLI = fileURLToPath(new URL("../src/cli/run-sdr1-supervised-refresh.js", import.meta.url));
const MOODLE_KEYS = ["courses", "assignments", "submissions", "quizzes", "capabilities",
  "activityCompletion", "announcements", "courseUpdates"];
const ALL_FUNCTIONS = [...new Set(Object.values(SDR1_MOODLE_REQUIRED_FUNCTIONS).flat())];

function grantText({ expiresInSeconds = 7 * 86_400 } = {}) {
  return JSON.stringify({
    version: SDR1_GRANT_VERSION,
    scope: SDR1_GRANT_SCOPE,
    allowedSources: ["moodle"],
    issuedAt: new Date((NOW - 3_600) * 1_000).toISOString(),
    expiresAt: new Date((NOW + expiresInSeconds) * 1_000).toISOString(),
  });
}

function createFixture(t, label, { grant = grantText() } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jarvis-sdr1h-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir);
  const dbPath = path.join(dir, "world-state.sqlite");
  openStore(dbPath).close();
  const grantPath = path.join(stateDir, "grant.json");
  fs.writeFileSync(grantPath, grant);
  return { dir, stateDir, dbPath, grantPath, digest: verifyReplay(dbPath).actualDigest };
}

function run(fixture, overrides = {}) {
  const calls = { accounts: 0, operations: 0, moodle: 0 };
  const promise = runSdr1SupervisedRefresh({
    stateDir: fixture.stateDir,
    grantPath: fixture.grantPath,
    dbPath: fixture.dbPath,
    nowUnix: () => NOW,
    publicationMaxWaitMs: 0,
    resolveAccount: async (source) => {
      calls.accounts += 1;
      return source === "moodle" ? "emokymai.vu.lt" : "default";
    },
    createOperations: async () => {
      calls.operations += 1;
      return {
        operations: {
          moodle: async ({ dbPath }) => {
            calls.moodle += 1;
            return { status: "verified_in_place", nextReplayDigest: verifyReplay(dbPath).actualDigest };
          },
        },
      };
    },
    ...overrides,
  });
  return promise.then((receipt) => ({ receipt, calls }));
}

function evidence(state) {
  const due = state !== "fresh";
  return {
    moodle: Object.fromEntries(MOODLE_KEYS.map((key) => [key, { state, due }])),
    calendar: { registry: { state, due }, occurrences: { state, due } },
    gmail: { state, due },
  };
}

function site(overrides = {}) {
  return {
    userid: 4242,
    siteurl: "https://emokymai.vu.lt",
    functions: ALL_FUNCTIONS.map((name) => ({ name, version: "2024" })),
    ...overrides,
  };
}

function moodlePlan(keys = MOODLE_KEYS) {
  return buildSupervisedAcademicAcquisitionPlan({ moodleRefreshSources: keys });
}

// ------------------------------------------------------------------ pre-run

test("SDR-1 hardening: missing World State stops before credentials are read", async (t) => {
  const fixture = createFixture(t, "missing");
  fs.rmSync(fixture.dbPath);
  const { receipt, calls } = await run(fixture);
  assert.equal(receipt.status, "stopped");
  assert.equal(receipt.stopReason, "world_state_missing");
  assert.deepEqual(calls, { accounts: 0, operations: 0, moodle: 0 });
  assert.equal(fs.existsSync(fixture.dbPath), false, "never creates a World State");
});

test("SDR-1 hardening: stale ownership residue latches recovery before credentials or providers", async (t) => {
  const fixture = createFixture(t, "residue");
  await acquireWorldStateOwnership({ dbPath: fixture.dbPath, initialReplayDigest: fixture.digest, nowUnix: NOW - 3_600 });
  const { receipt, calls } = await run(fixture);
  assert.equal(receipt.status, "recovery_required");
  assert.equal(receipt.stopReason, "world_state_ownership_residue");
  assert.deepEqual(calls, { accounts: 0, operations: 0, moodle: 0 });
  assert.equal(fs.existsSync(path.join(fixture.stateDir, SDR1_FILES.recoveryLatch)), true);
  assert.notEqual(inspectWorldStateAccess(fixture.dbPath).owner, null, "residue is never auto-removed");
  assert.equal(sdr1ExitCode(receipt), 3);
});

test("SDR-1 hardening: a young foreign owner is a busy skip, not residue", async (t) => {
  const fixture = createFixture(t, "foreign");
  await acquireWorldStateOwnership({ dbPath: fixture.dbPath, initialReplayDigest: fixture.digest, nowUnix: NOW - 60 });
  const { receipt, calls } = await run(fixture);
  assert.equal(receipt.status, "skipped_busy");
  assert.equal(receipt.stopReason, "world_state_owned_elsewhere");
  assert.equal(calls.accounts, 0);
  assert.equal(fs.existsSync(path.join(fixture.stateDir, SDR1_FILES.recoveryLatch)), false);
  assert.equal(sdr1ExitCode(receipt), 2, "surfaced, not silently green");
});

test("SDR-1 hardening: malformed ownership evidence is residue", (t) => {
  const fixture = createFixture(t, "malformed");
  const accessDir = fixture.dbPath + ".acq-access";
  fs.mkdirSync(path.join(accessDir, "leases"), { recursive: true });
  fs.writeFileSync(path.join(accessDir, "owner.json"), "{not json");
  assert.equal(inspectPreRunWorldState(fixture.dbPath, NOW).status, "residue");
  assert.equal(inspectPreRunWorldState(path.join(fixture.dir, "nope.sqlite"), NOW).status, "missing");
});

// ------------------------------------------------------------------ post-run

test("SDR-1 hardening: post-run verification rejects retained ownership", async (t) => {
  const fixture = createFixture(t, "post");
  assert.deepEqual(verifyPostRunWorldState(fixture.dbPath), {
    ok: true, reason: null, ownershipReleased: true, replayMatched: true,
  });
  await acquireWorldStateOwnership({ dbPath: fixture.dbPath, initialReplayDigest: fixture.digest, nowUnix: NOW });
  const post = verifyPostRunWorldState(fixture.dbPath);
  assert.equal(post.ok, false);
  assert.equal(post.reason, "post_run_ownership_not_released");
});

test("SDR-1 hardening: completed run records post-run check and freshness after", async (t) => {
  const fixture = createFixture(t, "after");
  let planCalls = 0;
  const { receipt } = await run(fixture, {
    buildPlan: ({ dbPath }) => {
      planCalls += 1;
      return { initialReplayDigest: verifyReplay(dbPath).actualDigest, evidence: evidence(planCalls === 1 ? "expired" : "fresh") };
    },
  });
  assert.equal(receipt.status, "completed");
  assert.equal(planCalls, 2, "planner re-run read-only after the cycle");
  assert.deepEqual(receipt.postRunCheck, { ok: true, ownershipReleased: true, replayMatched: true });
  assert.equal(receipt.freshnessAfter.moodle.announcements, "fresh");
  assert.equal(receipt.freshnessBefore.moodle.announcements, "expired");
  assert.deepEqual(receipt.warnings, []);
});

test("SDR-1 hardening: a completed run that leaves refreshed scopes not fresh is flagged", async (t) => {
  const fixture = createFixture(t, "notfresh");
  // Real canonical planner; the fake Moodle operation ingests nothing, so the
  // scopes remain uninitialized after a technically completed cycle.
  const { receipt } = await run(fixture);
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.freshnessAfter.moodle.courses, "uninitialized");
  assert.deepEqual(receipt.warnings, ["refreshed_scope_not_fresh"]);
  assert.equal(sdr1ExitCode(receipt), 0, "warning, not failure");
});

test("SDR-1 hardening: a verified-clean ordinary stop prunes old staging artifacts; recovery never does", async (t) => {
  const seed = (fixture) => {
    const artifacts = path.join(fixture.stateDir, SDR1_FILES.artifacts);
    fs.mkdirSync(artifacts);
    for (let index = 0; index < 11; index += 1) {
      const dir = path.join(artifacts, `gmail-sdr1-old${String(index).padStart(2, "0")}-a`);
      fs.mkdirSync(dir);
      const when = new Date((NOW - 100_000 + index) * 1_000);
      fs.utimesSync(dir, when, when);
    }
    return artifacts;
  };
  const failing = (status) => async () => ({ operations: { moodle: async () => status } });

  const clean = createFixture(t, "stop-prune");
  const cleanArtifacts = seed(clean);
  const stopped = await run(clean, { createOperations: failing({ status: "failed" }) });
  assert.equal(stopped.receipt.status, "stopped");
  assert.equal(stopped.receipt.postRunCheck.ok, true);
  assert.equal(fs.readdirSync(cleanArtifacts).length, 8);

  const broken = createFixture(t, "recovery-keep");
  const brokenArtifacts = seed(broken);
  const recovery = await run(broken, {
    createOperations: failing({ status: "verified_in_place", nextReplayDigest: "f".repeat(64) }),
  });
  assert.equal(recovery.receipt.status, "recovery_required");
  assert.equal(fs.readdirSync(brokenArtifacts).length, 11, "recovery evidence is never pruned");
});

// ------------------------------------------------------------------ warnings and locks

test("SDR-1 hardening: grant nearing expiry is warned in the receipt", async (t) => {
  const fixture = createFixture(t, "expiring", { grant: grantText({ expiresInSeconds: 86_400 }) });
  const { receipt } = await run(fixture, {
    buildPlan: ({ dbPath }) => ({ initialReplayDigest: verifyReplay(dbPath).actualDigest, evidence: evidence("fresh") }),
  });
  assert.equal(receipt.status, "no_op");
  assert.equal(receipt.grant.expiresInHours, 24);
  assert.deepEqual(receipt.warnings, ["grant_expires_soon"]);
});

test("SDR-1 hardening: an aged lock is cleared even if its PID was reused; a young unreadable one blocks", async (t) => {
  const fixture = createFixture(t, "aged");
  const lockPath = path.join(fixture.stateDir, SDR1_FILES.lock);
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 4242, startedAtUnix: NOW - SDR1_STUCK_LOCK_SECONDS - 1, runId: "sdr1-old" }));
  const aged = await run(fixture, { isProcessAlive: () => true });
  assert.equal(aged.receipt.status, "completed");
  assert.equal(aged.receipt.staleLockCleared, true);
  assert.ok(aged.receipt.warnings.includes("stale_run_lock_cleared"));

  const fixture2 = createFixture(t, "young-unreadable");
  const lock2 = path.join(fixture2.stateDir, SDR1_FILES.lock);
  fs.writeFileSync(lock2, "");
  const youngTime = new Date((NOW - 60) * 1_000);
  fs.utimesSync(lock2, youngTime, youngTime);
  const young = await run(fixture2);
  assert.equal(young.receipt.status, "skipped_busy");
  assert.equal(young.receipt.stopReason, "run_lock_unreadable");

  const oldTime = new Date((NOW - SDR1_STUCK_LOCK_SECONDS - 60) * 1_000);
  fs.utimesSync(lock2, oldTime, oldTime);
  const cleared = await run(fixture2, { nowUnix: () => NOW + 3_600 });
  assert.equal(cleared.receipt.status, "completed");
  assert.equal(cleared.receipt.staleLockCleared, true);
});

// ------------------------------------------------------------------ Moodle preflight

test("SDR-1 hardening: Moodle preflight pins the user on first success and accepts the same user later", async (t) => {
  const fixture = createFixture(t, "pin");
  const preflight = createMoodlePreflight({ getSiteInfo: async () => site(), expectedHost: "emokymai.vu.lt", stateDir: fixture.stateDir });
  await preflight({ plan: moodlePlan() });
  const pinText = fs.readFileSync(path.join(fixture.stateDir, SDR1_FILES.moodleIdentity), "utf8");
  assert.match(JSON.parse(pinText).identityHash, /^[a-f0-9]{64}$/);
  assert.equal(pinText.includes("4242"), false, "only a hash is stored");
  await preflight({ plan: moodlePlan() });
});

test("SDR-1 hardening: Moodle preflight refuses another user, another site, missing functions and bad pins", async (t) => {
  const fixture = createFixture(t, "refuse");
  const make = (info) => createMoodlePreflight({ getSiteInfo: async () => info, expectedHost: "emokymai.vu.lt", stateDir: fixture.stateDir });
  await make(site())({ plan: moodlePlan() });

  const expectCode = async (info, code, plan = moodlePlan()) => {
    await assert.rejects(make(info)({ plan }), (error) => error.code === code, code);
  };
  await expectCode(site({ userid: 9999 }), "moodle_identity_changed");
  await expectCode(site({ siteurl: "https://evil.example" }), "moodle_site_mismatch");
  await expectCode(site({ siteurl: undefined }), "moodle_site_mismatch");
  await expectCode(site({ userid: "4242" }), "moodle_credential_invalid");
  await expectCode(site({ functions: undefined }), "moodle_function_inventory_unavailable");
  await expectCode(
    site({ functions: ALL_FUNCTIONS.filter((name) => name !== "mod_forum_get_forum_discussions").map((name) => ({ name })) }),
    "moodle_function_unavailable",
  );
  // A function needed only by a source that is not due does not block.
  await make(site({ functions: ALL_FUNCTIONS.filter((name) => name !== "mod_forum_get_forum_discussions").map((name) => ({ name })) }))({
    plan: moodlePlan(["courses", "assignments"]),
  });

  fs.writeFileSync(path.join(fixture.stateDir, SDR1_FILES.moodleIdentity), "garbage");
  await expectCode(site(), "moodle_identity_pin_invalid");
});

test("SDR-1 hardening: Moodle preflight maps provider errors to bounded codes and skips when Moodle is not due", async (t) => {
  const fixture = createFixture(t, "errors");
  const failing = (code) => createMoodlePreflight({
    getSiteInfo: async () => {
      const error = new Error("token abcdef rejected by https://emokymai.vu.lt/?wstoken=abcdef");
      error.code = code;
      throw error;
    },
    expectedHost: "emokymai.vu.lt",
    stateDir: fixture.stateDir,
  });
  for (const [code, expected] of [
    ["invalidtoken", "moodle_credential_invalid"],
    ["accessexception", "moodle_credential_invalid"],
    ["network_error", "moodle_preflight_network_error"],
    ["timeout", "moodle_preflight_timeout"],
    ["Weird Code!", "moodle_preflight_failed"],
    ["", "moodle_preflight_failed"],
  ]) {
    await assert.rejects(failing(code)({ plan: moodlePlan() }), (error) => {
      assert.equal(error.code, expected);
      assert.equal(error.message.includes("abcdef"), false);
      return true;
    });
  }
  let called = false;
  await createMoodlePreflight({
    getSiteInfo: async () => { called = true; return site(); },
    expectedHost: "emokymai.vu.lt",
    stateDir: fixture.stateDir,
  })({ plan: buildSupervisedAcademicAcquisitionPlan({ calendarRegistryDue: true }) });
  assert.equal(called, false);
});

// ------------------------------------------------------------------ refusal receipts

test("SDR-1 hardening: refusals before a run are visible in latest-receipt when the state dir exists", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-sdr1h-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir);
  const child = spawnSync(process.execPath, [CLI, "--apply-read-only-refresh", "--state-dir", stateDir], {
    cwd: dir,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, JARVIS_OPERATION_MODE: "read_only", JARVIS_ALLOW_NETWORK: "true", JARVIS_UNKNOWN_FLAG: "1" },
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
  });
  assert.equal(child.status, 1);
  const receipt = JSON.parse(fs.readFileSync(path.join(stateDir, SDR1_FILES.latestReceipt), "utf8"));
  assert.equal(receipt.status, "refused_preflight");
  assert.equal(receipt.stopReason, "configuration_error");
  assert.equal(receipt.providerReadAuthorized, false);
  assert.equal(fs.readdirSync(path.join(stateDir, SDR1_FILES.receipts)).length, 1);

  assert.equal(writeSdr1RefusalReceipt(path.join(dir, "absent"), { errorCode: "x" }), false);
  assert.equal(fs.existsSync(path.join(dir, "absent")), false);
  assert.equal(writeSdr1RefusalReceipt("relative/path", { errorCode: "x" }), false);
});

// ------------------------------------------------------------------ database archive retention

test("SDR-1 hardening: verified-clean runs keep only the newest promotion archives per kind; recovery keeps all", async (t) => {
  const seed = (fixture) => {
    const dir = path.dirname(fixture.dbPath);
    const base = path.basename(fixture.dbPath);
    const names = [
      ...[1794000001, 1794000002, 1794000003, 1794000004, 1794000005].map((unix) => `${base}.pre-calendar-promotion-${unix}`),
      ...[1790000001, 1790000002, 1790000003, 1790000004].map((unix) => `${base}.pre-gmail-promotion-${unix}`),
      `${base}.failed-calendar-promotion-1794000000`,
      `${base}.pre-gmail-enrollment-publication-1790000000`,
      `${base}.pre-calendar-promotion-notanumber`,
      `other.sqlite.pre-calendar-promotion-1794000000`,
    ];
    for (const name of names) fs.writeFileSync(path.join(dir, name), "synthetic");
    // A directory with an archive-like name is never removed.
    fs.mkdirSync(path.join(dir, `${base}.pre-calendar-promotion-1700000000`));
    // mtime must not drive the order: make the oldest-named archive the newest file.
    const late = new Date((NOW + 10_000) * 1_000);
    fs.utimesSync(path.join(dir, `${base}.pre-calendar-promotion-1794000001`), late, late);
    return { dir, base };
  };

  const clean = createFixture(t, "archives-clean");
  const { dir, base } = seed(clean);
  const { receipt } = await run(clean);
  assert.equal(receipt.status, "completed");
  const left = fs.readdirSync(dir).filter((name) => name.includes(".pre-") || name.includes(".failed-")).sort();
  assert.deepEqual(left, [
    `${base}.failed-calendar-promotion-1794000000`,
    `${base}.pre-calendar-promotion-1700000000`,
    `${base}.pre-calendar-promotion-1794000003`,
    `${base}.pre-calendar-promotion-1794000004`,
    `${base}.pre-calendar-promotion-1794000005`,
    `${base}.pre-calendar-promotion-notanumber`,
    `${base}.pre-gmail-enrollment-publication-1790000000`,
    `${base}.pre-gmail-promotion-1790000002`,
    `${base}.pre-gmail-promotion-1790000003`,
    `${base}.pre-gmail-promotion-1790000004`,
    `other.sqlite.pre-calendar-promotion-1794000000`,
  ].sort());
  assert.ok(fs.existsSync(clean.dbPath), "the World State itself is untouched");

  const stopped = createFixture(t, "archives-stop");
  const stopSeed = seed(stopped);
  const stop = await run(stopped, { createOperations: async () => ({ operations: { moodle: async () => ({ status: "failed" }) } }) });
  assert.equal(stop.receipt.status, "stopped");
  assert.equal(fs.readdirSync(stopSeed.dir).filter((name) => name.startsWith(stopSeed.base + ".pre-calendar-promotion-17940")).length, 3);

  const broken = createFixture(t, "archives-recovery");
  const brokenSeed = seed(broken);
  const recovery = await run(broken, {
    createOperations: async () => ({ operations: { moodle: async () => ({ status: "verified_in_place", nextReplayDigest: "f".repeat(64) }) } }),
  });
  assert.equal(recovery.receipt.status, "recovery_required");
  assert.equal(fs.readdirSync(brokenSeed.dir).filter((name) => name.startsWith(brokenSeed.base + ".pre-calendar-promotion-17940")).length, 5,
    "recovery never prunes rollback copies");
});
