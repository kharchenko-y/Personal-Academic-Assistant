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
  SDR1_MIN_RUN_INTERVAL_SECONDS,
  loadMoodleTokenFromEnvFile,
  parseSdr1Grant,
  restrictPlanToGrant,
  runSdr1SupervisedRefresh,
  sdr1ExitCode,
} from "../src/academic/sdr1-supervised-refresh.js";
import { buildCurrentAcademicAcquisitionPlan } from "../src/academic/supervised-acquisition-existing-sources.js";
import { verifyReplay } from "../src/replay.js";
import { openStore } from "../src/store.js";
import { inspectWorldStateAccess } from "../src/world-state-access-ownership.js";

const NOW = 1_800_200_000;
const ISSUED = new Date((NOW - 3_600) * 1_000).toISOString();
const EXPIRES = new Date((NOW + 7 * 86_400) * 1_000).toISOString();
const CLI = fileURLToPath(new URL("../src/cli/run-sdr1-supervised-refresh.js", import.meta.url));
const SYNTHETIC_TOKEN = "synthetic-placeholder-token-0000";

function grantText(overrides = {}) {
  return JSON.stringify({
    version: SDR1_GRANT_VERSION,
    scope: SDR1_GRANT_SCOPE,
    allowedSources: ["moodle"],
    issuedAt: ISSUED,
    expiresAt: EXPIRES,
    ...overrides,
  });
}

function createFixture(t, { grant = grantText(), label = "run" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jarvis-sdr1-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir);
  const dbPath = path.join(dir, "world-state.sqlite");
  openStore(dbPath).close();
  const grantPath = path.join(stateDir, "grant.json");
  if (grant !== null) fs.writeFileSync(grantPath, grant);
  return { dir, stateDir, dbPath, grantPath, digest: verifyReplay(dbPath).actualDigest };
}

function readReceipt(stateDir) {
  return JSON.parse(fs.readFileSync(path.join(stateDir, SDR1_FILES.latestReceipt), "utf8"));
}

function receiptFiles(stateDir) {
  const dir = path.join(stateDir, SDR1_FILES.receipts);
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

function counters() {
  return { accounts: 0, operations: 0, moodleCalls: 0 };
}

function baseRun(fixture, calls, overrides = {}) {
  return {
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
            calls.moodleCalls += 1;
            return { status: "verified_in_place", nextReplayDigest: verifyReplay(dbPath).actualDigest };
          },
        },
        snapshotTelemetry: () => ({
          moodle: { providerHttpAttempts: 3, oauthHttpAttempts: 0, totalHttpAttempts: 3, providerHttpLimitReached: false, oauthHttpLimitReached: false, secret: "x" },
        }),
      };
    },
    ...overrides,
  };
}

// ------------------------------------------------------------------ grant

test("SDR-1 grant admits exact owner grant and orders sources canonically", () => {
  const grant = parseSdr1Grant(grantText({ allowedSources: ["gmail", "moodle"] }), { nowUnix: NOW });
  assert.deepEqual(grant.allowedSources, ["moodle", "gmail"]);
  assert.equal(grant.expiresAtUnix, NOW + 7 * 86_400);
  assert.equal(Object.isFrozen(grant), true);
});

test("SDR-1 grant fails closed on expiry, future issue, overlong lifetime and hostile shapes", () => {
  const cases = [
    [grantText({ expiresAt: new Date(NOW * 1_000).toISOString() }), "sdr1_grant_expired"],
    [grantText({ issuedAt: new Date((NOW + 60) * 1_000).toISOString() }), "sdr1_grant_not_yet_valid"],
    [grantText({ expiresAt: new Date((NOW - 3_600 + 32 * 86_400) * 1_000).toISOString() }), "sdr1_grant_invalid"],
    [grantText({ expiresAt: ISSUED }), "sdr1_grant_invalid"],
    [grantText({ issuedAt: "2027-01-01T00:00:00+02:00" }), "sdr1_grant_invalid"],
    [grantText({ allowedSources: [] }), "sdr1_grant_invalid"],
    [grantText({ allowedSources: ["moodle", "moodle"] }), "sdr1_grant_invalid"],
    [grantText({ allowedSources: ["teams"] }), "sdr1_grant_invalid"],
    [grantText({ allowedSources: "moodle" }), "sdr1_grant_invalid"],
    [grantText({ version: "sdr1-supervised-refresh-grant-v0" }), "sdr1_grant_invalid"],
    [grantText({ scope: "academic_write" }), "sdr1_grant_invalid"],
    [JSON.stringify({ ...JSON.parse(grantText()), providerWriteAuthorized: true }), "sdr1_grant_invalid"],
    ["[]", "sdr1_grant_invalid"],
    ["not json", "sdr1_grant_invalid"],
    [" ".repeat(5_000), "sdr1_grant_invalid"],
  ];
  for (const [text, code] of cases) {
    assert.throws(() => parseSdr1Grant(text, { nowUnix: NOW }), (error) => error.code === code, code + ": " + text.slice(0, 60));
  }
});

// ------------------------------------------------------------------ plan

test("SDR-1 plan keeps only granted, canonically due sources and treats missing evidence as due", () => {
  const evidence = {
    moodle: {
      courses: { due: false }, assignments: { due: true }, submissions: { due: true }, quizzes: { due: true },
      capabilities: { due: false }, activityCompletion: { due: true }, announcements: { due: true },
      // courseUpdates evidence missing -> unknown is not fresh -> due.
    },
    calendar: { registry: { due: false }, occurrences: { due: true } },
    gmail: { due: true },
  };
  const moodleOnly = restrictPlanToGrant({ evidence }, ["moodle"]);
  assert.deepEqual(moodleOnly.sources.map((step) => step.decision), ["refresh", "skip", "skip"]);
  assert.deepEqual(moodleOnly.sources[0].sourceKeys, [
    "assignments", "submissions", "quizzes", "activityCompletion", "announcements", "courseUpdates",
  ]);

  const all = restrictPlanToGrant({ evidence }, ["moodle", "calendar", "gmail"]);
  assert.deepEqual(all.sources.map((step) => step.decision), ["refresh", "refresh", "refresh"]);

  const nothingDue = restrictPlanToGrant({
    evidence: {
      moodle: Object.fromEntries(["courses", "assignments", "submissions", "quizzes", "capabilities",
        "activityCompletion", "announcements", "courseUpdates"].map((key) => [key, { due: false }])),
      calendar: { registry: { due: false }, occurrences: { due: false } },
      gmail: { due: false },
    },
  }, ["moodle", "calendar", "gmail"]);
  assert.deepEqual(nothingDue.sources.map((step) => step.decision), ["skip", "skip", "skip"]);
});

// ------------------------------------------------------------------ Moodle env

test("SDR-1 Moodle env loader extracts only the token and never echoes values", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-sdr1-env-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const good = path.join(dir, "good.env");
  fs.writeFileSync(good, `# comment\nJARVIS_OPERATION_MODE=read_only\nVU_MOODLE_TOKEN="${SYNTHETIC_TOKEN}"\nOTHER=1\n`);
  assert.equal(loadMoodleTokenFromEnvFile(good), SYNTHETIC_TOKEN);

  const cases = {
    "missing.env": null,
    "empty.env": "VU_MOODLE_TOKEN=\n",
    "short.env": "VU_MOODLE_TOKEN=abc\n",
    "twice.env": `VU_MOODLE_TOKEN=${SYNTHETIC_TOKEN}\nVU_MOODLE_TOKEN=${SYNTHETIC_TOKEN}\n`,
    "space.env": `VU_MOODLE_TOKEN="${SYNTHETIC_TOKEN} x"\n`,
  };
  for (const [name, content] of Object.entries(cases)) {
    const file = path.join(dir, name);
    if (content !== null) fs.writeFileSync(file, content);
    assert.throws(() => loadMoodleTokenFromEnvFile(file), (error) => {
      assert.match(error.code, /^sdr1_moodle_env_/);
      assert.equal(error.message.includes(SYNTHETIC_TOKEN), false);
      return true;
    }, name);
  }
});

// ------------------------------------------------------------------ run guards

test("SDR-1 kill switch halts before grant, credentials, planning or World State access", async (t) => {
  const fixture = createFixture(t, { label: "kill" });
  fs.writeFileSync(path.join(fixture.stateDir, SDR1_FILES.killSwitch), "");
  fs.rmSync(fixture.dbPath);
  const calls = counters();
  const receipt = await runSdr1SupervisedRefresh(baseRun(fixture, calls));
  assert.equal(receipt.status, "halted_kill_switch");
  assert.equal(receipt.providerReadAuthorized, false);
  assert.deepEqual(calls, counters());
  assert.equal(fs.existsSync(fixture.dbPath), false);
  assert.deepEqual(readReceipt(fixture.stateDir), JSON.parse(JSON.stringify(receipt)));
  assert.equal(receiptFiles(fixture.stateDir).length, 1);
  assert.equal(sdr1ExitCode(receipt), 0);
});

test("SDR-1 recovery latch blocks every later run until the owner removes it", async (t) => {
  const fixture = createFixture(t, { label: "latch" });
  fs.writeFileSync(path.join(fixture.stateDir, SDR1_FILES.recoveryLatch), "{}");
  const calls = counters();
  const receipt = await runSdr1SupervisedRefresh(baseRun(fixture, calls));
  assert.equal(receipt.status, "blocked_recovery_required");
  assert.deepEqual(calls, counters());
  assert.equal(sdr1ExitCode(receipt), 3);
});

test("SDR-1 missing, expired or hostile grant refuses without credentials or provider access", async (t) => {
  for (const [label, grant, code] of [
    ["nogrant", null, "sdr1_grant_missing"],
    ["expired", grantText({ expiresAt: new Date((NOW - 1) * 1_000).toISOString() }), "sdr1_grant_expired"],
    ["hostile", grantText({ allowedSources: ["moodle", "teams"] }), "sdr1_grant_invalid"],
  ]) {
    const fixture = createFixture(t, { label, grant });
    const calls = counters();
    const receipt = await runSdr1SupervisedRefresh(baseRun(fixture, calls));
    assert.equal(receipt.status, "refused_grant", label);
    assert.equal(receipt.stopReason, code, label);
    assert.equal(receipt.grant, null);
    assert.deepEqual(calls, counters(), label);
    assert.equal(fs.existsSync(path.join(fixture.stateDir, SDR1_FILES.lock)), false);
    assert.equal(sdr1ExitCode(receipt), 2);
  }
});

test("SDR-1 single-flight: a live lock holder blocks, a dead holder's lock is cleared", async (t) => {
  const fixture = createFixture(t, { label: "lock" });
  const lockPath = path.join(fixture.stateDir, SDR1_FILES.lock);
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 424242, startedAtUnix: NOW - 10, runId: "sdr1-other" }));

  const busyCalls = counters();
  const busy = await runSdr1SupervisedRefresh(baseRun(fixture, busyCalls, { isProcessAlive: () => true }));
  assert.equal(busy.status, "skipped_busy");
  assert.equal(busy.stopReason, "run_already_in_progress");
  assert.deepEqual(busyCalls, counters());
  assert.equal(fs.existsSync(lockPath), true, "foreign live lock is never removed");

  const calls = counters();
  const cleared = await runSdr1SupervisedRefresh(baseRun(fixture, calls, { isProcessAlive: () => false }));
  assert.equal(cleared.status, "completed");
  assert.equal(cleared.staleLockCleared, true);
  assert.equal(calls.moodleCalls, 1);
  assert.equal(fs.existsSync(lockPath), false, "own lock released after the run");

  fs.writeFileSync(lockPath, "garbage");
  const young = new Date((NOW + 7_200 - 60) * 1_000);
  fs.utimesSync(lockPath, young, young);
  const unreadable = await runSdr1SupervisedRefresh(baseRun(fixture, counters(), { nowUnix: () => NOW + 7_200 }));
  assert.equal(unreadable.status, "skipped_busy");
  assert.equal(unreadable.stopReason, "run_lock_unreadable");
  assert.equal(sdr1ExitCode(busy), 0, "a running sibling is benign");
  assert.equal(sdr1ExitCode(unreadable), 2, "a stuck lock must surface");
});

test("SDR-1 enforces a minimum interval between started runs", async (t) => {
  const fixture = createFixture(t, { label: "interval" });
  const first = await runSdr1SupervisedRefresh(baseRun(fixture, counters()));
  assert.equal(first.status, "completed");
  const calls = counters();
  const second = await runSdr1SupervisedRefresh(baseRun(fixture, calls, { nowUnix: () => NOW + 60 }));
  assert.equal(second.status, "skipped_min_interval");
  assert.deepEqual(calls, counters());
  const later = await runSdr1SupervisedRefresh(baseRun(fixture, counters(), {
    nowUnix: () => NOW + SDR1_MIN_RUN_INTERVAL_SECONDS,
  }));
  assert.equal(later.status, "completed");
});

// ------------------------------------------------------------------ cycles

test("SDR-1 morning run executes one canonical cycle for the granted source only", async (t) => {
  const fixture = createFixture(t, { label: "morning" });
  const calls = counters();
  let seenPlan = null;
  const receipt = await runSdr1SupervisedRefresh(baseRun(fixture, calls, {
    createOperations: async ({ plan, artifactRoot, runId }) => {
      seenPlan = plan;
      assert.equal(path.isAbsolute(artifactRoot), true);
      assert.match(runId, /^sdr1-/);
      return baseRun(fixture, calls).createOperations();
    },
  }));

  assert.equal(receipt.status, "completed");
  assert.equal(receipt.coordinatorStatus, "completed");
  assert.equal(receipt.coordinatorRetryCount, 0);
  assert.equal(calls.accounts, 1);
  assert.equal(calls.moodleCalls, 1);
  assert.deepEqual(seenPlan.sources.map((step) => step.decision), ["refresh", "skip", "skip"]);
  assert.equal(seenPlan.sources[0].sourceKeys.length, 8, "empty World State: every Moodle scope is unknown, so due");
  assert.equal(receipt.freshnessBefore.calendar, "not_granted");
  assert.equal(receipt.freshnessBefore.gmail, "not_granted");
  assert.deepEqual(receipt.outcomes.map((outcome) => outcome.status), ["verified", "skipped", "skipped"]);
  assert.deepEqual(receipt.telemetry.moodle, {
    providerHttpAttempts: 3, oauthHttpAttempts: 0, totalHttpAttempts: 3,
    providerHttpLimitReached: false, oauthHttpLimitReached: false,
  });
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
  assert.equal(verifyReplay(fixture.dbPath).matched, true);
  assert.equal(sdr1ExitCode(receipt), 0);
});

test("SDR-1 receipt carries no accounts, digests, paths or provider content", async (t) => {
  const fixture = createFixture(t, { label: "privacy" });
  const receipt = await runSdr1SupervisedRefresh(baseRun(fixture, counters(), {
    resolveAccount: async () => "private-account.example",
  }));
  const text = fs.readFileSync(path.join(fixture.stateDir, SDR1_FILES.latestReceipt), "utf8");
  assert.equal(receipt.status, "completed");
  for (const forbidden of ["private-account.example", fixture.digest, fixture.dir,
    JSON.stringify(fixture.dir).slice(1, -1), "secret", SYNTHETIC_TOKEN]) {
    assert.equal(text.includes(forbidden), false, forbidden);
  }
  assert.equal(receipt.providerWriteAuthorized, false);
  assert.equal(receipt.externalWriteAuthorized, false);
});

test("SDR-1 nothing due is a no-op without operations or ownership", async (t) => {
  const fixture = createFixture(t, { label: "noop" });
  const calls = counters();
  const receipt = await runSdr1SupervisedRefresh(baseRun(fixture, calls, {
    // Afternoon run where every granted scope is still fresh. The canonical
    // planner output is simulated; the replay digest is the real one.
    buildPlan: ({ dbPath }) => ({
      initialReplayDigest: verifyReplay(dbPath).actualDigest,
      evidence: {
        moodle: Object.fromEntries(["courses", "assignments", "submissions", "quizzes", "capabilities",
          "activityCompletion", "announcements", "courseUpdates"].map((key) => [key, { state: "fresh", due: false }])),
        calendar: { registry: { state: "fresh", due: false }, occurrences: { state: "fresh", due: false } },
        gmail: { state: "fresh", due: false },
      },
    }),
  }));
  assert.equal(receipt.status, "no_op");
  assert.equal(receipt.stopReason, "all_sources_fresh_or_not_due");
  assert.equal(calls.operations, 0, "no provider operations are even constructed");
  assert.equal(receipt.worldStateAdvanced, false);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
  assert.equal(sdr1ExitCode(receipt), 0);
});

test("SDR-1 prunes only its own old staging artifacts after a clean run", async (t) => {
  const fixture = createFixture(t, { label: "prune" });
  const artifacts = path.join(fixture.stateDir, SDR1_FILES.artifacts);
  fs.mkdirSync(artifacts);
  for (let index = 0; index < 11; index += 1) {
    const dir = path.join(artifacts, `calendar-sdr1-old${String(index).padStart(2, "0")}-a`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "stage.sqlite"), "x");
    const when = new Date((NOW - 100_000 + index) * 1_000);
    fs.utimesSync(dir, when, when);
  }
  fs.mkdirSync(path.join(artifacts, "calendar-foreign-keep"));
  fs.writeFileSync(path.join(artifacts, "calendar-sdr1-file-not-dir"), "x");

  const receipt = await runSdr1SupervisedRefresh(baseRun(fixture, counters()));
  assert.equal(receipt.status, "completed");
  const left = fs.readdirSync(artifacts).sort();
  assert.equal(left.filter((name) => /^calendar-sdr1-old/.test(name)).length, 8);
  assert.equal(left.includes("calendar-sdr1-old00-a"), false, "oldest pruned first");
  assert.equal(left.includes("calendar-sdr1-old10-a"), true);
  assert.equal(left.includes("calendar-foreign-keep"), true);
  assert.equal(left.includes("calendar-sdr1-file-not-dir"), true);
});

test("SDR-1 credential preflight failure stops before World State ownership or operations", async (t) => {
  const fixture = createFixture(t, { label: "preflight" });
  const calls = counters();
  let preflightPlan = null;
  const receipt = await runSdr1SupervisedRefresh(baseRun(fixture, calls, {
    preflights: { moodle: async ({ plan }) => {
      preflightPlan = plan;
      const error = new Error("token=abc rejected");
      error.code = "moodle_credential_invalid";
      throw error;
    } },
  }));
  assert.equal(preflightPlan.sources[0].decision, "refresh");
  assert.equal(receipt.status, "stopped");
  assert.equal(receipt.stopReason, "moodle_credential_invalid");
  assert.equal(calls.operations, 0);
  assert.equal(calls.moodleCalls, 0);
  assert.equal(receipt.coordinatorStatus, null, "coordinator never entered");
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
  assert.equal(fs.existsSync(path.join(fixture.stateDir, SDR1_FILES.recoveryLatch)), false);
  assert.equal(verifyReplay(fixture.dbPath).actualDigest, fixture.digest, "World State untouched");
  assert.equal(JSON.stringify(receipt).includes("token=abc"), false);
});

test("SDR-1 preflight is skipped when nothing is due", async (t) => {
  const fixture = createFixture(t, { label: "preflight-noop" });
  let preflightCalls = 0;
  const receipt = await runSdr1SupervisedRefresh(baseRun(fixture, counters(), {
    preflights: { moodle: async () => { preflightCalls += 1; } },
    buildPlan: ({ dbPath }) => ({
      initialReplayDigest: verifyReplay(dbPath).actualDigest,
      evidence: {
        moodle: Object.fromEntries(["courses", "assignments", "submissions", "quizzes", "capabilities",
          "activityCompletion", "announcements", "courseUpdates"].map((key) => [key, { state: "fresh", due: false }])),
        calendar: { registry: { state: "fresh", due: false }, occurrences: { state: "fresh", due: false } },
        gmail: { state: "fresh", due: false },
      },
    }),
  }));
  assert.equal(receipt.status, "no_op");
  assert.equal(preflightCalls, 0, "no provider contact when nothing is due");
});

test("SDR-1 provider failure stops the run without retry and leaves World State unowned", async (t) => {
  const fixture = createFixture(t, { label: "fail" });
  let attempts = 0;
  const receipt = await runSdr1SupervisedRefresh(baseRun(fixture, counters(), {
    createOperations: async () => ({
      operations: {
        moodle: async () => {
          attempts += 1;
          return { status: "failed" };
        },
      },
    }),
  }));
  assert.equal(attempts, 1, "no retries");
  assert.equal(receipt.status, "stopped");
  assert.equal(receipt.stopReason, "moodle_failed");
  assert.equal(receipt.outcomes[0].errorCode, "moodle_source_failed");
  assert.equal(receipt.worldStateAdvanced, false);
  assert.equal(fs.existsSync(path.join(fixture.stateDir, SDR1_FILES.recoveryLatch)), false);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
  assert.equal(verifyReplay(fixture.dbPath).actualDigest, fixture.digest, "last-known state preserved");
  assert.deepEqual(receipt.postRunCheck, { ok: true, ownershipReleased: true, replayMatched: true });
  assert.equal(sdr1ExitCode(receipt), 2);
});

test("SDR-1 recovery-required cycle sets the latch and the next run is blocked", async (t) => {
  const fixture = createFixture(t, { label: "recovery" });
  const receipt = await runSdr1SupervisedRefresh(baseRun(fixture, counters(), {
    createOperations: async () => ({
      operations: {
        // Claims a successor generation that does not exist on disk.
        moodle: async () => ({ status: "verified_in_place", nextReplayDigest: "f".repeat(64) }),
      },
    }),
  }));
  assert.equal(receipt.status, "recovery_required");
  assert.equal(receipt.recoveryLatchSet, true);
  assert.equal(fs.existsSync(path.join(fixture.stateDir, SDR1_FILES.recoveryLatch)), true);
  assert.equal(sdr1ExitCode(receipt), 3);

  const calls = counters();
  const next = await runSdr1SupervisedRefresh(baseRun(fixture, calls, { nowUnix: () => NOW + 86_400 }));
  assert.equal(next.status, "blocked_recovery_required");
  assert.deepEqual(calls, counters());
});

test("SDR-1 account resolution or operation factory failure stops before the coordinator", async (t) => {
  const fixture = createFixture(t, { label: "factory" });
  const accountFail = await runSdr1SupervisedRefresh(baseRun(fixture, counters(), {
    resolveAccount: async () => {
      const error = new Error("Could not read C:/secret/path token=abc");
      error.code = "sdr1_moodle_env_unavailable";
      throw error;
    },
  }));
  assert.equal(accountFail.status, "stopped");
  assert.equal(accountFail.stopReason, "sdr1_moodle_env_unavailable");
  assert.equal(JSON.stringify(accountFail).includes("secret"), false);

  const factoryFail = await runSdr1SupervisedRefresh(baseRun(fixture, counters(), {
    nowUnix: () => NOW + SDR1_MIN_RUN_INTERVAL_SECONDS,
    createOperations: async () => { throw new Error("boom"); },
  }));
  assert.equal(factoryFail.status, "stopped");
  assert.equal(factoryFail.stopReason, "sdr1_operations_unavailable");
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
});

test("SDR-1 planning uses the canonical planner over the real World State", (t) => {
  const fixture = createFixture(t, { label: "canonical" });
  const current = buildCurrentAcademicAcquisitionPlan({
    dbPath: fixture.dbPath,
    moodleAccount: "emokymai.vu.lt",
    calendarAccount: "sdr1-not-granted",
    gmailAccount: "sdr1-not-granted",
    nowUnix: NOW,
  });
  const plan = restrictPlanToGrant(current, ["calendar"]);
  assert.deepEqual(plan.sources.map((step) => step.decision), ["skip", "refresh", "skip"]);
});

// ------------------------------------------------------------------ CLI

test("SDR-1 CLI fails closed under halt, without apply flag and in CI, before touching state", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-sdr1-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, "state");
  const baseEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  const run = (args, env) => spawnSync(process.execPath, [CLI, ...args], {
    cwd: dir, env: { ...baseEnv, ...env }, encoding: "utf8", windowsHide: true, timeout: 60_000,
  });

  const cases = [
    [[], { JARVIS_OPERATION_MODE: "halt", JARVIS_ALLOW_NETWORK: "false" }, "sdr1_apply_flag_missing"],
    [["--apply-read-only-refresh", "--state-dir", stateDir], { JARVIS_OPERATION_MODE: "halt", JARVIS_ALLOW_NETWORK: "false" }, "sdr1_operation_mode_not_read_only"],
    [["--apply-read-only-refresh", "--state-dir", stateDir], { JARVIS_OPERATION_MODE: "read_only", JARVIS_ALLOW_NETWORK: "false" }, "sdr1_operation_mode_not_read_only"],
    [["--apply-read-only-refresh", "--state-dir", stateDir], { JARVIS_OPERATION_MODE: "read_only", JARVIS_ALLOW_NETWORK: "true", GITHUB_ACTIONS: "true" }, "sdr1_ci_forbidden"],
    [["--apply-read-only-refresh", "--bogus"], { JARVIS_OPERATION_MODE: "halt", JARVIS_ALLOW_NETWORK: "false" }, "sdr1_invalid_argument"],
  ];
  for (const [args, env, code] of cases) {
    const child = run(args, env);
    assert.equal(child.status, 1, code);
    const diagnostic = child.stderr.trim().split(/\r?\n/).filter((line) => line.startsWith("{")).map((line) => JSON.parse(line)).pop();
    assert.equal(diagnostic.errorCode, code);
    assert.equal(diagnostic.providerWriteAuthorized, false);
    assert.equal(child.stdout, "");
  }
  assert.equal(fs.existsSync(stateDir), false, "no state directory created by a refused invocation");
});
