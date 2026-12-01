// SDR-1 multi-source behaviour: a broken granted source is excluded alone
// (credentials or preflight) while the others still refresh. Offline only.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  SDR1_GRANT_SCOPE,
  SDR1_GRANT_VERSION,
  createCalendarPreflight,
  runSdr1SupervisedRefresh,
  sdr1ExitCode,
} from "../src/academic/sdr1-supervised-refresh.js";
import { verifyReplay } from "../src/replay.js";
import { openStore } from "../src/store.js";
import { inspectWorldStateAccess } from "../src/world-state-access-ownership.js";

const NOW = 1_800_200_000;
const MOODLE_KEYS = ["courses", "assignments", "submissions", "quizzes", "capabilities",
  "activityCompletion", "announcements", "courseUpdates"];

function createFixture(t, label, allowedSources) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jarvis-sdr1s-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir);
  const dbPath = path.join(dir, "world-state.sqlite");
  openStore(dbPath).close();
  const grantPath = path.join(stateDir, "grant.json");
  fs.writeFileSync(grantPath, JSON.stringify({
    version: SDR1_GRANT_VERSION,
    scope: SDR1_GRANT_SCOPE,
    allowedSources,
    issuedAt: new Date((NOW - 3_600) * 1_000).toISOString(),
    expiresAt: new Date((NOW + 7 * 86_400) * 1_000).toISOString(),
  }));
  return { dir, stateDir, dbPath, grantPath, digest: verifyReplay(dbPath).actualDigest };
}

function evidence({ moodle = "expired", calendar = "expired", gmail = "expired" } = {}) {
  return {
    moodle: Object.fromEntries(MOODLE_KEYS.map((key) => [key, { state: moodle, due: moodle !== "fresh" }])),
    calendar: {
      registry: { state: calendar, due: calendar !== "fresh" },
      occurrences: { state: calendar, due: calendar !== "fresh" },
    },
    gmail: { state: gmail, due: gmail !== "fresh" },
  };
}

function run(fixture, { failAccount = null, preflights = {}, before = {}, after = null } = {}) {
  const seen = { accounts: [], plans: [], moodle: 0 };
  let planCalls = 0;
  return runSdr1SupervisedRefresh({
    stateDir: fixture.stateDir,
    grantPath: fixture.grantPath,
    dbPath: fixture.dbPath,
    nowUnix: () => NOW,
    publicationMaxWaitMs: 0,
    resolveAccount: async (source) => {
      seen.accounts.push(source);
      if (source === failAccount) {
        const error = new Error("cannot read C:/private/credentials.env");
        error.code = `${source}_env_unavailable`;
        throw error;
      }
      return source === "moodle" ? "emokymai.vu.lt" : "default";
    },
    preflights,
    buildPlan: ({ dbPath }) => {
      planCalls += 1;
      return {
        initialReplayDigest: verifyReplay(dbPath).actualDigest,
        evidence: evidence(planCalls === 1 ? before : (after ?? { moodle: "fresh", calendar: "fresh", gmail: "fresh" })),
      };
    },
    createOperations: async ({ plan }) => {
      seen.plans.push(plan.sources.map((step) => step.decision));
      return {
        operations: {
          moodle: async ({ dbPath }) => {
            seen.moodle += 1;
            return { status: "verified_in_place", nextReplayDigest: verifyReplay(dbPath).actualDigest };
          },
        },
      };
    },
  }).then((receipt) => ({ receipt, seen }));
}

const rejecting = (code) => async () => {
  const error = new Error("refresh_token=secret-value rejected");
  error.code = code;
  throw error;
};

test("SDR-1 sources: a Calendar preflight failure excludes only Calendar; Moodle still refreshes", async (t) => {
  const fixture = createFixture(t, "cal-pre", ["moodle", "calendar"]);
  let moodleChecks = 0;
  const { receipt, seen } = await run(fixture, {
    preflights: {
      moodle: async () => { moodleChecks += 1; },
      calendar: rejecting("calendar_credential_invalid"),
    },
  });
  assert.equal(moodleChecks, 1);
  assert.deepEqual(seen.plans, [["refresh", "skip", "skip"]], "Calendar removed before ownership");
  assert.equal(seen.moodle, 1);
  assert.equal(receipt.status, "completed");
  assert.deepEqual(receipt.excludedSources, [{ source: "calendar", phase: "preflight", reason: "calendar_credential_invalid" }]);
  assert.ok(receipt.warnings.includes("source_excluded"));
  assert.deepEqual(receipt.plan.map((step) => step.decision), ["refresh", "skip", "skip"]);
  assert.equal(receipt.freshnessBefore.calendar, "excluded");
  assert.equal(receipt.freshnessAfter.calendar.registry, "fresh", "after-state shows the real stored state");
  assert.equal(sdr1ExitCode(receipt), 2, "partial success needs attention");
  assert.equal(JSON.stringify(receipt).includes("secret-value"), false);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
});

test("SDR-1 sources: an unreadable Gmail credential excludes only Gmail before planning", async (t) => {
  const fixture = createFixture(t, "gmail-cred", ["moodle", "gmail"]);
  const { receipt, seen } = await run(fixture, { failAccount: "gmail" });
  assert.deepEqual(seen.accounts, ["moodle", "gmail"]);
  assert.deepEqual(seen.plans, [["refresh", "skip", "skip"]]);
  assert.equal(receipt.status, "completed");
  assert.deepEqual(receipt.excludedSources, [{ source: "gmail", phase: "credentials", reason: "gmail_env_unavailable" }]);
  assert.equal(receipt.freshnessBefore.gmail, "excluded", "excluded source is reported as excluded, not checked");
  assert.equal(receipt.freshnessBefore.calendar, "not_granted");
  assert.equal(JSON.stringify(receipt).includes("private"), false);
  assert.equal(sdr1ExitCode(receipt), 2);
});

test("SDR-1 sources: when every due source is excluded the run is a failed refresh, not a no-op", async (t) => {
  const fixture = createFixture(t, "all-out", ["moodle", "calendar"]);
  const { receipt, seen } = await run(fixture, {
    before: { moodle: "fresh", calendar: "expired" },
    preflights: { calendar: rejecting("calendar_preflight_network_error") },
  });
  assert.deepEqual(seen.plans, [], "no operations constructed");
  assert.equal(receipt.status, "stopped");
  assert.equal(receipt.stopReason, "calendar_preflight_network_error");
  assert.equal(receipt.coordinatorStatus, null);
  assert.equal(verifyReplay(fixture.dbPath).actualDigest, fixture.digest);
});

test("SDR-1 sources: all granted credentials unreadable stops before planning", async (t) => {
  const fixture = createFixture(t, "none", ["moodle"]);
  const { receipt } = await run(fixture, { failAccount: "moodle" });
  assert.equal(receipt.status, "stopped");
  assert.equal(receipt.stopReason, "moodle_env_unavailable");
  assert.equal(receipt.plan, null);
  assert.equal(receipt.excludedSources.length, 1);
});

test("SDR-1 sources: a credential exclusion with nothing else due is still flagged", async (t) => {
  const fixture = createFixture(t, "noop-excluded", ["moodle", "calendar"]);
  const { receipt } = await run(fixture, { failAccount: "calendar", before: { moodle: "fresh" } });
  assert.equal(receipt.status, "no_op");
  assert.equal(receipt.excludedSources[0].source, "calendar");
  assert.equal(sdr1ExitCode(receipt), 2);
});

test("SDR-1 sources: preflights run only for granted, due sources; malformed preflights are rejected", async (t) => {
  const fixture = createFixture(t, "scope", ["moodle"]);
  const called = [];
  const { receipt } = await run(fixture, {
    preflights: {
      moodle: async () => { called.push("moodle"); },
      calendar: async () => { called.push("calendar"); },
      gmail: async () => { called.push("gmail"); },
    },
  });
  assert.equal(receipt.status, "completed");
  assert.deepEqual(called, ["moodle"], "not-granted sources are never contacted");

  await assert.rejects(run(fixture, { preflights: { moodle: "yes" } }), (error) => error.code === "sdr1_invalid_configuration");
  await assert.rejects(run(fixture, { preflights: null }), (error) => error.code === "sdr1_invalid_configuration");
});

test("SDR-1 sources: Calendar preflight maps OAuth outcomes to bounded codes", async () => {
  await createCalendarPreflight({ getAccessToken: async () => "synthetic-access-token" })({ step: { decision: "refresh" } });
  let called = false;
  await createCalendarPreflight({ getAccessToken: async () => { called = true; return "x"; } })({ step: { decision: "skip" } });
  assert.equal(called, false);

  for (const [code, expected] of [
    ["authentication_required", "calendar_credential_invalid"],
    ["permission_denied", "calendar_credential_invalid"],
    ["token_refresh_failed", "calendar_credential_invalid"],
    ["network_error", "calendar_preflight_network_error"],
    ["rate_limited", "calendar_preflight_rate_limited"],
    [undefined, "calendar_preflight_failed"],
  ]) {
    await assert.rejects(
      createCalendarPreflight({ getAccessToken: rejecting(code) })({ step: { decision: "refresh" } }),
      (error) => {
        assert.equal(error.code, expected);
        assert.equal(error.message.includes("secret-value"), false);
        return true;
      },
    );
  }
  await assert.rejects(
    createCalendarPreflight({ getAccessToken: async () => "" })({ step: { decision: "refresh" } }),
    (error) => error.code === "calendar_credential_invalid",
  );
  assert.throws(() => createCalendarPreflight({}), (error) => error.code === "sdr1_invalid_configuration");
});
