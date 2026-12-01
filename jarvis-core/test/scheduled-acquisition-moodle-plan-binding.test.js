import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { canonicalJson, sha256 } from "../src/canonical.js";
import { ACADEMIC_FRESHNESS_POLICY } from "../src/freshness.js";
import { buildSupervisedAcademicAcquisitionPlan } from "../src/academic/supervised-acquisition-cycle.js";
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
import { releaseScheduledAcquisitionSingleFlight } from "../src/academic/scheduled-acquisition-journal.js";
import {
  deriveUntrustedScheduledMoodlePlanBinding,
  SCHEDULED_ACQUISITION_MOODLE_PLAN_BINDING_VERSION,
} from "../src/academic/scheduled-acquisition-moodle-plan-binding.js";

const NOW = 1_800_000_000;
const REPLAY = "a".repeat(64);
const DURABLE = "b".repeat(64);
const MOODLE_KEYS = Object.keys(ACADEMIC_FRESHNESS_POLICY.sources);
const INITIAL = Object.freeze({ replayDigest: REPLAY, durableFingerprint: DURABLE });
const ACCOUNT = "emokymai.vu.lt";

function grantFor(admittedUnits = [...SCHEDULED_ACQUISITION_UNIT_ORDER]) {
  const descriptors = admittedUnits.map((unitId) => scheduledAcquisitionUnitDescriptor(unitId));
  const unique = (items) => [...new Set(items)];
  return createScheduledAcquisitionGrant({
    installationId: "synthetic.installation",
    databaseIdentity: "synthetic.database",
    accounts: { moodle: ACCOUNT, calendar: "synthetic.calendar", gmail: "synthetic.gmail" },
    admittedUnits,
    allowedOperationIds: unique(descriptors.map((d) => d.operationId)),
    allowedQueryIds: unique(descriptors.map((d) => d.queryId)),
    allowedDependencyIds: unique(descriptors.flatMap((d) => d.dependencies)),
    codeIdentity: "synthetic.code",
    configIdentity: "synthetic.config",
    policyIdentity: SCHEDULED_ACQUISITION_POLICY_VERSION,
    refreshMode: "on_nonfresh",
    activeFromUnix: NOW - 3600,
    expiresAtUnix: NOW + 604800,
    paused: false,
    revoked: false,
    unitBudgets: Object.fromEntries(admittedUnits.map((id) => [id, {
      attemptLimit: 10, httpAttemptLimit: 2, oauthAttemptLimit: 1, runtimeMsLimit: 5000,
    }])),
    rollingBudget: {
      windowSeconds: 86400, attemptLimit: 100,
      httpAttemptLimit: 200, oauthAttemptLimit: 100, runtimeMsLimit: 1000000,
    },
    journalPolicy: { maxBytes: 1048576, maxRuns: 128, maxNoopReceipts: 32 },
  });
}

function candidateFor(keys, { calendar = false, gmail = false } = {}) {
  const moodleKeys = MOODLE_KEYS.filter((key) => keys.includes(key));
  const plan = buildSupervisedAcademicAcquisitionPlan({
    moodleRefreshSources: moodleKeys,
    calendarRegistryDue: calendar,
    gmailDue: gmail,
  });
  // Independent current-plan envelope is deliberately data-only, not branded.
  return {
    version: "current-academic-acquisition-plan-v1",
    plan: structuredClone(plan),
    initialReplayDigest: REPLAY,
    initialDurableFingerprint: DURABLE,
    evidence: { evaluatedAtUnix: NOW, providerContentUsedAsAuthority: false },
  };
}

function deepClone(value) {
  return structuredClone(value);
}

function bindingArgs(candidatePlan, reconciliation, overrides = {}) {
  return {
    candidatePlan,
    reconciliation,
    expectedRunId: "synthetic-run",
    sourceAccount: ACCOUNT,
    initialStateBinding: { ...INITIAL },
    ...overrides,
  };
}

async function withAdmitted(t, { keys = ["courses", "capabilities", "assignments"], admittedUnits } = {}, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-c2b2p-"));
  const journalPath = path.join(dir, "journal.json");
  const grant = grantFor(admittedUnits);
  initializeScheduledAcquisitionReconciliationJournal({
    journalPath, grant, nowUnix: NOW - 60, runtimeEpoch: "synthetic-epoch",
  });
  const candidatePlan = candidateFor(keys);
  const reconciliation = reconcileScheduledAcquisitionTick({
    journalPath,
    candidatePlan,
    grant,
    schedulerRunId: "synthetic-run",
    runtimeIdentity: "synthetic.runtime",
    runtimeEpoch: "synthetic-epoch",
    installationId: grant.installationId,
    databaseIdentity: grant.databaseIdentity,
    accounts: grant.accounts,
    codeIdentity: grant.codeIdentity,
    configIdentity: grant.configIdentity,
    policyIdentity: grant.policyIdentity,
    initialStateBinding: { ...INITIAL },
    worldStateSafety: {
      version: "scheduled-acquisition-world-state-safety-v1",
      integrityOk: true, replayMatched: true, replayDigest: REPLAY,
      durableFingerprint: DURABLE, ownerPresent: false, publicationPresent: false,
      writeLeasePresent: false, recoveryRequired: false,
    },
    wallNowUnix: NOW,
    monotonicNowMs: 10000,
    globalStop: false,
    wake: { kind: "scheduled", missedTickCount: 0 },
  });
  t.after(() => {
    try {
      if (reconciliation.singleFlightLease) {
        releaseScheduledAcquisitionSingleFlight(reconciliation.singleFlightLease);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  await fn({ candidatePlan, reconciliation, grant, journalPath });
}

function rejects(args) {
  assert.throws(() => deriveUntrustedScheduledMoodlePlanBinding(args), {
    code: "scheduled_acquisition_moodle_plan_binding_invalid",
  });
}

test("real offline scheduler admitted reconciliation binds three distinct identity domains, no authority", async (t) => {
  await withAdmitted(t, {}, async ({ candidatePlan, reconciliation }) => {
    assert.equal(reconciliation.status, "admitted");
    const result = deriveUntrustedScheduledMoodlePlanBinding(bindingArgs(candidatePlan, reconciliation));
    assert.equal(result.version, SCHEDULED_ACQUISITION_MOODLE_PLAN_BINDING_VERSION);
    assert.equal(result.trust, "untrusted");
    assert.equal(result.authoritative, false);
    assert.equal(result.providerReadAuthorized, false);
    assert.equal(result.providerWriteAuthorized, false);
    assert.equal(result.sourcePlanDigest, null);
    assert.equal(result.schedulerCandidatePlanDigest, sha256(candidatePlan));
    assert.equal(result.schedulerEffectivePlanDigest, sha256(reconciliation.effectivePlan));
    assert.deepEqual(result.selectedUnitIds, [
      "moodle:capabilities", "moodle:courses", "moodle:assignments",
    ]);
    // ACQ-1 policy order is different from ACQ-2A unit order.
    assert.deepEqual(result.sourcePlanInputs.sourceKeys, ["courses", "assignments", "capabilities"]);
    assert.deepEqual(result.sourcePlanInputs.scopes, [
      "active_courses", "active_assignments", "source_capabilities",
    ]);
    assert.deepEqual(result.selectedMoodleUnits.map((x) => x.operationId), [
      "moodle.capabilities.read", "moodle.courses.read", "moodle.assignments.read",
    ]);
    assert.equal(result.sourcePlanInputs.cycleId, "synthetic-run");
    assert.equal(result.sourcePlanInputs.sourceAccount, ACCOUNT);
    assert.deepEqual(result.initialStateBinding, INITIAL);
    assert.notEqual(canonicalJson(result.sourcePlanInputs), canonicalJson(candidatePlan));
    assert.notEqual(canonicalJson(result.sourcePlanInputs), canonicalJson(reconciliation.effectivePlan));
    for (const item of [
      result, result.selectedUnitIds, result.selectedMoodleUnits,
      result.selectedMoodleUnits[0], result.selectedMoodleUnits[2].dependencies,
      result.initialStateBinding, result.sourcePlanInputs,
      result.sourcePlanInputs.sourceKeys, result.sourcePlanInputs.scopes,
    ]) assert.equal(Object.isFrozen(item), true);
    assert.throws(() => result.selectedUnitIds.push("calendar:grouped"), TypeError);
  });
});

test("partially admitted effective plan drops blocked candidates, not their policy scopes", async (t) => {
  await withAdmitted(t, {
    admittedUnits: ["moodle:capabilities", "moodle:courses"],
  }, async ({ candidatePlan, reconciliation }) => {
    assert.equal(reconciliation.status, "admitted");
    assert.equal(reconciliation.effectivePlan.units[2].disposition, "authorization_blocked");
    const result = deriveUntrustedScheduledMoodlePlanBinding(bindingArgs(candidatePlan, reconciliation));
    assert.deepEqual(result.selectedUnitIds, ["moodle:capabilities", "moodle:courses"]);
    assert.deepEqual(result.sourcePlanInputs.sourceKeys, ["courses", "capabilities"]);
    assert.deepEqual(result.sourcePlanInputs.scopes, ["active_courses", "source_capabilities"]);
    assert.notEqual(result.schedulerCandidatePlanDigest, result.schedulerEffectivePlanDigest);
  });
});

test("dependency-blocked candidate stays excluded; due independent Moodle unit survives", async (t) => {
  await withAdmitted(t, {
    admittedUnits: ["moodle:courses", "moodle:assignments"],
  }, async ({ candidatePlan, reconciliation }) => {
    assert.equal(reconciliation.status, "admitted");
    assert.equal(reconciliation.effectivePlan.units[0].disposition, "authorization_blocked");
    assert.equal(reconciliation.effectivePlan.units[2].disposition, "dependency_blocked");
    const output = deriveUntrustedScheduledMoodlePlanBinding(bindingArgs(candidatePlan, reconciliation));
    assert.deepEqual(output.selectedUnitIds, ["moodle:courses"]);
    assert.deepEqual(output.sourcePlanInputs.sourceKeys, ["courses"]);
  });
});

test("fresh dependencies are descriptors, not automatic refresh candidates", async (t) => {
  await withAdmitted(t, { keys: ["announcements"] }, async ({ candidatePlan, reconciliation }) => {
    const output = deriveUntrustedScheduledMoodlePlanBinding(bindingArgs(candidatePlan, reconciliation));
    assert.deepEqual(output.selectedUnitIds, ["moodle:announcements"]);
    assert.deepEqual(output.selectedMoodleUnits[0].dependencies, [
      "moodle:capabilities", "moodle:courses",
    ]);
    assert.deepEqual(output.sourcePlanInputs.sourceKeys, ["announcements"]);
  });
});

test("reject wrong run/account/World State binding/unsupported input authority", async (t) => {
  await withAdmitted(t, {}, async ({ candidatePlan, reconciliation }) => {
    const args = bindingArgs(candidatePlan, reconciliation);
    rejects({ ...args, expectedRunId: "other-run" });
    rejects({ ...args, sourceAccount: "other.account" });
    rejects({ ...args, initialStateBinding: { ...INITIAL, replayDigest: "c".repeat(64) } });
    rejects({ ...args, initialStateBinding: { ...INITIAL, durableFingerprint: "c".repeat(64) } });
    rejects({ ...args, authoritative: true });
    rejects({ ...args, sourcePlanDigest: sha256({ fake: true }) });
    rejects({ ...args, trust: "trusted" });
  });
});

test("reject forged candidate digest and independently recompute effective digest", async (t) => {
  await withAdmitted(t, {}, async ({ candidatePlan, reconciliation }) => {
    const a = bindingArgs(candidatePlan, reconciliation);
    rejects({ ...a, reconciliation: { ...reconciliation, candidatePlanDigest: "d".repeat(64) } });
    rejects({ ...a, reconciliation: { ...reconciliation, effectivePlanDigest: "d".repeat(64) } });
    rejects({ ...a, reconciliation: { ...reconciliation, effectivePlan: {
      ...reconciliation.effectivePlan, candidatePlanDigest: "e".repeat(64),
    } } });
    const plan = deepClone(candidatePlan);
    plan.evidence.evaluatedAtUnix += 1;
    rejects({ ...a, candidatePlan: plan });
    const forged = deepClone(reconciliation.effectivePlan);
    forged.units[0].reason = "forged";
    rejects({ ...a, reconciliation: {
      ...reconciliation, effectivePlan: forged, effectivePlanDigest: sha256(forged),
    } });
  });
});

test("reject added Calendar/Gmail/unknown/reordered Moodle work", async (t) => {
  await withAdmitted(t, {}, async ({ candidatePlan, reconciliation }) => {
    const a = bindingArgs(candidatePlan, reconciliation);
    for (const flags of [{ calendar: true }, { gmail: true }]) {
      rejects({ ...a, candidatePlan: candidateFor(["courses", "capabilities", "assignments"], flags) });
    }
    const unknown = deepClone(candidatePlan);
    unknown.plan.sources[0].sourceKeys.push("unknown-source");
    unknown.plan.sources[0].scopes.push("unknown-scope");
    rejects({ ...a, candidatePlan: unknown });
    const reordered = deepClone(candidatePlan);
    reordered.plan.sources[0].sourceKeys.reverse();
    reordered.plan.sources[0].scopes.reverse();
    rejects({ ...a, candidatePlan: reordered });
    const duplicate = deepClone(candidatePlan);
    duplicate.plan.sources[0].sourceKeys.push("courses");
    duplicate.plan.sources[0].scopes.push("active_courses");
    rejects({ ...a, candidatePlan: duplicate });
    const extra = deepClone(candidatePlan);
    extra.plan.sources.push({ source: "unknown", decision: "refresh", sourceKeys: [], scopes: [] });
    rejects({ ...a, candidatePlan: extra });
  });
});

test("reject forged effective extra/duplicate/reordered/noncandidate work and operation/query", async (t) => {
  await withAdmitted(t, {}, async ({ candidatePlan, reconciliation }) => {
    const args = bindingArgs(candidatePlan, reconciliation);
    const mutate = (edit) => {
      const effectivePlan = deepClone(reconciliation.effectivePlan);
      edit(effectivePlan);
      rejects({ ...args, reconciliation: {
        ...reconciliation, effectivePlan,
        effectivePlanDigest: sha256(effectivePlan),
      } });
    };
    mutate((p) => p.units.push(deepClone(p.units[0])));
    mutate((p) => [p.units[0], p.units[1]] = [p.units[1], p.units[0]]);
    mutate((p) => p.units[0].unitId = "unknown:evil");
    mutate((p) => p.units[0].operationId = "moodle.admin.write");
    mutate((p) => p.units[0].queryId = "moodle:forged");
    mutate((p) => p.units[2].dependencies = []);
    mutate((p) => p.units[8].disposition = "due");
    mutate((p) => p.units[8].candidate = true);
    mutate((p) => p.units[3].candidate = true);
    mutate((p) => p.units[3].disposition = "due");
    mutate((p) => p.units[3].reason = "refresh_candidate_admitted");
    mutate((p) => p.units[2].nextEligibleAtUnix = NOW + 1000);
    mutate((p) => p.policyIdentity = "wrong");
    mutate((p) => p.backoffPolicyVersion = "wrong");
    mutate((p) => p.initialReplayDigest = "c".repeat(64));
    const getterPlan = deepClone(reconciliation.effectivePlan);
    Object.defineProperty(getterPlan.units[0], "reason", { get() { throw new Error("getter MUST NOT execute"); } });
    rejects({ ...args, reconciliation: { ...reconciliation, effectivePlan: getterPlan } });
  });
});

test("reject blocked candidate dependency promoted as due even with recomputed digest", async (t) => {
  await withAdmitted(t, {
    admittedUnits: ["moodle:courses", "moodle:assignments"],
  }, async ({ candidatePlan, reconciliation }) => {
    const plan = deepClone(reconciliation.effectivePlan);
    plan.units[2].disposition = "due";
    plan.units[2].reason = "refresh_candidate_admitted";
    rejects(bindingArgs(candidatePlan, {
      ...reconciliation, effectivePlan: plan, effectivePlanDigest: sha256(plan),
    }));
    const forgedReason = deepClone(reconciliation.effectivePlan);
    forgedReason.units[2].reason = "dependency_moodle_courses_blocked";
    rejects(bindingArgs(candidatePlan, {
      ...reconciliation, effectivePlan: forgedReason, effectivePlanDigest: sha256(forgedReason),
    }));
  });
});

test("reject unbranded capability clones, missing lease, no-op/recovery and invented permit", async (t) => {
  await withAdmitted(t, {}, async ({ candidatePlan, reconciliation }) => {
    const args = bindingArgs(candidatePlan, reconciliation);
    rejects({ ...args, reconciliation: {
      ...reconciliation, invocationCapability: { ...reconciliation.invocationCapability },
    } });
    rejects({ ...args, reconciliation: { ...reconciliation, invocationCapability: null } });
    rejects({ ...args, reconciliation: { ...reconciliation, singleFlightLease: null } });
    rejects({ ...args, reconciliation: { ...reconciliation, singleFlightLease: { ...reconciliation.singleFlightLease, runId: "forged-run" } } });
    rejects({ ...args, reconciliation: { ...reconciliation, status: "no_op" } });
    rejects({ ...args, reconciliation: { ...reconciliation, status: "recovery_required" } });
    rejects({ ...args, reconciliation: { ...reconciliation, providerCalls: 1 } });
    rejects({ ...args, reconciliation: { ...reconciliation, providerWriteAuthorized: true } });
    rejects({ ...args, reconciliation: { ...reconciliation, providerReadAuthorized: true } });
  });
});

test("reject forged candidate source proof, malformed structures and authority claims", async (t) => {
  await withAdmitted(t, {}, async ({ candidatePlan, reconciliation }) => {
    const args = bindingArgs(candidatePlan, reconciliation);
    for (const key of ["sourcePlanDigest", "trust", "authoritative", "providerReadAuthorized", "executionPermit"]) {
      const candidate = deepClone(candidatePlan);
      candidate.evidence[key] = "fake";
      rejects({ ...args, candidatePlan: candidate });
    }
    const changed = deepClone(candidatePlan);
    changed.plan.sources[0].scopes[0] = "bogus";
    rejects({ ...args, candidatePlan: changed });
    const proto = deepClone(candidatePlan);
    Object.setPrototypeOf(proto, { injected: true });
    rejects({ ...args, candidatePlan: proto });
    const getters = deepClone(candidatePlan);
    Object.defineProperty(getters, "evidence", { get() { throw new Error("getter executed"); } });
    rejects({ ...args, candidatePlan: getters });
    const extra = deepClone(candidatePlan);
    extra.injected = true;
    rejects({ ...args, candidatePlan: extra });
    const tooLong = deepClone(candidatePlan);
    tooLong.evidence.notes = "x".repeat(5000);
    rejects({ ...args, candidatePlan: tooLong });
    const badDigest = deepClone(candidatePlan);
    badDigest.initialDurableFingerprint = "e".repeat(64);
    rejects({ ...args, candidatePlan: badDigest });
  });
});


test("nested candidate array accessors are rejected without executing attacker code", async (t) => {
  await withAdmitted(t, {}, async ({ candidatePlan, reconciliation }) => {
    const args = bindingArgs(candidatePlan, reconciliation);
    for (const [label, select] of [
      ["sourceOrder", (value) => value.plan.sourceOrder],
      ["sources", (value) => value.plan.sources],
      ["sourceKeys", (value) => value.plan.sources[0].sourceKeys],
      ["scopes", (value) => value.plan.sources[0].scopes],
    ]) {
      const candidate = deepClone(candidatePlan);
      let getterCalls = 0;
      Object.defineProperty(select(candidate), "0", {
        configurable: true, enumerable: true,
        get() { getterCalls += 1; throw new Error("secret candidate getter executed"); },
      });
      rejects({ ...args, candidatePlan: candidate });
      assert.equal(getterCalls, 0, label);
    }
  });
});

test("nested effective array accessors are rejected before reads or hashing", async (t) => {
  await withAdmitted(t, {}, async ({ candidatePlan, reconciliation }) => {
    const args = bindingArgs(candidatePlan, reconciliation);
    for (const [label, select] of [
      ["units", (value) => value.units],
      ["unit dependencies", (value) => value.units[2].dependencies],
    ]) {
      const effectivePlan = deepClone(reconciliation.effectivePlan);
      let getterCalls = 0;
      Object.defineProperty(select(effectivePlan), "0", {
        configurable: true, enumerable: true,
        get() { getterCalls += 1; throw new Error("secret effective getter executed"); },
      });
      rejects({ ...args, reconciliation: { ...reconciliation, effectivePlan } });
      assert.equal(getterCalls, 0, label);
    }
  });
});

test("candidate and effective arrays reject holes, symbols, extra keys and non-data descriptors", async (t) => {
  await withAdmitted(t, {}, async ({ candidatePlan, reconciliation }) => {
    const args = bindingArgs(candidatePlan, reconciliation);
    const malformed = [
      ["sparse", (array) => { delete array[0]; }],
      ["symbol", (array) => { array[Symbol("hidden")] = true; }],
      ["extra key", (array) => { array.unapproved = true; }],
      ["nonenumerable index", (array) => {
        Object.defineProperty(array, "0", { value: array[0], enumerable: false, configurable: true });
      }],
      ["symbol iterator accessor", (array, onGetter) => {
        Object.defineProperty(array, Symbol.iterator, {
          configurable: true, get() { onGetter(); throw new Error("secret iterator getter executed"); },
        });
      }],
    ];
    for (const [label, mutate] of malformed) {
      const candidate = deepClone(candidatePlan);
      let candidateCalls = 0;
      mutate(candidate.plan.sources[0].sourceKeys, () => { candidateCalls += 1; });
      rejects({ ...args, candidatePlan: candidate });
      assert.equal(candidateCalls, 0, label + " candidate");

      const effectivePlan = deepClone(reconciliation.effectivePlan);
      let effectiveCalls = 0;
      mutate(effectivePlan.units[2].dependencies, () => { effectiveCalls += 1; });
      rejects({ ...args, reconciliation: { ...reconciliation, effectivePlan } });
      assert.equal(effectiveCalls, 0, label + " effective");
    }
  });
});

test("actual offline no-op reconciliation fails closed", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-c2b2p-noop-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const journalPath = path.join(dir, "journal.json");
  const grant = grantFor();
  initializeScheduledAcquisitionReconciliationJournal({
    journalPath, grant, nowUnix: NOW - 60, runtimeEpoch: "synthetic-epoch",
  });
  const candidatePlan = candidateFor([]);
  const reconciliation = reconcileScheduledAcquisitionTick({
    journalPath,
    candidatePlan,
    grant: null,
    schedulerRunId: "synthetic-run",
    runtimeIdentity: "synthetic.runtime",
    runtimeEpoch: "synthetic-epoch",
    installationId: grant.installationId,
    databaseIdentity: grant.databaseIdentity,
    accounts: grant.accounts,
    codeIdentity: grant.codeIdentity,
    configIdentity: grant.configIdentity,
    initialStateBinding: { ...INITIAL },
    worldStateSafety: {
      version: "scheduled-acquisition-world-state-safety-v1",
      integrityOk: true, replayMatched: true, replayDigest: REPLAY,
      durableFingerprint: DURABLE, ownerPresent: false, publicationPresent: false,
      writeLeasePresent: false, recoveryRequired: false,
    },
    wallNowUnix: NOW,
    monotonicNowMs: 10000,
  });
  assert.equal(reconciliation.status, "no_op");
  rejects(bindingArgs(candidatePlan, reconciliation));
});
