import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ACADEMIC_FRESHNESS_POLICY, evaluateProjectionFreshness } from "../src/freshness.js";
import {
  createScheduledAcquisitionGrant,
  scheduledAcquisitionUnitDescriptor,
  SCHEDULED_ACQUISITION_POLICY_VERSION,
  SCHEDULED_ACQUISITION_UNIT_ORDER,
} from "../src/academic/scheduled-acquisition-grant.js";
import {
  initializeScheduledAcquisitionReconciliationJournal,
  reconcileScheduledAcquisitionTick,
} from "../src/academic/scheduled-acquisition-reconciliation.js";
import {
  completeScheduledAcquisitionRun,
  reserveScheduledAcquisitionRun,
  readScheduledAcquisitionJournal,
  releaseScheduledAcquisitionSingleFlight,
} from "../src/academic/scheduled-acquisition-journal.js";

const NOW = 1_800_000_000;
const REPLAY = "a".repeat(64);
const DURABLE = "b".repeat(64);
const MOODLE_KEYS = Object.freeze(Object.keys(ACADEMIC_FRESHNESS_POLICY.sources));

function makeGrant(overrides = {}) {
  const admittedUnits = overrides.admittedUnits || [...SCHEDULED_ACQUISITION_UNIT_ORDER];
  const descriptors = admittedUnits.map((unitId) => scheduledAcquisitionUnitDescriptor(unitId));
  const unitBudgets = Object.fromEntries(admittedUnits.map((unitId) => [unitId, {
    attemptLimit: 10,
    httpAttemptLimit: 2,
    oauthAttemptLimit: 1,
    runtimeMsLimit: 5_000,
  }]));
  return createScheduledAcquisitionGrant({
    installationId: "install.local",
    databaseIdentity: "db.production",
    accounts: {
      moodle: "emokymai.vu.lt",
      calendar: "calendar.primary",
      gmail: "gmail.0123456789abcdef01234567",
    },
    admittedUnits,
    allowedOperationIds: [...new Set(descriptors.map((entry) => entry.operationId))],
    allowedQueryIds: [...new Set(descriptors.map((entry) => entry.queryId))],
    allowedDependencyIds: [...new Set(descriptors.flatMap((entry) => entry.dependencies))],
    codeIdentity: "code.synthetic",
    configIdentity: "config.synthetic",
    policyIdentity: SCHEDULED_ACQUISITION_POLICY_VERSION,
    refreshMode: "on_nonfresh",
    activeFromUnix: NOW - 3600,
    expiresAtUnix: NOW + 604_800,
    paused: false,
    revoked: false,
    unitBudgets,
    rollingBudget: {
      windowSeconds: 86_400,
      attemptLimit: 100,
      httpAttemptLimit: 200,
      oauthAttemptLimit: 100,
      runtimeMsLimit: 1_000_000,
    },
    journalPolicy: { maxBytes: 1_048_576, maxRuns: 128, maxNoopReceipts: 32 },
    ...overrides,
  });
}

function candidatePlan({ moodle = [], calendar = false, gmail = false } = {}) {
  const selected = MOODLE_KEYS.filter((key) => moodle.includes(key));
  return {
    version: "current-academic-acquisition-plan-v1",
    plan: {
      version: "supervised-academic-acquisition-plan-v1",
      sourceOrder: ["moodle", "calendar", "gmail"],
      sources: [
        {
          source: "moodle",
          decision: selected.length > 0 ? "refresh" : "skip",
          sourceKeys: selected,
          scopes: selected.map((key) => ACADEMIC_FRESHNESS_POLICY.sources[key].scope),
        },
        {
          source: "calendar",
          decision: calendar ? "refresh" : "skip",
          sourceKeys: calendar ? ["registry", "occurrences"] : [],
          scopes: calendar ? ["calendar_registry", "calendar_occurrences"] : [],
        },
        {
          source: "gmail",
          decision: gmail ? "refresh" : "skip",
          sourceKeys: gmail ? ["health_receipts"] : [],
          scopes: gmail ? ["academic_mail_receipts"] : [],
        },
      ],
    },
    initialReplayDigest: REPLAY,
    initialDurableFingerprint: DURABLE,
    evidence: { evaluatedAtUnix: NOW, providerContentUsedAsAuthority: false },
  };
}

function safety(overrides = {}) {
  return {
    version: "scheduled-acquisition-world-state-safety-v1",
    integrityOk: true,
    replayMatched: true,
    replayDigest: REPLAY,
    durableFingerprint: DURABLE,
    ownerPresent: false,
    publicationPresent: false,
    writeLeasePresent: false,
    recoveryRequired: false,
    ...overrides,
  };
}

function stateBinding(overrides = {}) {
  return { replayDigest: REPLAY, durableFingerprint: DURABLE, ...overrides };
}

async function withScheduler(t, fn, { grant = makeGrant(), initNow = NOW - 60 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-acq2a-reconcile-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const journalPath = path.join(dir, "scheduler-journal.json");
  initializeScheduledAcquisitionReconciliationJournal({ journalPath, grant, nowUnix: initNow, runtimeEpoch: "epoch-1" });
  await fn({ dir, journalPath, grant });
}

function reconcileArgs({ journalPath, grant, plan, runId = "run-1", now = NOW, epoch = "epoch-1", priorLiveness = null, wake = null, overrides = {} }) {
  return {
    journalPath,
    candidatePlan: plan,
    grant,
    schedulerRunId: runId,
    runtimeIdentity: "runtime.local",
    runtimeEpoch: epoch,
    installationId: "install.local",
    databaseIdentity: "db.production",
    accounts: grant?.accounts || {
      moodle: "emokymai.vu.lt",
      calendar: "calendar.primary",
      gmail: "gmail.0123456789abcdef01234567",
    },
    codeIdentity: "code.synthetic",
    configIdentity: "config.synthetic",
    policyIdentity: SCHEDULED_ACQUISITION_POLICY_VERSION,
    initialStateBinding: stateBinding(),
    worldStateSafety: safety(),
    wallNowUnix: now,
    monotonicNowMs: 10_000,
    priorLiveness,
    globalStop: false,
    wake: wake || { kind: "scheduled", missedTickCount: 0 },
    ...overrides,
  };
}

function selectedUnits(result) {
  return result.effectivePlan.units.filter((entry) => entry.disposition === "due").map((entry) => entry.unitId);
}

function releaseIfAdmitted(result) {
  if (result.singleFlightLease) releaseScheduledAcquisitionSingleFlight(result.singleFlightLease);
}

test("all fresh produces bounded no-op and zero executable capability", async (t) => {
  await withScheduler(t, async ({ journalPath, grant }) => {
    const result = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan() }));
    assert.equal(result.status, "no_op");
    assert.equal(result.reason, "all_sources_fresh");
    assert.equal(result.invocationCapability, null);
    assert.equal(result.providerCalls, 0);
    assert.equal(result.oauthCalls, 0);
    assert.equal(result.missedRunsReplayed, 0);
  });
});

test("only Calendar due selects the exact grouped Calendar acquisition unit", async (t) => {
  await withScheduler(t, async ({ journalPath, grant }) => {
    const result = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ calendar: true }) }));
    assert.equal(result.status, "admitted");
    assert.deepEqual(selectedUnits(result), ["calendar:grouped"]);
    assert.equal(result.invocationCapability.selectedOperations[0].operationId, "calendar.registry_occurrences.read");
    releaseIfAdmitted(result);
  });
});

test("only Moodle announcements due preserves dependency metadata without refreshing fresh dependencies", async (t) => {
  await withScheduler(t, async ({ journalPath, grant }) => {
    const result = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ moodle: ["announcements"] }) }));
    assert.deepEqual(selectedUnits(result), ["moodle:announcements"]);
    assert.deepEqual(result.invocationCapability.selectedOperations[0].dependencies, ["moodle:capabilities", "moodle:courses"]);
    releaseIfAdmitted(result);
  });
});

test("multiple due units remain deterministic in ACQ-2A effective order", async (t) => {
  await withScheduler(t, async ({ journalPath, grant }) => {
    const result = reconcileScheduledAcquisitionTick(reconcileArgs({
      journalPath,
      grant,
      plan: candidatePlan({ moodle: ["courses", "capabilities", "announcements"], calendar: true, gmail: true }),
    }));
    assert.deepEqual(selectedUnits(result), [
      "moodle:capabilities",
      "moodle:courses",
      "moodle:announcements",
      "calendar:grouped",
      "gmail:health_receipts",
    ]);
    releaseIfAdmitted(result);
  });
});

test("blocked due dependency is explicit dependency_blocked, never ordinary fresh/skip", async (t) => {
  const admittedUnits = ["moodle:announcements"];
  const grant = makeGrant({ admittedUnits });
  await withScheduler(t, async ({ journalPath }) => {
    const result = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ moodle: ["capabilities", "announcements"] }) }));
    const capabilities = result.effectivePlan.units.find((entry) => entry.unitId === "moodle:capabilities");
    const announcements = result.effectivePlan.units.find((entry) => entry.unitId === "moodle:announcements");
    assert.equal(capabilities.disposition, "authorization_blocked");
    assert.equal(announcements.disposition, "dependency_blocked");
  }, { grant });
});

test("existing freshness equality stays fresh and only strictly-after TTL becomes a candidate", async (t) => {
  const entry = ACADEMIC_FRESHNESS_POLICY.sources.announcements;
  const lastVerifiedUnix = NOW - entry.maxAgeSeconds;
  const projection = { status: "verified", updatedAt: new Date(lastVerifiedUnix * 1000).toISOString() };
  const atBoundary = evaluateProjectionFreshness({ projection, nowUnix: NOW, sourceName: "announcements", policyEntry: entry });
  const afterBoundary = evaluateProjectionFreshness({ projection, nowUnix: NOW + 1, sourceName: "announcements", policyEntry: entry });
  assert.equal(atBoundary.state, "fresh");
  assert.equal(afterBoundary.state, "expired");

  await withScheduler(t, async ({ journalPath, grant }) => {
    const equal = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan(), now: NOW }));
    assert.equal(equal.status, "no_op");
    const after = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ moodle: ["announcements"] }), runId: "run-after", now: NOW + 1 }));
    assert.equal(after.status, "admitted");
    releaseIfAdmitted(after);
  });
});

test("missing grant blocks dispatch before scheduler authority is created", () => {
  const result = reconcileScheduledAcquisitionTick(reconcileArgs({
    journalPath: path.resolve("unused-journal.json"),
    grant: null,
    plan: candidatePlan({ calendar: true }),
  }));
  assert.equal(result.status, "no_op");
  assert.equal(result.reason, "recurring_grant_missing");
  assert.equal(result.invocationCapability, null);
});

test("expired paused revoked and global-stop grants all make zero admitted work", async (t) => {
  for (const [label, grant, extra] of [
    ["expired", makeGrant({ activeFromUnix: NOW - 7200, expiresAtUnix: NOW }), {}],
    ["paused", makeGrant({ paused: true }), {}],
    ["revoked", makeGrant({ revoked: true }), {}],
    ["global", makeGrant(), { globalStop: true }],
  ]) {
    await withScheduler(t, async ({ journalPath }) => {
      const result = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ calendar: true }), runId: `run-${label}`, overrides: extra }));
      assert.equal(result.status, "no_op");
      assert.equal(result.invocationCapability, null);
      assert.equal(result.effectivePlan.units.find((entry) => entry.unitId === "calendar:grouped").disposition, "authorization_blocked");
    }, { grant });
  }
});

test("grant DB/account/policy/config mismatches block before dispatch", async (t) => {
  const grant = makeGrant();
  await withScheduler(t, async ({ journalPath }) => {
    for (const overrides of [
      { databaseIdentity: "db.other" },
      { accounts: { ...grant.accounts, gmail: "gmail.ffffffffffffffffffffffff" } },
      { policyIdentity: "scheduled-acquisition-policy-v2" },
      { configIdentity: "config.other" },
      { codeIdentity: "code.other" },
    ]) {
      const result = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ calendar: true }), runId: `run-mismatch-${Object.keys(overrides)[0]}`, overrides }));
      assert.equal(result.status, "no_op");
      assert.equal(result.invocationCapability, null);
      assert.equal(result.effectivePlan.units.find((entry) => entry.unitId === "calendar:grouped").disposition, "authorization_blocked");
    }
  }, { grant });
});

test("candidate replay/state binding substitution is recovery_required before dispatch", async (t) => {
  await withScheduler(t, async ({ journalPath, grant }) => {
    const result = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ calendar: true }), overrides: { initialStateBinding: stateBinding({ replayDigest: "f".repeat(64) }) } }));
    assert.equal(result.status, "recovery_required");
    assert.equal(result.reason, "candidate_state_binding_mismatch");
    assert.equal(result.invocationCapability, null);
  });
});

test("World State replay mismatch owner publication residue and recovery block stay top-level recovery_required", async (t) => {
  for (const safetyOverride of [
    { replayMatched: false },
    { ownerPresent: true },
    { publicationPresent: true },
    { recoveryRequired: true },
    { integrityOk: false },
  ]) {
    await withScheduler(t, async ({ journalPath, grant }) => {
      const result = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ calendar: true }), overrides: { worldStateSafety: safety(safetyOverride) } }));
      assert.equal(result.status, "recovery_required");
      assert.equal(result.invocationCapability, null);
      assert.equal(result.effectivePlan.units.find((entry) => entry.unitId === "calendar:grouped").disposition, "recovery_required");
    });
  }
});

test("unresolved attempt recovery block stays top-level recovery_required", async (t) => {
  await withScheduler(t, async ({ journalPath, grant }) => {
    const first = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ calendar: true }), runId: "reserved-run" }));
    assert.equal(first.status, "admitted");
    releaseIfAdmitted(first);
    const second = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ calendar: true }), runId: "second-run", now: NOW + 1, epoch: "epoch-2" }));
    assert.equal(second.status, "recovery_required");
    assert.equal(second.reason, "scheduler_attempt_unresolved");
    assert.equal(second.invocationCapability, null);
  });
});

test("journal unit recovery block stays top-level recovery_required", async (t) => {
  await withScheduler(t, async ({ journalPath, grant }) => {
    const first = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ calendar: true }), runId: "unknown-run" }));
    releaseIfAdmitted(first);
    completeScheduledAcquisitionRun({
      journalPath,
      grant,
      runId: "unknown-run",
      outcomeCategory: "unknown",
      finalStateBinding: stateBinding(),
      nowUnix: NOW,
    });
    const next = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ calendar: true }), runId: "after-unknown", now: NOW + 1, epoch: "epoch-2" }));
    assert.equal(next.status, "recovery_required");
    assert.equal(next.invocationCapability, null);
    assert.equal(next.effectivePlan.units.find((entry) => entry.unitId === "calendar:grouped").disposition, "recovery_required");
  });
});

test("mixed recovery_required candidate blocks later due unit before reservation", async (t) => {
  await withScheduler(t, async ({ journalPath, grant }) => {
    const seed = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ calendar: true }), runId: "mixed-recovery-seed" }));
    assert.equal(seed.status, "admitted");
    releaseIfAdmitted(seed);
    completeScheduledAcquisitionRun({
      journalPath,
      grant,
      runId: "mixed-recovery-seed",
      outcomeCategory: "unknown",
      finalStateBinding: stateBinding(),
      nowUnix: NOW,
    });

    const before = readScheduledAcquisitionJournal({ journalPath, maxBytes: grant.journalPolicy.maxBytes });
    const beforeBudget = structuredClone(before.budgetWindow);
    const beforeRuns = before.runs.length;

    const mixed = reconcileScheduledAcquisitionTick(reconcileArgs({
      journalPath,
      grant,
      plan: candidatePlan({ calendar: true, gmail: true }),
      runId: "mixed-recovery-run",
      now: NOW + 1,
      epoch: "epoch-2",
    }));

    assert.equal(mixed.status, "recovery_required");
    assert.equal(mixed.reason, "unit_recovery_required");
    assert.equal(mixed.invocationCapability, null);
    assert.equal(mixed.singleFlightLease, null);
    assert.equal(mixed.providerCalls, 0);
    assert.equal(mixed.oauthCalls, 0);
    assert.equal(mixed.effectivePlan.units.find((entry) => entry.unitId === "calendar:grouped").disposition, "recovery_required");
    assert.equal(mixed.effectivePlan.units.find((entry) => entry.unitId === "gmail:health_receipts").disposition, "due");

    const after = readScheduledAcquisitionJournal({ journalPath, maxBytes: grant.journalPolicy.maxBytes });
    assert.deepEqual(after.budgetWindow, beforeBudget);
    assert.equal(after.runs.length, beforeRuns);
    assert.equal(after.runs.some((run) => run.runId === "mixed-recovery-run"), false);
    assert.equal(fs.existsSync(`${journalPath}.scheduler-lock`), false);
  });
});

test("active journal transitions to paused then revoked grant without resetting accounting or dispatching", async (t) => {
  const activeGrant = makeGrant();
  await withScheduler(t, async ({ journalPath }) => {
    const first = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant: activeGrant, plan: candidatePlan({ calendar: true }), runId: "accounted-run" }));
    assert.equal(first.status, "admitted");
    releaseIfAdmitted(first);
    completeScheduledAcquisitionRun({ journalPath, grant: activeGrant, runId: "accounted-run", outcomeCategory: "completed", finalStateBinding: stateBinding(), nowUnix: NOW });
    const accounted = readScheduledAcquisitionJournal({ journalPath, maxBytes: activeGrant.journalPolicy.maxBytes });
    assert.equal(accounted.budgetWindow.attempts, 1);

    const pausedGrant = makeGrant({ paused: true });
    const paused = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant: pausedGrant, plan: candidatePlan({ calendar: true }), runId: "paused-run", now: NOW + 1, epoch: "epoch-2" }));
    assert.equal(paused.status, "no_op");
    assert.equal(paused.invocationCapability, null);
    assert.equal(paused.providerCalls, 0);
    let journal = readScheduledAcquisitionJournal({ journalPath, maxBytes: pausedGrant.journalPolicy.maxBytes });
    assert.equal(journal.budgetWindow.attempts, 1);
    assert.equal(journal.grantRef, pausedGrant.grantRef);

    const revokedGrant = makeGrant({ revoked: true });
    const revoked = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant: revokedGrant, plan: candidatePlan({ calendar: true }), runId: "revoked-run", now: NOW + 2, epoch: "epoch-3" }));
    assert.equal(revoked.status, "no_op");
    assert.equal(revoked.invocationCapability, null);
    assert.equal(revoked.providerCalls, 0);
    journal = readScheduledAcquisitionJournal({ journalPath, maxBytes: revokedGrant.journalPolicy.maxBytes });
    assert.equal(journal.budgetWindow.attempts, 1);
    assert.equal(journal.grantRef, revokedGrant.grantRef);
  }, { grant: activeGrant });
});

test("active write lease defers rather than inferring abandonment", async (t) => {
  await withScheduler(t, async ({ journalPath, grant }) => {
    const result = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ calendar: true }), overrides: { worldStateSafety: safety({ writeLeasePresent: true }) } }));
    assert.equal(result.effectivePlan.units.find((entry) => entry.unitId === "calendar:grouped").disposition, "deferred");
    assert.equal(result.invocationCapability, null);
  });
});

test("duplicate/manual/scheduled contenders admit one winner and make losers dispatch nothing", async (t) => {
  await withScheduler(t, async ({ journalPath, grant }) => {
    const first = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ calendar: true }), runId: "winner" }));
    assert.equal(first.status, "admitted");
    const duplicate = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ calendar: true }), runId: "duplicate", priorLiveness: { state: "active", runId: "winner" } }));
    assert.equal(duplicate.status, "no_op");
    assert.equal(duplicate.reason, "scheduler_invocation_active");
    assert.equal(duplicate.invocationCapability, null);
    const manual = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ calendar: true }), runId: "manual", priorLiveness: { state: "active", runId: "winner" }, wake: { kind: "manual", missedTickCount: 0 } }));
    assert.equal(manual.invocationCapability, null);
    releaseIfAdmitted(first);
  });
});

test("ambiguous prior scheduler liveness fails closed", async (t) => {
  await withScheduler(t, async ({ journalPath, grant }) => {
    const first = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ gmail: true }), runId: "winner" }));
    const ambiguous = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ gmail: true }), runId: "contender", epoch: "epoch-2" }));
    assert.equal(ambiguous.status, "recovery_required");
    assert.equal(ambiguous.reason, "scheduler_liveness_ambiguous");
    assert.equal(ambiguous.invocationCapability, null);
    releaseIfAdmitted(first);
  });
});

test("forward wall-clock jump permits one current reconciliation; backward jump does not resurrect authority", async (t) => {
  await withScheduler(t, async ({ journalPath, grant }) => {
    const forward = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan(), runId: "forward", now: NOW + 3600 }));
    assert.equal(forward.status, "no_op");
    const backward = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ calendar: true }), runId: "backward", now: NOW + 1800 }));
    assert.equal(backward.status, "recovery_required");
    assert.equal(backward.reason, "scheduler_clock_uncertain");
  });
});

test("8h sleep 3d shutdown and huge missed backlog always collapse to one current reconciliation", async (t) => {
  for (const [index, missed] of [32, 288, 10_000_000].entries()) {
    await withScheduler(t, async ({ journalPath, grant }) => {
      const result = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan(), runId: `resume-${index}`, now: NOW + index, wake: { kind: "resume", missedTickCount: missed } }));
      assert.equal(result.status, "no_op");
      assert.equal(result.wake.missedTickCount, missed);
      assert.equal(result.missedRunsReplayed, 0);
    });
  }
});

test("corrupt nextEligible/backoff accounting fails closed rather than becoming eligible", async (t) => {
  await withScheduler(t, async ({ journalPath, grant }) => {
    const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
    journal.units["calendar:grouped"].nextAttemptNotBeforeUnix = "corrupt";
    fs.writeFileSync(journalPath, JSON.stringify(journal));
    const result = reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: candidatePlan({ calendar: true }) }));
    assert.equal(result.status, "recovery_required");
    assert.equal(result.invocationCapability, null);
  });
});

test("candidate-plan strings and aggregate canonical bytes are bounded before admission", async (t) => {
  await withScheduler(t, async ({ journalPath, grant }) => {
    const oversizedString = candidatePlan({ calendar: true });
    oversizedString.evidence.note = "x".repeat(4_097);
    assert.throws(
      () => reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: oversizedString, runId: "oversized-string" })),
      (error) => error.code === "candidate_plan_invalid",
    );

    const oversizedAggregate = candidatePlan({ calendar: true });
    oversizedAggregate.evidence.bulk = Array.from({ length: 450 }, (_, index) => `${index}:` + "x".repeat(300));
    assert.throws(
      () => reconcileScheduledAcquisitionTick(reconcileArgs({ journalPath, grant, plan: oversizedAggregate, runId: "oversized-aggregate" })),
      (error) => error.code === "candidate_plan_invalid",
    );
  });
});

test("provider-write model notification semantic-email and arbitrary-command hooks are structurally rejected", async (t) => {
  await withScheduler(t, async ({ journalPath, grant }) => {
    for (const forbidden of [
      { providerWrite: () => {} },
      { modelExecutor: () => {} },
      { notificationSender: () => {} },
      { semanticEmail: true },
      { command: "powershell.exe" },
    ]) {
      assert.throws(
        () => reconcileScheduledAcquisitionTick({ ...reconcileArgs({ journalPath, grant, plan: candidatePlan({ calendar: true }) }), ...forbidden }),
        (error) => error.code === "scheduler_input_invalid",
      );
    }
  });
});

test("same-second completion cannot forge an auth park, but unresolved uncertainty blocks B", async (t) => {
  for (const category of ["authentication_required", "permission_denied",
    "rate_limited", "transient_failure", "unknown"]) {
    await withScheduler(t, async ({ journalPath, grant }) => {
      const first = reconcileScheduledAcquisitionTick(reconcileArgs({
        journalPath, grant, plan: candidatePlan({ calendar: true }), runId: "phase-A",
      }));
      assert.equal(first.status, "admitted", category);
      const original = fs.writeFileSync;
      let injected = false;
      fs.writeFileSync = function (target, ...rest) {
        if (!injected && String(target).endsWith(".scheduler-lock")) {
          injected = true;
          completeScheduledAcquisitionRun({
            journalPath, grant, runId: "phase-A", outcomeCategory: category,
            retryNotBeforeUnix: category === "rate_limited" ? NOW + 3600 : null,
            finalStateBinding: stateBinding(), nowUnix: NOW,
          });
          releaseScheduledAcquisitionSingleFlight(first.singleFlightLease);
        }
        return original.call(this, target, ...rest);
      };
      let second;
      try {
        second = reconcileScheduledAcquisitionTick(reconcileArgs({
          journalPath, grant, plan: candidatePlan({ calendar: true }),
          runId: "phase-B", now: NOW, epoch: "epoch-2",
        }));
      } finally {
        fs.writeFileSync = original;
        if (!injected) releaseIfAdmitted(first);
      }
      assert.equal(injected, true, category);
      const after = readScheduledAcquisitionJournal({
        journalPath, maxBytes: grant.journalPolicy.maxBytes,
      });
      assert.equal(after.runs.find(run => run.runId === "phase-A").outcomeProvenance,
        "synthetic_offline");
      assert.equal(after.units["calendar:grouped"].authenticationRequired, false);
      assert.equal(after.units["calendar:grouped"].authorizationBlocked, false);
      assert.equal(after.units["calendar:grouped"].rateLimitNotBeforeUnix, null);
      if (category === "unknown") {
        assert.equal(second.status, "recovery_required");
        assert.equal(second.invocationCapability, null);
        assert.equal(second.singleFlightLease, null);
        assert.equal(after.runs.length, 1);
        assert.equal(after.units["calendar:grouped"].recoveryRequired, true);
      } else {
        assert.equal(second.status, "admitted",
          "a mere synthetic label may not manufacture source park authority");
        assert.equal(after.runs.length, 2);
        assert.equal(after.runs.find(run => run.runId === "phase-B").state, "reserved");
        assert.equal(after.budgetWindow.unitAttempts["calendar:grouped"], 2);
        releaseIfAdmitted(second);
      }
      assert.equal(fs.existsSync(journalPath + ".scheduler-lock"), false);
    });
  }
});

test("atomic revision comparison refuses post-selection unit mutation without debit",async(t)=>{
  await withScheduler(t,async({journalPath,grant})=>{
    const original=fs.writeFileSync;
    let injected=false;
    fs.writeFileSync=function(target,...rest){
      if(!injected && String(target).endsWith(".write-lock")){
        injected=true;
        const value=JSON.parse(fs.readFileSync(journalPath,"utf8"));
        value.units["calendar:grouped"].authenticationRequired=true;
        // Simulate a competing durable completion between plan selection and
        // the journal mutation-lock acquisition. It deliberately keeps the
        // current same-second wall clock, stressing optimistic state revision.
        original.call(this,journalPath,JSON.stringify(value)+"\n");
      }
      return original.call(this,target,...rest);
    };
    let result;
    try{result=reconcileScheduledAcquisitionTick(reconcileArgs({
      journalPath,grant,plan:candidatePlan({calendar:true}),runId:"CAS-loser"
    }));}finally{fs.writeFileSync=original;}
    assert.equal(injected,true);
    assert.equal(result.status,"recovery_required");
    assert.equal(result.reason,"scheduler_journal_changed");
    assert.equal(result.invocationCapability,null);
    assert.equal(result.singleFlightLease,null);
    const j=readScheduledAcquisitionJournal({journalPath,maxBytes:grant.journalPolicy.maxBytes});
    assert.equal(j.runs.length,0);
    assert.equal(j.budgetWindow.attempts,0);
    assert.equal(fs.existsSync(journalPath+".scheduler-lock"),false);
    assert.equal(fs.existsSync(journalPath+".write-lock"),false);
  });
});
