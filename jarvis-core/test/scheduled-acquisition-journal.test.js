import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { sha256 } from "../src/canonical.js";
import {
  createScheduledAcquisitionGrant,
  scheduledAcquisitionUnitDescriptor,
  SCHEDULED_ACQUISITION_POLICY_VERSION,
  SCHEDULED_ACQUISITION_UNIT_ORDER,
} from "../src/academic/scheduled-acquisition-grant.js";
import {
  acquireScheduledAcquisitionSingleFlight,
  completeScheduledAcquisitionRun,
  initializeScheduledAcquisitionJournal,
  inspectScheduledAcquisitionBudget,
  inspectScheduledAcquisitionMutationLock,
  inspectScheduledAcquisitionUnitState,
  markScheduledAcquisitionRunStarted,
  readScheduledAcquisitionJournal,
  recordScheduledAcquisitionNoopReceipt,
  recordScheduledAcquisitionRecovery,
  recoverScheduledAcquisitionMutationLock,
  releaseScheduledAcquisitionSingleFlight,
  reserveScheduledAcquisitionRun,
  stableJitterSeconds,
  SCHEDULED_ACQUISITION_MUTATION_LOCK_VERSION,
} from "../src/academic/scheduled-acquisition-journal.js";

const NOW = 1_800_000_000;
const REPLAY = "a".repeat(64);
const DURABLE = "b".repeat(64);
const CANDIDATE = "c".repeat(64);
const EFFECTIVE = "d".repeat(64);
const UNIT = "calendar:grouped";
const SECOND_UNIT = "gmail:health_receipts";

function makeGrant(overrides = {}) {
  const admittedUnits = overrides.admittedUnits || [UNIT];
  const descriptors = admittedUnits.map((unitId) => scheduledAcquisitionUnitDescriptor(unitId));
  return createScheduledAcquisitionGrant({
    installationId: "install.local",
    databaseIdentity: "db.production",
    accounts: {
      moodle: "emokymai.vu.lt",
      calendar: "calendar.primary",
      gmail: "gmail.0123456789abcdef01234567",
    },
    admittedUnits,
    allowedOperationIds: descriptors.map((entry) => entry.operationId),
    allowedQueryIds: descriptors.map((entry) => entry.queryId),
    allowedDependencyIds: [...new Set(descriptors.flatMap((entry) => entry.dependencies))],
    codeIdentity: "code.synthetic",
    configIdentity: "config.synthetic",
    policyIdentity: SCHEDULED_ACQUISITION_POLICY_VERSION,
    refreshMode: "on_nonfresh",
    activeFromUnix: NOW - 60,
    expiresAtUnix: NOW + 604_800,
    paused: false,
    revoked: false,
    unitBudgets: Object.fromEntries(admittedUnits.map((unitId) => [unitId, {
      attemptLimit: 8,
      httpAttemptLimit: 2,
      oauthAttemptLimit: 1,
      runtimeMsLimit: 5_000,
    }])),
    rollingBudget: {
      windowSeconds: 86_400,
      attemptLimit: 16,
      httpAttemptLimit: 32,
      oauthAttemptLimit: 16,
      runtimeMsLimit: 100_000,
    },
    journalPolicy: { maxBytes: 1_048_576, maxRuns: 32, maxNoopReceipts: 4 },
    ...overrides,
  });
}

function stateBinding() {
  return { replayDigest: REPLAY, durableFingerprint: DURABLE };
}

async function withJournal(t, fn, grant = makeGrant()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-acq2a-journal-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const journalPath = path.join(dir, "scheduler-journal.json");
  initializeScheduledAcquisitionJournal({
    journalPath,
    installationId: grant.installationId,
    databaseIdentity: grant.databaseIdentity,
    policyIdentity: grant.policyIdentity,
    grantRef: grant.grantRef,
    nowUnix: NOW,
    runtimeEpoch: "epoch-1",
    maxBytes: grant.journalPolicy.maxBytes,
  });
  await fn({ dir, journalPath, grant });
}

function reserve(journalPath, grant, runId, nowUnix = NOW, unitIds = [UNIT]) {
  return reserveScheduledAcquisitionRun({
    journalPath,
    grant,
    runId,
    runtimeEpoch: "epoch-1",
    unitIds,
    candidatePlanDigest: CANDIDATE,
    effectivePlanDigest: EFFECTIVE,
    initialStateBinding: stateBinding(),
    nowUnix,
  });
}

function recoveryArgs({ journalPath, grant, recoveryKind, runIds = [], unitIds = [UNIT], nowUnix = NOW + 20 }) {
  return {
    journalPath,
    grant,
    recoveryKind,
    recoveryEvidenceDigest: "e".repeat(64),
    operatorStateDigest: "f".repeat(64),
    runIds,
    unitIds,
    nowUnix,
  };
}

test("journal is isolated, identity-bound and restart-readable", async (t) => {
  await withJournal(t, async ({ journalPath, grant }) => {
    const before = readScheduledAcquisitionJournal({ journalPath, maxBytes: grant.journalPolicy.maxBytes });
    assert.equal(before.version, "scheduled-acquisition-journal-v3");
    assert.equal(before.grantRef, grant.grantRef);
    assert.equal(before.databaseIdentity, "db.production");
    assert.equal(before.budgetWindow.attempts, 0);

    const after = initializeScheduledAcquisitionJournal({
      journalPath,
      installationId: grant.installationId,
      databaseIdentity: grant.databaseIdentity,
      policyIdentity: grant.policyIdentity,
      grantRef: grant.grantRef,
      nowUnix: NOW + 10,
      runtimeEpoch: "epoch-2",
      maxBytes: grant.journalPolicy.maxBytes,
    });
    assert.equal(after.budgetWindow.attempts, 0);
    assert.equal(after.runtimeEpoch, "epoch-1");
  });
});

test("v3 multi-unit claims are canonical and never trusted publication/auth authority", async (t) => {
  const selected = ["moodle:capabilities", "calendar:grouped", "gmail:health_receipts"];
  const grant = makeGrant({ admittedUnits: selected });
  await withJournal(t, async ({ journalPath }) => {
    reserve(journalPath, grant, "mixed-v3", NOW, [...selected].reverse());
    const B = { replayDigest: "e".repeat(64), durableFingerprint: "f".repeat(64) };
    const common = {
      retryNotBeforeUnix: null, evidenceRefs: [],
      httpAttempts: null, oauthAttempts: null,
      initialStateBinding: stateBinding(), finalStateBinding: null,
    };
    const outcomes = [
      {
        ...common, unitId: "moodle:capabilities", disposition: "completed",
        dispatch: "dispatched", providerContact: "attempted",
        publication: "verified_published", errorCode: null,
        httpAttempts: 1, oauthAttempts: 0,
        evidenceRefs: ["sha256:" + "1".repeat(64)], finalStateBinding: B,
      },
      {
        ...common, unitId: "calendar:grouped", disposition: "failed",
        dispatch: "dispatched", providerContact: "attempted",
        publication: "not_published_attested", errorCode: "authentication_required",
        httpAttempts: 1, oauthAttempts: null, initialStateBinding: B,
      },
      {
        ...common, unitId: "gmail:health_receipts", disposition: "selected_not_executed",
        dispatch: "not_dispatched", providerContact: "unknown",
        publication: "unknown", errorCode: null, httpAttempts: 0,
        oauthAttempts: null, initialStateBinding: B,
      },
    ];
    const result = completeScheduledAcquisitionRun({
      journalPath, grant, runId: "mixed-v3", outcomeCategory: "unknown",
      finalStateBinding: null, nowUnix: NOW + 120,
      unitOutcomes: [outcomes[2], outcomes[0], outcomes[1]],
      cycleStatus: "stopped",
    });
    assert.equal(result.outcomeProvenance, "untrusted_claim");
    assert.equal(result.recoveryRequired, true,
      "untrusted completed publication must not mint provider freshness");
    const journal = readScheduledAcquisitionJournal({
      journalPath, maxBytes: grant.journalPolicy.maxBytes,
    });
    const run = journal.runs[0];
    assert.equal(run.uncertain, true);
    assert.deepEqual(run.unitOutcomes.map(x => x.unitId), selected);
    assert.deepEqual(run.unitOutcomes.map(x => x.disposition),
      ["completed", "failed", "selected_not_executed"]);
    assert.equal(run.unitOutcomes[0].publication, "verified_published");
    assert.equal(run.unitOutcomes[2].httpAttempts, 0);
    assert.equal(run.unitOutcomes[2].oauthAttempts, null);
    assert.equal(run.completedAtUnix, NOW + 120);
    for (const id of selected) {
      assert.equal(journal.units[id].recoveryRequired, true);
      assert.equal(journal.units[id].authenticationRequired, false);
      assert.equal(journal.units[id].nextAttemptNotBeforeUnix, null);
      assert.equal(journal.budgetWindow.unitAttempts[id], 1);
    }
    assert.equal(journal.units["gmail:health_receipts"].lastOutcome, null,
      "global recovery must not label selected-but-never-dispatched unit failed");
    assert.equal(journal.units["gmail:health_receipts"].lastCompletedAtUnix, null,
      "never-dispatched unit cannot acquire a synthetic completion timestamp");
    assert.equal(journal.units["calendar:grouped"].lastOutcome, "recovery_required");
    assert.equal(journal.budgetWindow.attempts, 3);
    assert.equal(journal.budgetWindow.httpAttempts, 6);
    assert.equal(journal.budgetWindow.oauthAttempts, 3);
    assert.equal(journal.budgetWindow.lastChargeAtUnix, NOW + 120);
  }, grant);
});

test("global synthetic unknown blocks all selected units without manufacturing failures", async (t) => {
  const selected = [UNIT, SECOND_UNIT];
  const grant = makeGrant({ admittedUnits: selected });
  await withJournal(t, async ({ journalPath }) => {
    reserve(journalPath, grant, "synthetic-unknown", NOW, selected);
    completeScheduledAcquisitionRun({
      journalPath, grant, runId: "synthetic-unknown", outcomeCategory: "unknown",
      finalStateBinding: stateBinding(), nowUnix: NOW + 1,
    });
    const journal = readScheduledAcquisitionJournal({
      journalPath, maxBytes: grant.journalPolicy.maxBytes,
    });
    assert.equal(journal.runs[0].uncertain, true);
    assert.deepEqual(journal.runs[0].unitOutcomes.map(x => x.disposition),
      ["uncertain", "selected_not_executed"]);
    for (const unitId of selected) {
      assert.equal(journal.units[unitId].recoveryRequired, true);
      assert.equal(inspectScheduledAcquisitionUnitState({
        journal, unitId, nowUnix: NOW + 1,
      }).disposition, "recovery_required");
    }
    assert.equal(journal.units[SECOND_UNIT].lastOutcome, null);
    assert.equal(journal.units[SECOND_UNIT].lastCompletedAtUnix, null);
    assert.equal(journal.units[SECOND_UNIT].authenticationRequired, false);
    assert.equal(journal.budgetWindow.attempts, 2);
    assert.equal(journal.budgetWindow.httpAttempts, 4);
    assert.equal(journal.budgetWindow.oauthAttempts, 2);
  }, grant);
});

test("v3 independent nullable contact counts require explicit recovery, positive counts contradict unknown", async (t) => {
  for (const [httpAttempts, oauthAttempts] of [[0, null], [null, 0], [null, null]]) {
    await withJournal(t, async ({ journalPath, grant }) => {
      reserve(journalPath, grant, "clock-uncertain");
      const unit = {
        unitId: UNIT, disposition: "uncertain", dispatch: "unknown",
        providerContact: "unknown", publication: "unknown",
        errorCode: "provider_contact_uncertain", retryNotBeforeUnix: null,
        httpAttempts, oauthAttempts, evidenceRefs: [],
        initialStateBinding: stateBinding(), finalStateBinding: null,
      };
      completeScheduledAcquisitionRun({
        journalPath, grant, runId: "clock-uncertain",
        outcomeCategory: "recovery_required", finalStateBinding: null,
        nowUnix: NOW + 1, unitOutcomes: [unit], cycleStatus: "recovery_required",
      });
      const journal = readScheduledAcquisitionJournal({
        journalPath, maxBytes: grant.journalPolicy.maxBytes,
      });
      assert.equal(journal.runs[0].unitOutcomes[0].httpAttempts, httpAttempts);
      assert.equal(journal.runs[0].unitOutcomes[0].oauthAttempts, oauthAttempts);
      assert.equal(journal.runs[0].unitOutcomes[0].retryNotBeforeUnix, null);
      assert.equal(journal.units[UNIT].recoveryRequired, true);
      assert.equal(journal.budgetWindow.httpAttempts, 2);
      assert.equal(journal.budgetWindow.oauthAttempts, 1);
    });
  }
  await withJournal(t, async ({ journalPath, grant }) => {
    reserve(journalPath, grant, "invalid-unknown");
    const before = fs.readFileSync(journalPath);
    const unit = {
      unitId: UNIT, disposition: "uncertain", dispatch: "unknown",
      providerContact: "unknown", publication: "unknown",
      errorCode: "provider_contact_uncertain", retryNotBeforeUnix: null,
      httpAttempts: 1, oauthAttempts: null, evidenceRefs: [],
      initialStateBinding: stateBinding(), finalStateBinding: null,
    };
    assert.throws(() => completeScheduledAcquisitionRun({
      journalPath, grant, runId: "invalid-unknown",
      outcomeCategory: "recovery_required", finalStateBinding: null,
      nowUnix: NOW + 1, unitOutcomes: [unit], cycleStatus: "recovery_required",
    }), { code: "scheduled_acquisition_unit_outcome_invalid" });
    assert.deepEqual(fs.readFileSync(journalPath), before);
    assert.equal(inspectScheduledAcquisitionMutationLock({ journalPath }), null);
  });
});

test("v3 terminal evidence headroom fails BEFORE a ten-unit reservation charge", async (t) => {
  const grant = makeGrant({
    admittedUnits: [...SCHEDULED_ACQUISITION_UNIT_ORDER],
    journalPolicy: { maxBytes: 16_384, maxRuns: 32, maxNoopReceipts: 4 },
  });
  await withJournal(t, async ({ journalPath }) => {
    const before = fs.readFileSync(journalPath);
    assert.throws(
      () => reserve(journalPath, grant, "full-capacity", NOW,
        [...SCHEDULED_ACQUISITION_UNIT_ORDER]),
      { code: "scheduler_journal_capacity_exhausted" },
    );
    assert.deepEqual(fs.readFileSync(journalPath), before);
    assert.equal(inspectScheduledAcquisitionMutationLock({ journalPath }), null);
    const journal = readScheduledAcquisitionJournal({
      journalPath, maxBytes: grant.journalPolicy.maxBytes,
    });
    assert.equal(journal.budgetWindow.attempts, 0);
    assert.equal(journal.runs.length, 0);
  }, grant);
});

test("v3 forged successful publication remains an untrusted diagnostic and cannot clear recovery", async (t) => {
  await withJournal(t, async ({ journalPath, grant }) => {
    reserve(journalPath, grant, "claimed-success");
    completeScheduledAcquisitionRun({
      journalPath, grant, runId: "claimed-success",
      outcomeCategory: "completed", finalStateBinding: {
        replayDigest: "e".repeat(64), durableFingerprint: "f".repeat(64),
      },
      nowUnix: NOW + 1, cycleStatus: "completed",
      unitOutcomes: [{
        unitId: UNIT, disposition: "completed", dispatch: "dispatched",
        providerContact: "attempted", publication: "verified_published",
        errorCode: null, retryNotBeforeUnix: null, httpAttempts: 1,
        oauthAttempts: 0, evidenceRefs: ["sha256:" + "1".repeat(64)],
        initialStateBinding: stateBinding(),
        finalStateBinding: { replayDigest: "e".repeat(64), durableFingerprint: "f".repeat(64) },
      }],
    });
    const j = readScheduledAcquisitionJournal({
      journalPath, maxBytes: grant.journalPolicy.maxBytes,
    });
    assert.equal(j.runs[0].outcomeProvenance, "untrusted_claim");
    assert.equal(j.runs[0].uncertain, true);
    assert.equal(j.units[UNIT].recoveryRequired, true);
    assert.equal(j.units[UNIT].lastOutcome, "recovery_required");
    assert.equal(j.units[UNIT].authenticationRequired, false);
    assert.equal(j.units[UNIT].nextAttemptNotBeforeUnix, null);
    assert.equal(j.budgetWindow.attempts, 1);
  });
});

test("atomic pre-dispatch reservation consumes durable attempt/request/OAuth/runtime budgets", async (t) => {
  await withJournal(t, async ({ journalPath, grant }) => {
    reserve(journalPath, grant, "run-1");
    const journal = readScheduledAcquisitionJournal({ journalPath, maxBytes: grant.journalPolicy.maxBytes });
    assert.equal(journal.runs[0].state, "reserved");
    assert.equal(journal.budgetWindow.attempts, 1);
    assert.equal(journal.budgetWindow.httpAttempts, 2);
    assert.equal(journal.budgetWindow.oauthAttempts, 1);
    assert.equal(journal.budgetWindow.runtimeMs, 5_000);
    assert.equal(journal.budgetWindow.unitAttempts[UNIT], 1);
  });
});

test("unresolved reservation survives restart and prevents a second reservation", async (t) => {
  await withJournal(t, async ({ journalPath, grant }) => {
    reserve(journalPath, grant, "run-1");
    assert.throws(
      () => reserveScheduledAcquisitionRun({
        journalPath,
        grant,
        runId: "run-2",
        runtimeEpoch: "epoch-2",
        unitIds: [UNIT],
        candidatePlanDigest: CANDIDATE,
        effectivePlanDigest: EFFECTIVE,
        initialStateBinding: stateBinding(),
        nowUnix: NOW + 60,
      }),
      (error) => error.code === "scheduler_attempt_unresolved",
    );
    const journal = readScheduledAcquisitionJournal({ journalPath, maxBytes: grant.journalPolicy.maxBytes });
    assert.equal(journal.budgetWindow.attempts, 1);
  });
});

test("synthetic failure cannot fabricate provider backoff; conservative charges and jitter formula persist", async (t) => {
  await withJournal(t, async ({ journalPath, grant }) => {
    for (let index = 0; index < 6; index++) {
      const now = NOW + index;
      const runId = "untrusted-" + index;
      reserve(journalPath, grant, runId, now);
      markScheduledAcquisitionRunStarted({ journalPath, grant, runId, runtimeEpoch: "epoch-1", nowUnix: now });
      completeScheduledAcquisitionRun({
        journalPath, grant, runId, outcomeCategory: "transient_failure",
        finalStateBinding: stateBinding(), nowUnix: now,
      });
      const journal = readScheduledAcquisitionJournal({ journalPath, maxBytes: grant.journalPolicy.maxBytes });
      const unit = journal.units[UNIT];
      assert.equal(unit.failureStreak, 0);
      assert.equal(unit.nextAttemptNotBeforeUnix, null);
      assert.equal(unit.lastOutcome, null);
      assert.equal(journal.runs.at(-1).outcomeProvenance, "synthetic_offline");
      assert.equal(journal.runs.at(-1).unitOutcomes[0].disposition, "blocked_pre_dispatch");
      assert.equal(journal.runs.at(-1).unitOutcomes[0].providerContact, "unknown");
      assert.equal(journal.budgetWindow.unitAttempts[UNIT], index + 1);
      const jitter = stableJitterSeconds({
        grantRef: grant.grantRef, unitId: UNIT,
        failureStreak: index + 1, baseSeconds: 900,
      });
      assert.ok(jitter >= 0 && jitter <= 90);
    }
  }, makeGrant({
    unitBudgets: { [UNIT]: { attemptLimit: 16, httpAttemptLimit: 0, oauthAttemptLimit: 0, runtimeMsLimit: 1 } },
    rollingBudget: { windowSeconds: 604800, attemptLimit: 32, httpAttemptLimit: 0, oauthAttemptLimit: 0, runtimeMsLimit: 32 },
  }));
});

test("untrusted synthetic rate-limit does not mint a real provider retry floor", async (t) => {
  await withJournal(t, async ({ journalPath, grant }) => {
    reserve(journalPath, grant, "run-1");
    completeScheduledAcquisitionRun({
      journalPath, grant, runId: "run-1", outcomeCategory: "rate_limited",
      finalStateBinding: stateBinding(), retryNotBeforeUnix: NOW + 7200, nowUnix: NOW,
    });
    const journal = readScheduledAcquisitionJournal({ journalPath, maxBytes: grant.journalPolicy.maxBytes });
    assert.equal(journal.runs[0].unitOutcomes[0].retryNotBeforeUnix, null);
    assert.equal(journal.runs[0].unitOutcomes[0].errorCode, "rate_limited");
    assert.equal(journal.units[UNIT].rateLimitNotBeforeUnix, null);
    assert.equal(inspectScheduledAcquisitionUnitState({
      journal, unitId: UNIT, nowUnix: NOW + 3600,
    }).disposition, "eligible");
    assert.equal(journal.budgetWindow.httpAttempts, 2);
    assert.equal(journal.budgetWindow.oauthAttempts, 1);
  });
});

test("untrusted synthetic authentication category does not park real credentials or accept fake reauthorization", async (t) => {
  await withJournal(t, async ({ journalPath, grant }) => {
    reserve(journalPath, grant, "run-auth");
    completeScheduledAcquisitionRun({
      journalPath, grant, runId: "run-auth",
      outcomeCategory: "authentication_required", finalStateBinding: stateBinding(), nowUnix: NOW,
    });
    const journal = readScheduledAcquisitionJournal({ journalPath, maxBytes: grant.journalPolicy.maxBytes });
    assert.equal(journal.units[UNIT].authenticationRequired, false);
    assert.equal(journal.runs[0].unitOutcomes[0].errorCode, "authentication_required");
    assert.throws(
      () => recordScheduledAcquisitionRecovery(
        recoveryArgs({ journalPath, grant, recoveryKind: "authentication_reauthorized" }),
      ), { code: "scheduled_acquisition_recovery_state_mismatch" },
    );
  });
});

test("untrusted synthetic permission denial cannot grant a provider permission park", async (t) => {
  await withJournal(t, async ({ journalPath, grant }) => {
    reserve(journalPath, grant, "run-permission");
    completeScheduledAcquisitionRun({
      journalPath, grant, runId: "run-permission",
      outcomeCategory: "permission_denied", finalStateBinding: stateBinding(), nowUnix: NOW,
    });
    const journal = readScheduledAcquisitionJournal({ journalPath, maxBytes: grant.journalPolicy.maxBytes });
    assert.equal(journal.units[UNIT].authorizationBlocked, false);
    assert.equal(journal.runs[0].unitOutcomes[0].errorCode, "permission_denied");
    assert.throws(
      () => recordScheduledAcquisitionRecovery(recoveryArgs({
        journalPath, grant, recoveryKind: "permission_reauthorized",
      })), { code: "scheduled_acquisition_recovery_state_mismatch" },
    );
  });
});

test("partial or empty recovery evidence cannot resolve a multi-unit uncertain run", async (t) => {
  const grant = makeGrant({ admittedUnits: [UNIT, SECOND_UNIT] });
  await withJournal(t, async ({ journalPath }) => {
    reserve(journalPath, grant, "multi-run", NOW, [UNIT, SECOND_UNIT]);
    for (const [runIds, unitIds] of [
      [[], [UNIT, SECOND_UNIT]],
      [["multi-run"], []],
      [["multi-run"], [UNIT]],
    ]) {
      assert.throws(
        () => recordScheduledAcquisitionRecovery(recoveryArgs({
          journalPath,
          grant,
          recoveryKind: "uncertain_run_reconciled",
          runIds,
          unitIds,
        })),
        (error) => error.code === "scheduled_acquisition_recovery_scope_mismatch",
      );
      const journal = readScheduledAcquisitionJournal({ journalPath, maxBytes: grant.journalPolicy.maxBytes });
      assert.equal(journal.runs[0].state, "reserved");
    }

    recordScheduledAcquisitionRecovery(recoveryArgs({
      journalPath,
      grant,
      recoveryKind: "uncertain_run_reconciled",
      runIds: ["multi-run"],
      unitIds: [UNIT, SECOND_UNIT],
    }));
    const journal = readScheduledAcquisitionJournal({ journalPath, maxBytes: grant.journalPolicy.maxBytes });
    assert.equal(journal.runs[0].state, "completed");
    assert.equal(journal.runs[0].uncertain, true);
    assert.equal(journal.runs[0].outcomeCategory, "unknown");
  }, grant);
});

test("per-unit and rolling budgets fail closed and survive restart", async (t) => {
  const grant = makeGrant({
    unitBudgets: { [UNIT]: { attemptLimit: 1, httpAttemptLimit: 1, oauthAttemptLimit: 1, runtimeMsLimit: 1000 } },
    rollingBudget: { windowSeconds: 86_400, attemptLimit: 1, httpAttemptLimit: 1, oauthAttemptLimit: 1, runtimeMsLimit: 1000 },
  });
  await withJournal(t, async ({ journalPath }) => {
    reserve(journalPath, grant, "run-1");
    completeScheduledAcquisitionRun({ journalPath, grant, runId: "run-1", outcomeCategory: "completed", finalStateBinding: stateBinding(), nowUnix: NOW });
    const journal = readScheduledAcquisitionJournal({ journalPath, maxBytes: grant.journalPolicy.maxBytes });
    const budget = inspectScheduledAcquisitionBudget({ journal, grant, unitIds: [UNIT], nowUnix: NOW + 1 });
    assert.equal(budget.allowed, false);
    assert.match(budget.reason, /budget_exhausted$/);
  }, grant);
});

test("corrupt or unexpectedly missing accounting state never resets authority", async (t) => {
  await withJournal(t, async ({ journalPath, grant }) => {
    const value = JSON.parse(fs.readFileSync(journalPath, "utf8"));
    delete value.budgetWindow.oauthAttempts;
    fs.writeFileSync(journalPath, JSON.stringify(value));
    assert.throws(
      () => readScheduledAcquisitionJournal({ journalPath, maxBytes: grant.journalPolicy.maxBytes }),
      (error) => error.code === "scheduled_acquisition_journal_corrupt",
    );
    fs.unlinkSync(journalPath);
    assert.throws(() => readScheduledAcquisitionJournal({ journalPath, maxBytes: grant.journalPolicy.maxBytes }));
  });
});

test("scheduler single-flight admits one winner, defers known active and fails closed on ambiguity", async (t) => {
  await withJournal(t, async ({ journalPath }) => {
    const first = acquireScheduledAcquisitionSingleFlight({ journalPath, runId: "run-1", runtimeEpoch: "epoch-1", nowUnix: NOW });
    assert.equal(first.acquired, true);
    const active = acquireScheduledAcquisitionSingleFlight({ journalPath, runId: "run-2", runtimeEpoch: "epoch-1", nowUnix: NOW, priorLiveness: { state: "active", runId: "run-1" } });
    assert.equal(active.acquired, false);
    assert.equal(active.reason, "scheduler_invocation_active");
    assert.equal(active.recoveryRequired, false);
    const ambiguous = acquireScheduledAcquisitionSingleFlight({ journalPath, runId: "run-3", runtimeEpoch: "epoch-2", nowUnix: NOW });
    assert.equal(ambiguous.acquired, false);
    assert.equal(ambiguous.recoveryRequired, true);
    assert.equal(releaseScheduledAcquisitionSingleFlight(first.lease).released, true);
  });
});

test("explicit recovered liveness can clear scheduler-owned residue but never by age", async (t) => {
  await withJournal(t, async ({ journalPath }) => {
    const first = acquireScheduledAcquisitionSingleFlight({ journalPath, runId: "run-old", runtimeEpoch: "epoch-old", nowUnix: NOW });
    assert.equal(first.acquired, true);
    const recovered = acquireScheduledAcquisitionSingleFlight({
      journalPath,
      runId: "run-new",
      runtimeEpoch: "epoch-new",
      nowUnix: NOW + 86400,
      priorLiveness: { state: "recovered", runId: "run-old" },
    });
    assert.equal(recovered.acquired, true);
    releaseScheduledAcquisitionSingleFlight(recovered.lease);
  });
});

test("journal mutation-lock crash residue requires exact liveness recovery and is never age-reclaimed", async (t) => {
  await withJournal(t, async ({ journalPath, grant }) => {
    const mutationId = "mutation.crashed";
    const lockPath = `${journalPath}.write-lock`;
    fs.writeFileSync(lockPath, JSON.stringify({
      version: SCHEDULED_ACQUISITION_MUTATION_LOCK_VERSION,
      journalPathHash: sha256(path.resolve(journalPath)),
      mutationId,
    }) + "\n");

    assert.equal(inspectScheduledAcquisitionMutationLock({ journalPath }).mutationId, mutationId);
    assert.throws(
      () => recordScheduledAcquisitionNoopReceipt({
        journalPath,
        grant,
        runId: "blocked-mutation",
        candidatePlanDigest: CANDIDATE,
        effectivePlanDigest: EFFECTIVE,
        reason: "all_sources_fresh",
        nowUnix: NOW + 86_400,
      }),
      (error) => error.code === "scheduled_acquisition_journal_mutation_liveness_ambiguous",
    );
    assert.equal(fs.existsSync(lockPath), true);

    const active = recoverScheduledAcquisitionMutationLock({
      journalPath,
      maxBytes: grant.journalPolicy.maxBytes,
      priorLiveness: { state: "active", mutationId },
    });
    assert.equal(active.recovered, false);
    assert.equal(active.recoveryRequired, false);
    assert.equal(fs.existsSync(lockPath), true);

    const mismatched = recoverScheduledAcquisitionMutationLock({
      journalPath,
      maxBytes: grant.journalPolicy.maxBytes,
      priorLiveness: { state: "recovered", mutationId: "mutation.other" },
    });
    assert.equal(mismatched.recoveryRequired, true);
    assert.equal(fs.existsSync(lockPath), true);

    const recovered = recoverScheduledAcquisitionMutationLock({
      journalPath,
      maxBytes: grant.journalPolicy.maxBytes,
      priorLiveness: { state: "recovered", mutationId },
    });
    assert.equal(recovered.recovered, true);
    assert.equal(fs.existsSync(lockPath), false);
  });
});

test("routine no-op receipt retention is deterministically bounded", async (t) => {
  await withJournal(t, async ({ journalPath, grant }) => {
    for (let index = 0; index < 12; index += 1) {
      recordScheduledAcquisitionNoopReceipt({
        journalPath,
        grant,
        runId: `noop-${index}`,
        candidatePlanDigest: CANDIDATE,
        effectivePlanDigest: EFFECTIVE,
        reason: "all_sources_fresh",
        nowUnix: NOW + index,
      });
    }
    const journal = readScheduledAcquisitionJournal({ journalPath, maxBytes: grant.journalPolicy.maxBytes });
    assert.equal(journal.receipts.length, grant.journalPolicy.maxNoopReceipts);
    assert.equal(journal.receipts.at(-1).runId, "noop-11");
  });
});

test("v3 byte-identically refuses v1, v2, unknown and malformed existing journals", async (t) => {
  for (const version of ["scheduled-acquisition-journal-v1", "scheduled-acquisition-journal-v2", "future-v7"]) {
    await withJournal(t, async ({ journalPath, grant }) => {
      const legacy = JSON.parse(fs.readFileSync(journalPath, "utf8"));
      legacy.version = version;
      fs.writeFileSync(journalPath, JSON.stringify(legacy));
      const bytes = fs.readFileSync(journalPath);
      for (const operation of [
        () => readScheduledAcquisitionJournal({ journalPath, maxBytes: grant.journalPolicy.maxBytes }),
        () => initializeScheduledAcquisitionJournal({
          journalPath, installationId: grant.installationId,
          databaseIdentity: grant.databaseIdentity, policyIdentity: grant.policyIdentity,
          grantRef: grant.grantRef, nowUnix: NOW + 1,
          runtimeEpoch: "epoch-new", maxBytes: grant.journalPolicy.maxBytes,
        }),
        () => reserve(journalPath, grant, "must-refuse"),
      ]) {
        assert.throws(operation);
        assert.deepEqual(fs.readFileSync(journalPath), bytes, "legacy journal bytes changed");
      }
    });
  }
});

test("conservative trailing accounting holds charges across anchored boundary and long execution", async(t)=>{
  const grant=makeGrant({
    unitBudgets:{[UNIT]:{attemptLimit:8,httpAttemptLimit:1,oauthAttemptLimit:1,runtimeMsLimit:1000}},
    rollingBudget:{windowSeconds:60,attemptLimit:1,httpAttemptLimit:1,oauthAttemptLimit:1,runtimeMsLimit:1000},
  });
  await withJournal(t,async({journalPath})=>{
    reserve(journalPath,grant,"long-run",NOW);
    markScheduledAcquisitionRunStarted({journalPath,grant,runId:"long-run",runtimeEpoch:"epoch-1",nowUnix:NOW+59});
    const pending=readScheduledAcquisitionJournal({journalPath,maxBytes:grant.journalPolicy.maxBytes});
    assert.equal(inspectScheduledAcquisitionBudget({journal:pending,grant,unitIds:[UNIT],nowUnix:NOW+120}).allowed,false,
      "unresolved attempt was discharged by window rollover");
    completeScheduledAcquisitionRun({journalPath,grant,runId:"long-run",
      outcomeCategory:"completed",finalStateBinding:stateBinding(),nowUnix:NOW+121});
    for(const at of [NOW+59,NOW+60,NOW+120,NOW+180]){
      const j=readScheduledAcquisitionJournal({journalPath,maxBytes:grant.journalPolicy.maxBytes});
      assert.equal(inspectScheduledAcquisitionBudget({journal:j,grant,unitIds:[UNIT],nowUnix:at}).allowed,false,
        "charge vanished before terminal completion + full window");
    }
    const before=readScheduledAcquisitionJournal({journalPath,maxBytes:grant.journalPolicy.maxBytes});
    assert.equal(before.budgetWindow.lastChargeAtUnix,NOW+121);
    assert.equal(inspectScheduledAcquisitionBudget({journal:before,grant,unitIds:[UNIT],nowUnix:NOW+181}).allowed,true);
    assert.equal(readScheduledAcquisitionJournal({journalPath,maxBytes:grant.journalPolicy.maxBytes}).budgetWindow.attempts,1,
      "read-only inspection mutated durable accounting");
    reserve(journalPath,grant,"after-safe-window",NOW+181);
    assert.equal(readScheduledAcquisitionJournal({journalPath,maxBytes:grant.journalPolicy.maxBytes}).budgetWindow.attempts,1);
  },grant);
});

test("essential uncertain proof wins count capacity and overflow fails before durable debit",async(t)=>{
  const grant=makeGrant({
    unitBudgets:{[UNIT]:{attemptLimit:40,httpAttemptLimit:0,oauthAttemptLimit:0,runtimeMsLimit:1}},
    rollingBudget:{windowSeconds:86400,attemptLimit:40,httpAttemptLimit:0,oauthAttemptLimit:0,runtimeMsLimit:100},
    journalPolicy:{maxBytes:1048576,maxRuns:16,maxNoopReceipts:4}
  });
  await withJournal(t,async({journalPath})=>{
    for(let i=0;i<15;i++){
      const at=NOW+i*2;
      reserve(journalPath,grant,"uncertain-"+i,at);
      recordScheduledAcquisitionRecovery(recoveryArgs({
        journalPath,grant,recoveryKind:"uncertain_run_reconciled",
        runIds:["uncertain-"+i],nowUnix:at+1
      }));
      // Reviewable recovery may reopen eligibility, never erase the
      // protected uncertain run's evidence or its conservative budget.
      recordScheduledAcquisitionRecovery(recoveryArgs({
        journalPath,grant,recoveryKind:"world_state_recovered",
        unitIds:[UNIT],nowUnix:at+1
      }));
    }
    reserve(journalPath,grant,"ordinary",NOW+30);
    completeScheduledAcquisitionRun({
      journalPath,grant,runId:"ordinary",outcomeCategory:"completed",
      finalStateBinding:stateBinding(),nowUnix:NOW+30
    });
    reserve(journalPath,grant,"sixteenth-protected",NOW+31);
    let j=readScheduledAcquisitionJournal({journalPath,maxBytes:grant.journalPolicy.maxBytes});
    assert.equal(j.runs.length,16);
    assert.equal(j.runs.filter(run=>run.uncertain).length,15);
    assert.ok(!j.runs.some(run=>run.runId==="ordinary"),"ordinary retention displaced protected proof");
    recordScheduledAcquisitionRecovery(recoveryArgs({
      journalPath,grant,recoveryKind:"uncertain_run_reconciled",
      runIds:["sixteenth-protected"],nowUnix:NOW+32
    }));
    recordScheduledAcquisitionRecovery(recoveryArgs({
      journalPath,grant,recoveryKind:"world_state_recovered",
      unitIds:[UNIT],nowUnix:NOW+32
    }));
    const bytes=fs.readFileSync(journalPath);
    assert.throws(()=>reserve(journalPath,grant,"denied-17",NOW+33),
      error=>error.code==="scheduler_journal_capacity_exhausted");
    assert.deepEqual(fs.readFileSync(journalPath),bytes);
    j=readScheduledAcquisitionJournal({journalPath,maxBytes:grant.journalPolicy.maxBytes});
    assert.equal(j.runs.filter(run=>run.uncertain).length,16);
    assert.equal(j.runs.some(run=>run.runId==="denied-17"),false);
  },grant);
});

test("byte capacity fails atomically instead of deleting uncertain records",async(t)=>{
  const grant=makeGrant({
    unitBudgets:{[UNIT]:{attemptLimit:40,httpAttemptLimit:0,oauthAttemptLimit:0,runtimeMsLimit:1}},
    rollingBudget:{windowSeconds:86400,attemptLimit:40,httpAttemptLimit:0,oauthAttemptLimit:0,runtimeMsLimit:100},
    journalPolicy:{maxBytes:16384,maxRuns:32,maxNoopReceipts:1}
  });
  await withJournal(t,async({journalPath})=>{
    let count=0,failed=false;
    for(let i=0;i<30;i++){
      const before=fs.readFileSync(journalPath);
      try{reserve(journalPath,grant,"byte-"+i,NOW+i*2);}
      catch(error){
        assert.ok(["scheduler_journal_capacity_exhausted","scheduled_acquisition_journal_budget_exceeded"].includes(error.code));
        assert.deepEqual(fs.readFileSync(journalPath),before);
        failed=true;break;
      }
      recordScheduledAcquisitionRecovery(recoveryArgs({
        journalPath,grant,recoveryKind:"uncertain_run_reconciled",
        runIds:["byte-"+i],nowUnix:NOW+i*2+1
      }));
      recordScheduledAcquisitionRecovery(recoveryArgs({
        journalPath,grant,recoveryKind:"world_state_recovered",
        unitIds:[UNIT],nowUnix:NOW+i*2+1
      }));
      count++;
    }
    assert.ok(failed && count>0,"bounded fixture never reached a storage ceiling");
    const j=readScheduledAcquisitionJournal({journalPath,maxBytes:grant.journalPolicy.maxBytes});
    assert.equal(j.runs.length,count);
    assert.ok(j.runs.every(run=>run.uncertain));
  },grant);
});

test("atomic reservation validates unit block even without a caller revision digest",async(t)=>{
  await withJournal(t,async({journalPath,grant})=>{
    reserve(journalPath,grant,"auth-seed");
    completeScheduledAcquisitionRun({journalPath,grant,runId:"auth-seed",
      outcomeCategory:"recovery_required",finalStateBinding:stateBinding(),nowUnix:NOW});
    const before=fs.readFileSync(journalPath);
    assert.throws(()=>reserve(journalPath,grant,"stale-selected",NOW+1),
      e=>e.code==="scheduler_unit_no_longer_eligible");
    assert.deepEqual(fs.readFileSync(journalPath),before);
  });
});

// T4-A1 G1: immutable historical v3 semantics coexist with the separately
// attested disposable-only trusted Moodle terminal.
test("G1 trusted provenance requires exact one-unit completed dimensions in existing v3 validator", async t => {
  const { createOfflineTrustedMoodleSession, runOfflineTrustedMoodleReadOnce,
    inspectOfflineTrustedMoodleJournal } = await import("../src/academic/scheduled-acquisition-moodle-trusted-cycle.js");
  const { disposeTrustedMoodleDisposableWorkspace, completeTrustedMoodleVerifiedRun } =
    await import("../src/academic/scheduled-acquisition-journal.js");
  process.env.JARVIS_OPERATION_MODE="halt";
  process.env.JARVIS_ALLOW_NETWORK="false";
  const session=createOfflineTrustedMoodleSession();
  t.after(()=>disposeTrustedMoodleDisposableWorkspace(session));
  const r=await runOfflineTrustedMoodleReadOnce({session,nowUnix:NOW});
  assert.equal(r.status,"completed");
  const run=inspectOfflineTrustedMoodleJournal(session).runs[0];
  assert.equal(run.outcomeProvenance,"trusted_moodle_verified");
  assert.equal(run.uncertain,false);
  assert.throws(()=>completeTrustedMoodleVerifiedRun({session,witness:{},receipt:{},
    grant:{},nowUnix:NOW+10,cycle:{status:"completed"}}),{code:"trusted_moodle_witness_invalid"});
  // A serialized journal record is not a witness: editing the provenance
  // without matching verified terminal dimensions must fail closed on read.
  const forged=JSON.parse(fs.readFileSync(r.journalPath,"utf8"));
  forged.runs[0].unitOutcomes[0].httpAttempts=0;
  fs.writeFileSync(r.journalPath,JSON.stringify(forged));
  assert.throws(()=>inspectOfflineTrustedMoodleJournal(session),{code:"scheduled_acquisition_journal_corrupt"});
});

test("G1 journal mutation lock failure conserves charged unresolved started run", async t=>{
  const { createOfflineTrustedMoodleSession, runOfflineTrustedMoodleReadOnce,
    inspectOfflineTrustedMoodleJournal } = await import("../src/academic/scheduled-acquisition-moodle-trusted-cycle.js");
  const { disposeTrustedMoodleDisposableWorkspace } = await import("../src/academic/scheduled-acquisition-journal.js");
  process.env.JARVIS_OPERATION_MODE="halt";
  process.env.JARVIS_ALLOW_NETWORK="false";
  const session=createOfflineTrustedMoodleSession();
  t.after(()=>disposeTrustedMoodleDisposableWorkspace(session));
  const r=await runOfflineTrustedMoodleReadOnce({session,nowUnix:NOW,beforeJournal:({journalPath})=>{
    fs.writeFileSync(`${journalPath}.write-lock`,"untrusted-race-lock");
  }});
  assert.equal(r.status,"recovery_required");
  assert.equal(r.httpAttempts,1);
  const journal=inspectOfflineTrustedMoodleJournal(session);
  assert.equal(journal.runs[0].state,"started");
  assert.equal(journal.budgetWindow.httpAttempts,1);
  assert.equal(journal.runs[0].outcomeProvenance,null);
});

// Main HQ 8: the journal's trusted terminal must check the on-disk scheduler
// lock inside its mutation lock; a fixture success envelope is not authority.
test("G1 trusted journal terminal rejects malformed scheduler lock before commit", async t => {
  const { createOfflineTrustedMoodleSession, runOfflineTrustedMoodleReadOnce,
    inspectOfflineTrustedMoodleJournal } = await import("../src/academic/scheduled-acquisition-moodle-trusted-cycle.js");
  const { disposeTrustedMoodleDisposableWorkspace } = await import("../src/academic/scheduled-acquisition-journal.js");
  process.env.JARVIS_OPERATION_MODE="halt";
  process.env.JARVIS_ALLOW_NETWORK="false";
  const session=createOfflineTrustedMoodleSession();
  t.after(()=>disposeTrustedMoodleDisposableWorkspace(session));
  const outcome=await runOfflineTrustedMoodleReadOnce({session,nowUnix:NOW,beforeJournal:({journalPath})=>{
    fs.writeFileSync(`${journalPath}.scheduler-lock`,"{invalid");
  }});
  assert.equal(outcome.status,"recovery_required");
  assert.equal(outcome.reason,"scheduler_single_flight_release_uncertain");
  assert.equal(outcome.httpAttempts,1);
  assert.equal(outcome.lifecycleRecoveryRequired,true);
  assert.equal(fs.readFileSync(`${outcome.journalPath}.scheduler-lock`,"utf8"),"{invalid");
  const journal=inspectOfflineTrustedMoodleJournal(session);
  assert.equal(journal.runs.length,1);
  assert.equal(journal.runs[0].state,"started");
  assert.equal(journal.runs[0].outcomeProvenance,null);
  assert.equal(journal.budgetWindow.httpAttempts,1);
  assert.equal(journal.budgetWindow.attempts,1);
  assert.equal(journal.units["moodle:capabilities"].lastOutcome,null);
  const repeat=await runOfflineTrustedMoodleReadOnce({session,nowUnix:NOW+2});
  assert.equal(repeat.status,"recovery_required");
  assert.equal(repeat.httpAttempts,0);
  assert.equal(inspectOfflineTrustedMoodleJournal(session).runs.length,1);
});

// A synthetic/untrusted terminal never gains a new verified provenance just
// because the validated on-disk journal contains that new allowed domain.
test("G1 trusted single-flight gate does not promote legacy untrusted claims", async t => {
  await withJournal(t,async ({journalPath,grant})=>{
    reserve(journalPath,grant,"legacy-untrusted");
    markScheduledAcquisitionRunStarted({journalPath,grant,runId:"legacy-untrusted",runtimeEpoch:"epoch-1",nowUnix:NOW+1});
    completeScheduledAcquisitionRun({journalPath,grant,runId:"legacy-untrusted",outcomeCategory:"completed",
      nowUnix:NOW+2,finalStateBinding:stateBinding()});
    const run=readScheduledAcquisitionJournal({journalPath,maxBytes:grant.journalPolicy.maxBytes}).runs[0];
    assert.equal(run.outcomeProvenance,"synthetic_offline");
    assert.notEqual(run.outcomeProvenance,"trusted_moodle_verified");
    assert.equal(run.unitOutcomes[0].publication,"unknown");
  });
});
