import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ACADEMIC_FRESHNESS_POLICY } from "../src/freshness.js";
import {
  consumeScheduledAcquisitionInvocationCapability,
} from "../src/academic/scheduled-acquisition-admission.js";
import {
  createScheduledAcquisitionGrant,
  scheduledAcquisitionUnitDescriptor,
  SCHEDULED_ACQUISITION_POLICY_VERSION,
} from "../src/academic/scheduled-acquisition-grant.js";
import {
  markScheduledAcquisitionRunStarted,
  readScheduledAcquisitionJournal,
  recordScheduledAcquisitionRecovery,
  releaseScheduledAcquisitionSingleFlight,
} from "../src/academic/scheduled-acquisition-journal.js";
import {
  initializeScheduledAcquisitionReconciliationJournal,
  reconcileScheduledAcquisitionTick,
} from "../src/academic/scheduled-acquisition-reconciliation.js";
import {
  runScheduledAcquisitionOneCycle,
  verifyScheduledAcquisitionSyntheticSuccessor,
} from "../src/academic/scheduled-acquisition-runner.js";

const NOW = 1_800_000_000;
const REPLAY = "a".repeat(64);
const DURABLE = "b".repeat(64);
const NEXT_REPLAY = "c".repeat(64);
const NEXT_DURABLE = "d".repeat(64);
const UNIT = "calendar:grouped";

function grant({ runtimeLimitMs = 5_000 } = {}) {
  const descriptor = scheduledAcquisitionUnitDescriptor(UNIT);
  return createScheduledAcquisitionGrant({
    installationId: "install.local",
    databaseIdentity: "db.production",
    accounts: {
      moodle: "emokymai.vu.lt",
      calendar: "calendar.primary",
      gmail: "gmail.0123456789abcdef01234567",
    },
    admittedUnits: [UNIT],
    allowedOperationIds: [descriptor.operationId],
    allowedQueryIds: [descriptor.queryId],
    allowedDependencyIds: [],
    codeIdentity: "code.synthetic",
    configIdentity: "config.synthetic",
    policyIdentity: SCHEDULED_ACQUISITION_POLICY_VERSION,
    refreshMode: "on_nonfresh",
    activeFromUnix: NOW - 3600,
    expiresAtUnix: NOW + 86_400,
    paused: false,
    revoked: false,
    unitBudgets: {
      [UNIT]: { attemptLimit: 8, httpAttemptLimit: 2, oauthAttemptLimit: 1, runtimeMsLimit: runtimeLimitMs },
    },
    rollingBudget: {
      windowSeconds: 86_400,
      attemptLimit: 16,
      httpAttemptLimit: 32,
      oauthAttemptLimit: 16,
      runtimeMsLimit: Math.max(80_000, runtimeLimitMs * 4),
    },
    journalPolicy: { maxBytes: 1_048_576, maxRuns: 32, maxNoopReceipts: 8 },
  });
}

function plan({ due = true } = {}) {
  return {
    version: "current-academic-acquisition-plan-v1",
    plan: {
      version: "supervised-academic-acquisition-plan-v1",
      sourceOrder: ["moodle", "calendar", "gmail"],
      sources: [
        { source: "moodle", decision: "skip", sourceKeys: [], scopes: [] },
        {
          source: "calendar",
          decision: due ? "refresh" : "skip",
          sourceKeys: due ? ["registry", "occurrences"] : [],
          scopes: due ? ["calendar_registry", "calendar_occurrences"] : [],
        },
        { source: "gmail", decision: "skip", sourceKeys: [], scopes: [] },
      ],
    },
    initialReplayDigest: REPLAY,
    initialDurableFingerprint: DURABLE,
    evidence: {
      evaluatedAtUnix: NOW,
      moodlePolicy: ACADEMIC_FRESHNESS_POLICY.id,
    },
  };
}

function stateBinding() {
  return { replayDigest: REPLAY, durableFingerprint: DURABLE };
}

function successorBinding() {
  return { replayDigest: NEXT_REPLAY, durableFingerprint: NEXT_DURABLE };
}

function safety() {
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
  };
}

async function withFixture(t, fn, grantOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-acq2a-runner-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const journalPath = path.join(dir, "scheduler-journal.json");
  const recurringGrant = grant(grantOptions);
  initializeScheduledAcquisitionReconciliationJournal({
    journalPath,
    grant: recurringGrant,
    nowUnix: NOW - 60,
    runtimeEpoch: "epoch-1",
  });
  await fn({ dir, journalPath, recurringGrant });
}

function reconcile({ journalPath, recurringGrant, runId = "run-1", now = NOW, epoch = "epoch-1", priorLiveness = null }) {
  return reconcileScheduledAcquisitionTick({
    journalPath,
    candidatePlan: plan(),
    grant: recurringGrant,
    schedulerRunId: runId,
    runtimeIdentity: "runtime.local",
    runtimeEpoch: epoch,
    installationId: "install.local",
    databaseIdentity: "db.production",
    accounts: recurringGrant.accounts,
    codeIdentity: "code.synthetic",
    configIdentity: "config.synthetic",
    policyIdentity: SCHEDULED_ACQUISITION_POLICY_VERSION,
    initialStateBinding: stateBinding(),
    worldStateSafety: safety(),
    wallNowUnix: now,
    monotonicNowMs: 10_000,
    priorLiveness,
    globalStop: false,
    wake: { kind: "scheduled", missedTickCount: 0 },
  });
}

function runnerArgs({ journalPath, recurringGrant, reconciliation, now = NOW, executor }) {
  return {
    reconciliation,
    grant: recurringGrant,
    journalPath,
    runtimeIdentity: "runtime.local",
    installationId: "install.local",
    databaseIdentity: "db.production",
    accounts: recurringGrant.accounts,
    initialStateBinding: stateBinding(),
    policyIdentity: SCHEDULED_ACQUISITION_POLICY_VERSION,
    wallNowUnix: now,
    monotonicNowMs: 10_001,
    // Injected completion clock is sampled inside runner only after await.
    completionNowUnix: () => now,
    completionMonotonicNowMs: () => 10_001,
    completionRuntimeEpoch: () => reconciliation.invocationCapability.runtimeEpoch,
    executeSyntheticCycle: executor,
  };
}

function completedOutcome(execution, finalStateBinding = successorBinding()) {
  const successorProof = verifyScheduledAcquisitionSyntheticSuccessor({
    executionContract: execution,
    suppliedFinalStateBinding: finalStateBinding,
    observedFinalStateBinding: finalStateBinding,
  });
  return {
    status: "completed",
    failureCategory: null,
    finalStateBinding,
    successorProof,
    retryNotBeforeUnix: null,
    artifactRefs: [],
    providerCalls: 0,
    oauthCalls: 0,
    providerWriteAttempted: false,
    externalWriteAttempted: false,
    modelExecutionAttempted: false,
    notificationAttempted: false,
    semanticEmailAttempted: false,
  };
}

function failedOutcome(category, retryNotBeforeUnix = null) {
  return {
    status: category === "recovery_required" ? "recovery_required" : "failed",
    failureCategory: category,
    finalStateBinding: stateBinding(),
    successorProof: null,
    retryNotBeforeUnix,
    artifactRefs: [],
    providerCalls: 0,
    oauthCalls: 0,
    providerWriteAttempted: false,
    externalWriteAttempted: false,
    modelExecutionAttempted: false,
    notificationAttempted: false,
    semanticEmailAttempted: false,
  };
}

function recoverReservedRun({ journalPath, recurringGrant, runId, evidenceDigit = "1", nowUnix = NOW }) {
  return recordScheduledAcquisitionRecovery({
    journalPath,
    grant: recurringGrant,
    recoveryKind: "uncertain_run_reconciled",
    recoveryEvidenceDigest: evidenceDigit.repeat(64).slice(0, 64),
    operatorStateDigest: "f".repeat(64),
    runIds: [runId],
    unitIds: [UNIT],
    nowUnix,
  });
}

test("one admitted reconciliation dispatches exactly one synthetic cycle with zero retries", async (t) => {
  await withFixture(t, async ({ journalPath, recurringGrant }) => {
    const admission = reconcile({ journalPath, recurringGrant });
    let calls = 0;
    const result = await runScheduledAcquisitionOneCycle(runnerArgs({
      journalPath,
      recurringGrant,
      reconciliation: admission,
      executor: async (execution) => {
        calls += 1;
        assert.deepEqual(execution.selectedUnits, [UNIT]);
        assert.equal(execution.providerWriteAuthorized, false);
        return completedOutcome(execution);
      },
    }));
    assert.equal(calls, 1);
    assert.equal(result.status, "completed");
    assert.deepEqual(result.finalStateBinding, successorBinding());
    assert.equal(result.coordinatorRetries, 0);
    assert.equal(result.leaseReleased, true);
    assert.equal(result.providerCalls, 0);
    assert.equal(result.oauthCalls, 0);
  });
});

test("F5 samples completion only after awaited executor; delayed 120s terminal UTC anchors charged window", async (t) => {
  await withFixture(t, async ({ journalPath, recurringGrant }) => {
    const admission = reconcile({ journalPath, recurringGrant, runId: "delayed-120s" });
    let completionUtc = NOW;
    let completionMono = 10_001;
    let samples = 0;
    const result = await runScheduledAcquisitionOneCycle({
      ...runnerArgs({
        journalPath, recurringGrant, reconciliation: admission,
        executor: async () => {
          completionUtc = NOW + 120;
          completionMono += 120_000;
          return failedOutcome("rate_limited", NOW + 120 + 3_600);
        },
      }),
      completionNowUnix: () => { samples++; return completionUtc; },
      completionMonotonicNowMs: () => completionMono,
    });
    assert.equal(samples, 1);
    assert.equal(result.completionNowUnix, NOW + 120);
    assert.equal(result.outcomeCategory, "rate_limited");
    assert.equal(result.providerCalls, 0);
    const journal = readScheduledAcquisitionJournal({
      journalPath, maxBytes: recurringGrant.journalPolicy.maxBytes,
    });
    assert.equal(journal.runs.at(-1).completedAtUnix, NOW + 120);
    assert.equal(journal.budgetWindow.lastChargeAtUnix, NOW + 120);
    assert.equal(journal.units[UNIT].rateLimitNotBeforeUnix, null);
    assert.equal(journal.runs.at(-1).unitOutcomes[0].publication, "unknown");
    assert.equal(journal.runs.at(-1).outcomeProvenance, "synthetic_offline");
    assert.equal(result.leaseReleased, true);
  }, { runtimeLimitMs: 180_000 });
});

test("F5 ±3600s wall jumps, reversed monotonic, new epoch and grant expiry retain charged started run", async (t) => {
  for (const [label, endUnix, endMono, epoch] of [
    ["backward", NOW - 3600, 11_001, "epoch-1"],
    ["forward", NOW + 3600, 11_001, "epoch-1"],
    ["reverse-mono", NOW, 10_000, "epoch-1"],
    ["epoch-changed", NOW, 10_001, "epoch-foreign"],
    ["expired", NOW + 86_400, 10_001 + 86_400_000, "epoch-1"],
  ]) {
    await withFixture(t, async ({ journalPath, recurringGrant }) => {
      const id = "unsafe-" + label;
      const admission = reconcile({ journalPath, recurringGrant, runId: id });
      const result = await runScheduledAcquisitionOneCycle({
        ...runnerArgs({
          journalPath, recurringGrant, reconciliation: admission,
          executor: async () => failedOutcome("transient_failure"),
        }),
        completionNowUnix: () => endUnix,
        completionMonotonicNowMs: () => endMono,
        completionRuntimeEpoch: () => epoch,
      });
      assert.equal(result.status, "recovery_required", label);
      assert.equal(result.reason, "scheduler_clock_uncertain", label);
      assert.equal(result.leaseReleased, false);
      const journal = readScheduledAcquisitionJournal({
        journalPath, maxBytes: recurringGrant.journalPolicy.maxBytes,
      });
      assert.equal(journal.runs.at(-1).state, "started");
      assert.equal(journal.runs.at(-1).unitOutcomes.length, 0);
      assert.equal(journal.runs.at(-1).completedAtUnix, null);
      assert.equal(journal.budgetWindow.attempts, 1);
      assert.equal(journal.budgetWindow.httpAttempts, 2);
      assert.equal(journal.budgetWindow.oauthAttempts, 1);
      assert.equal(journal.budgetWindow.runtimeMs, 5000);
      assert.equal(fs.existsSync(journalPath + ".scheduler-lock"), true);
    });
  }
});

test("consumed invocation capability cannot be replayed", async (t) => {
  await withFixture(t, async ({ journalPath, recurringGrant }) => {
    const admission = reconcile({ journalPath, recurringGrant });
    consumeScheduledAcquisitionInvocationCapability({
      capability: admission.invocationCapability,
      grant: recurringGrant,
      runtimeIdentity: "runtime.local",
      installationId: "install.local",
      databaseIdentity: "db.production",
      accounts: recurringGrant.accounts,
      candidatePlanDigest: admission.candidatePlanDigest,
      effectivePlanDigest: admission.effectivePlanDigest,
      initialStateBinding: stateBinding(),
      policyIdentity: SCHEDULED_ACQUISITION_POLICY_VERSION,
      wallNowUnix: NOW,
      monotonicNowMs: 10_001,
    });
    assert.throws(
      () => consumeScheduledAcquisitionInvocationCapability({
        capability: admission.invocationCapability,
        grant: recurringGrant,
        runtimeIdentity: "runtime.local",
        installationId: "install.local",
        databaseIdentity: "db.production",
        accounts: recurringGrant.accounts,
        candidatePlanDigest: admission.candidatePlanDigest,
        effectivePlanDigest: admission.effectivePlanDigest,
        initialStateBinding: stateBinding(),
        policyIdentity: SCHEDULED_ACQUISITION_POLICY_VERSION,
        wallNowUnix: NOW,
        monotonicNowMs: 10_002,
      }),
      (error) => error.code === "invocation_capability_reused",
    );
    releaseScheduledAcquisitionSingleFlight(admission.singleFlightLease);
  });
});

test("candidate/effective/state/account substitutions invalidate capability before executor", async (t) => {
  await withFixture(t, async ({ journalPath, recurringGrant }) => {
    for (const [index, mutation] of [
      { candidatePlanDigest: "f".repeat(64) },
      { effectivePlanDigest: "e".repeat(64) },
      { initialStateBinding: { replayDigest: "f".repeat(64), durableFingerprint: DURABLE } },
      { accounts: { ...recurringGrant.accounts, gmail: "gmail.ffffffffffffffffffffffff" } },
    ].entries()) {
      const runId = `run-${index}`;
      const admission = reconcile({ journalPath, recurringGrant, runId });
      assert.throws(
        () => consumeScheduledAcquisitionInvocationCapability({
          capability: admission.invocationCapability,
          grant: recurringGrant,
          runtimeIdentity: "runtime.local",
          installationId: "install.local",
          databaseIdentity: "db.production",
          accounts: recurringGrant.accounts,
          candidatePlanDigest: admission.candidatePlanDigest,
          effectivePlanDigest: admission.effectivePlanDigest,
          initialStateBinding: stateBinding(),
          policyIdentity: SCHEDULED_ACQUISITION_POLICY_VERSION,
          wallNowUnix: NOW,
          monotonicNowMs: 10_001,
          ...mutation,
        }),
        (error) => error.code === "invocation_capability_binding_changed",
      );
      releaseScheduledAcquisitionSingleFlight(admission.singleFlightLease);
      recoverReservedRun({ journalPath, recurringGrant, runId, evidenceDigit: String(index + 1) });
      const protectedJournal = readScheduledAcquisitionJournal({
        journalPath, maxBytes: recurringGrant.journalPolicy.maxBytes,
      });
      assert.equal(protectedJournal.units[UNIT].recoveryRequired, true);
      recordScheduledAcquisitionRecovery({
        journalPath, grant: recurringGrant, recoveryKind: "world_state_recovered",
        recoveryEvidenceDigest: "e".repeat(64),
        operatorStateDigest: "f".repeat(64),
        runIds: [], unitIds: [UNIT], nowUnix: NOW,
      });
      assert.equal(readScheduledAcquisitionJournal({
        journalPath, maxBytes: recurringGrant.journalPolicy.maxBytes,
      }).units[UNIT].recoveryRequired, false);
    }
  });
});

test("synthetic transient failure remains pre-dispatch diagnostic with no unproven backoff", async (t) => {
  await withFixture(t, async ({ journalPath, recurringGrant }) => {
    const admission = reconcile({ journalPath, recurringGrant });
    let calls = 0;
    const result = await runScheduledAcquisitionOneCycle(runnerArgs({
      journalPath,
      recurringGrant,
      reconciliation: admission,
      executor: async () => {
        calls += 1;
        return failedOutcome("transient_failure");
      },
    }));
    assert.equal(calls, 1);
    assert.equal(result.status, "stopped");
    assert.equal(result.outcomeCategory, "transient_failure");
    assert.equal(result.coordinatorRetries, 0);
    const journal = readScheduledAcquisitionJournal({ journalPath, maxBytes: recurringGrant.journalPolicy.maxBytes });
    assert.equal(journal.units[UNIT].nextAttemptNotBeforeUnix, null);
    assert.equal(journal.runs.at(-1).outcomeProvenance, "synthetic_offline");
    assert.equal(journal.runs.at(-1).unitOutcomes[0].disposition, "blocked_pre_dispatch");
    assert.equal(journal.runs.at(-1).unitOutcomes[0].providerContact, "unknown");
    assert.equal(journal.budgetWindow.httpAttempts, 2, "charged reservation is not refunded");
  });
});

test("untrusted synthetic rate-limit does not create provider backoff or a verified rate limit", async (t) => {
  await withFixture(t, async ({ journalPath, recurringGrant }) => {
    const admission = reconcile({ journalPath, recurringGrant });
    const retryAt = NOW + 7200;
    await runScheduledAcquisitionOneCycle(runnerArgs({
      journalPath,
      recurringGrant,
      reconciliation: admission,
      executor: async () => failedOutcome("rate_limited", retryAt),
    }));
    const next = reconcile({ journalPath, recurringGrant, runId: "run-next", now: NOW + 3600, epoch: "epoch-2" });
    const calendar = next.effectivePlan.units.find((entry) => entry.unitId === UNIT);
    assert.equal(calendar.disposition, "due",
      "synthetic failure cannot fabricate a provider rate-limit park");
    assert.equal(calendar.nextEligibleAtUnix, null);
    assert.ok(next.invocationCapability, "budget remains charged but provider park is not minted");
    releaseScheduledAcquisitionSingleFlight(next.singleFlightLease);
  });
});

test("synthetic auth claim cannot park provider; ambiguous recovery blocks future admission", async (t) => {
  for (const category of ["authentication_required", "recovery_required", "unknown"]) {
    await withFixture(t, async ({ journalPath, recurringGrant }) => {
      const admission = reconcile({ journalPath, recurringGrant });
      const result = await runScheduledAcquisitionOneCycle(runnerArgs({
        journalPath,
        recurringGrant,
        reconciliation: admission,
        executor: async () => failedOutcome(category),
      }));
      assert.equal(result.executorCalls, 1);
      const next = reconcile({ journalPath, recurringGrant, runId: `next-${category}`, now: NOW + 60, epoch: "epoch-2" });
      const disposition = next.effectivePlan.units.find((entry) => entry.unitId === UNIT).disposition;
      if (category === "authentication_required") {
        assert.notEqual(disposition, "authentication_required");
        assert.ok(next.invocationCapability);
        releaseScheduledAcquisitionSingleFlight(next.singleFlightLease);
      } else {
        assert.equal(next.invocationCapability, null);
        assert.equal(disposition, "recovery_required");
        assert.equal(next.status, "recovery_required");
      }
    });
  }
});

test("crash after reservation before dispatch preserves consumed budget and unresolved authority", async (t) => {
  await withFixture(t, async ({ journalPath, recurringGrant }) => {
    const admission = reconcile({ journalPath, recurringGrant, runId: "crash-reserved" });
    const before = readScheduledAcquisitionJournal({ journalPath, maxBytes: recurringGrant.journalPolicy.maxBytes });
    assert.equal(before.runs[0].state, "reserved");
    assert.equal(before.budgetWindow.attempts, 1);

    const next = reconcile({
      journalPath,
      recurringGrant,
      runId: "after-crash",
      epoch: "epoch-2",
      priorLiveness: { state: "recovered", runId: "crash-reserved" },
    });
    assert.equal(next.status, "recovery_required");
    assert.equal(next.invocationCapability, null);
  });
});

test("crash after dispatch observation leaves started attempt unresolved across restart", async (t) => {
  await withFixture(t, async ({ journalPath, recurringGrant }) => {
    const admission = reconcile({ journalPath, recurringGrant, runId: "crash-started" });
    markScheduledAcquisitionRunStarted({
      journalPath,
      grant: recurringGrant,
      runId: "crash-started",
      runtimeEpoch: "epoch-1",
      nowUnix: NOW,
    });
    const journal = readScheduledAcquisitionJournal({ journalPath, maxBytes: recurringGrant.journalPolicy.maxBytes });
    assert.equal(journal.runs[0].state, "started");
    const next = reconcile({
      journalPath,
      recurringGrant,
      runId: "after-started",
      epoch: "epoch-2",
      priorLiveness: { state: "recovered", runId: "crash-started" },
    });
    assert.equal(next.status, "recovery_required");
    assert.equal(next.invocationCapability, null);
  });
});

test("explicit recovered state records uncertain attempt and requires fresh planning before re-entry", async (t) => {
  await withFixture(t, async ({ journalPath, recurringGrant }) => {
    reconcile({ journalPath, recurringGrant, runId: "crash-run" });
    const lockPath = `${journalPath}.scheduler-lock`;
    assert.equal(fs.existsSync(lockPath), true);

    recordScheduledAcquisitionRecovery({
      journalPath,
      grant: recurringGrant,
      recoveryKind: "uncertain_run_reconciled",
      recoveryEvidenceDigest: "c".repeat(64),
      operatorStateDigest: "d".repeat(64),
      runIds: ["crash-run"],
      unitIds: [UNIT],
      nowUnix: NOW + 10,
    });
    const next = reconcile({
      journalPath,
      recurringGrant,
      runId: "fresh-plan",
      now: NOW + 11,
      epoch: "epoch-2",
      priorLiveness: { state: "recovered", runId: "crash-run" },
    });
    assert.equal(next.status, "recovery_required");
    const journal = readScheduledAcquisitionJournal({ journalPath, maxBytes: recurringGrant.journalPolicy.maxBytes });
    assert.equal(journal.runs.some((run) => run.uncertain === true), true);
    assert.equal(next.singleFlightLease, null);
  });
});

test("forbidden synthetic effects are not granted execution authority", async (t) => {
  await withFixture(t, async ({ journalPath, recurringGrant }) => {
    const admission = reconcile({ journalPath, recurringGrant });
    const result = await runScheduledAcquisitionOneCycle(runnerArgs({
      journalPath,
      recurringGrant,
      reconciliation: admission,
      executor: async (execution) => ({ ...completedOutcome(execution), providerWriteAttempted: true }),
    }));
    assert.notEqual(result.status, "completed");
    assert.equal(result.providerWriteAuthorized, false);
    assert.equal(result.externalWriteAuthorized, false);
    assert.equal(result.modelExecutionAuthorized, false);
    assert.equal(result.notificationAuthorized, false);
    assert.equal(result.semanticEmailAuthorized, false);
  });
});

test("runner rejects arbitrary command/model/notification hooks at its boundary", async (t) => {
  await withFixture(t, async ({ journalPath, recurringGrant }) => {
    const admission = reconcile({ journalPath, recurringGrant });
    for (const extra of [
      { command: "cmd.exe" },
      { providerWrite: () => {} },
      { modelExecutor: () => {} },
      { notifier: () => {} },
    ]) {
      await assert.rejects(
        () => runScheduledAcquisitionOneCycle({
          ...runnerArgs({ journalPath, recurringGrant, reconciliation: admission, executor: async (execution) => completedOutcome(execution) }),
          ...extra,
        }),
        (error) => error.code === "scheduler_runner_input_invalid",
      );
    }
    releaseScheduledAcquisitionSingleFlight(admission.singleFlightLease);
  });
});

test("plain fake successor proof cannot produce completed accounting", async (t) => {
  await withFixture(t, async ({ journalPath, recurringGrant }) => {
    const admission = reconcile({ journalPath, recurringGrant, runId: "fake-successor" });
    const fakeProof = {
      version: "scheduled-acquisition-successor-proof-v1",
      schedulerRunId: "fake-successor",
      candidatePlanDigest: admission.candidatePlanDigest,
      effectivePlanDigest: admission.effectivePlanDigest,
      initialStateBinding: stateBinding(),
      finalStateBinding: successorBinding(),
    };
    const result = await runScheduledAcquisitionOneCycle(runnerArgs({
      journalPath,
      recurringGrant,
      reconciliation: admission,
      executor: async () => ({ ...failedOutcome("unknown"), status: "completed", failureCategory: null, finalStateBinding: successorBinding(), successorProof: fakeProof }),
    }));
    assert.notEqual(result.status, "completed");
    assert.equal(result.outcomeCategory, "malformed_result");
    const journal = readScheduledAcquisitionJournal({ journalPath, maxBytes: recurringGrant.journalPolicy.maxBytes });
    assert.notEqual(journal.runs.at(-1).outcomeCategory, "completed");
  });
});

test("unchanged successor is rejected before a completion proof can exist", async (t) => {
  await withFixture(t, async ({ journalPath, recurringGrant }) => {
    const admission = reconcile({ journalPath, recurringGrant, runId: "unchanged-successor" });
    const result = await runScheduledAcquisitionOneCycle(runnerArgs({
      journalPath,
      recurringGrant,
      reconciliation: admission,
      executor: async (execution) => {
        assert.throws(
          () => verifyScheduledAcquisitionSyntheticSuccessor({
            executionContract: execution,
            suppliedFinalStateBinding: stateBinding(),
            observedFinalStateBinding: stateBinding(),
          }),
          (error) => error.code === "scheduler_successor_unchanged",
        );
        return failedOutcome("malformed_result");
      },
    }));
    assert.notEqual(result.status, "completed");
  });
});

test("substituted supplied successor cannot be verified against observed successor", async (t) => {
  await withFixture(t, async ({ journalPath, recurringGrant }) => {
    const admission = reconcile({ journalPath, recurringGrant, runId: "substituted-successor" });
    const result = await runScheduledAcquisitionOneCycle(runnerArgs({
      journalPath,
      recurringGrant,
      reconciliation: admission,
      executor: async (execution) => {
        assert.throws(
          () => verifyScheduledAcquisitionSyntheticSuccessor({
            executionContract: execution,
            suppliedFinalStateBinding: successorBinding(),
            observedFinalStateBinding: { replayDigest: "e".repeat(64), durableFingerprint: NEXT_DURABLE },
          }),
          (error) => error.code === "scheduler_successor_verification_mismatch",
        );
        return failedOutcome("malformed_result");
      },
    }));
    assert.notEqual(result.status, "completed");
  });
});
