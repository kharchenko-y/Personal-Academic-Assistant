import { canonicalJson, sha256 } from "../canonical.js";
import { ACADEMIC_FRESHNESS_POLICY } from "../freshness.js";
import {
  SCHEDULED_ACQUISITION_POLICY_VERSION,
  SCHEDULED_ACQUISITION_UNIT_ORDER,
  evaluateScheduledAcquisitionGrant,
  scheduledAcquisitionUnitDescriptor,
} from "./scheduled-acquisition-grant.js";
import {
  acquireScheduledAcquisitionSingleFlight,
  initializeScheduledAcquisitionJournal,
  inspectScheduledAcquisitionBudget,
  inspectScheduledAcquisitionUnitState,
  readScheduledAcquisitionJournal,
  recordScheduledAcquisitionNoopReceipt,
  releaseScheduledAcquisitionSingleFlight,
  reserveScheduledAcquisitionRun,
  scheduledAcquisitionGrantAccountingRef,
  SCHEDULED_ACQUISITION_BACKOFF_POLICY_VERSION,
  transitionScheduledAcquisitionJournalGrant,
} from "./scheduled-acquisition-journal.js";
import { mintScheduledAcquisitionInvocationCapability } from "./scheduled-acquisition-admission.js";

export const SCHEDULED_ACQUISITION_RECONCILIATION_VERSION = "scheduled-acquisition-reconciliation-v1";
export const SCHEDULED_ACQUISITION_EFFECTIVE_PLAN_VERSION = "scheduled-acquisition-effective-plan-v1";
export const SCHEDULED_ACQUISITION_WORLD_STATE_SAFETY_VERSION = "scheduled-acquisition-world-state-safety-v1";

const CURRENT_PLAN_VERSION = "current-academic-acquisition-plan-v1";
const SUPERVISED_PLAN_VERSION = "supervised-academic-acquisition-plan-v1";
const SOURCE_ORDER = Object.freeze(["moodle", "calendar", "gmail"]);
const MOODLE_KEYS = Object.freeze(Object.keys(ACADEMIC_FRESHNESS_POLICY.sources));
const MOODLE_SCOPE_BY_KEY = Object.freeze(Object.fromEntries(
  MOODLE_KEYS.map((key) => [key, ACADEMIC_FRESHNESS_POLICY.sources[key].scope]),
));
const MOODLE_UNIT_BY_KEY = Object.freeze(Object.fromEntries(MOODLE_KEYS.map((key) => [key, `moodle:${key}`])));
const PLAN_KEYS = Object.freeze(["version", "plan", "initialReplayDigest", "initialDurableFingerprint", "evidence"]);
const INNER_PLAN_KEYS = Object.freeze(["version", "sourceOrder", "sources"]);
const SOURCE_ENTRY_KEYS = Object.freeze(["source", "decision", "sourceKeys", "scopes"]);
const SAFETY_KEYS = Object.freeze([
  "version",
  "integrityOk",
  "replayMatched",
  "replayDigest",
  "durableFingerprint",
  "ownerPresent",
  "publicationPresent",
  "writeLeasePresent",
  "recoveryRequired",
]);
const WAKE_KEYS = Object.freeze(["kind", "missedTickCount"]);
const INPUT_KEYS = Object.freeze([
  "journalPath",
  "candidatePlan",
  "grant",
  "schedulerRunId",
  "runtimeIdentity",
  "runtimeEpoch",
  "installationId",
  "databaseIdentity",
  "accounts",
  "codeIdentity",
  "configIdentity",
  "policyIdentity",
  "initialStateBinding",
  "worldStateSafety",
  "wallNowUnix",
  "monotonicNowMs",
  "priorLiveness",
  "globalStop",
  "wake",
]);
const STATE_BINDING_KEYS = Object.freeze(["replayDigest", "durableFingerprint"]);
const DIGEST = /^[a-f0-9]{64}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const DISPOSITIONS = new Set([
  "fresh",
  "due",
  "deferred",
  "authorization_blocked",
  "budget_blocked",
  "dependency_blocked",
  "authentication_required",
  "recovery_required",
]);
const MAX_PLAN_STRING_BYTES = 4_096;
const MAX_PLAN_CANONICAL_BYTES = 128 * 1024;

export class ScheduledAcquisitionReconciliationError extends Error {
  constructor(message, code = "scheduled_acquisition_reconciliation_invalid", cause = undefined) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ScheduledAcquisitionReconciliationError";
    this.code = code;
  }
}

export function reconcileScheduledAcquisitionTick(input = {}) {
  if (!isPlainObject(input) || Object.keys(input).some((key) => !INPUT_KEYS.includes(key))) {
    throw reconcileError("Scheduler reconciliation input contains a forbidden or unknown capability", "scheduler_input_invalid");
  }
  const {
    journalPath,
    candidatePlan,
    grant,
    schedulerRunId,
    runtimeIdentity,
    runtimeEpoch,
    installationId,
    databaseIdentity,
    accounts,
    codeIdentity,
    configIdentity,
    policyIdentity = SCHEDULED_ACQUISITION_POLICY_VERSION,
    initialStateBinding,
    worldStateSafety,
    wallNowUnix,
    monotonicNowMs,
    priorLiveness = null,
    globalStop = false,
    wake = { kind: "scheduled", missedTickCount: 0 },
  } = input;

  const canonicalPlan = normalizeCandidatePlan(candidatePlan);
  const candidatePlanDigest = sha256(canonicalPlan);
  const stateBinding = normalizeStateBinding(initialStateBinding);
  const safety = normalizeWorldStateSafety(worldStateSafety);
  const wakeEvidence = normalizeWake(wake);
  requireIdentifier(schedulerRunId, "schedulerRunId");
  requireIdentifier(runtimeIdentity, "runtimeIdentity");
  requireIdentifier(runtimeEpoch, "runtimeEpoch");
  requireUnix(wallNowUnix, "wallNowUnix");
  requireMonotonic(monotonicNowMs, "monotonicNowMs");
  if (typeof globalStop !== "boolean") throw reconcileError("globalStop must be boolean");

  if (canonicalPlan.initialReplayDigest !== stateBinding.replayDigest
    || canonicalPlan.initialDurableFingerprint !== stateBinding.durableFingerprint) {
    return blockedWithoutGrant({
      schedulerRunId,
      candidatePlanDigest,
      canonicalPlan,
      reason: "candidate_state_binding_mismatch",
      disposition: "recovery_required",
      wallNowUnix,
      wake: wakeEvidence,
    });
  }

  const candidateUnits = candidateUnitsFromPlan(canonicalPlan.plan);
  if (grant === null || grant === undefined) {
    return blockedWithoutGrant({
      schedulerRunId,
      candidatePlanDigest,
      canonicalPlan,
      reason: "recurring_grant_missing",
      disposition: "authorization_blocked",
      wallNowUnix,
      wake: wakeEvidence,
    });
  }

  const grantEvaluation = evaluateScheduledAcquisitionGrant({
    grant,
    nowUnix: wallNowUnix,
    installationId,
    databaseIdentity,
    accounts,
    codeIdentity,
    configIdentity,
    policyIdentity,
  });
  const validatedGrant = grantEvaluation.grant;
  let journal;
  try {
    journal = readScheduledAcquisitionJournal({ journalPath, maxBytes: validatedGrant.journalPolicy.maxBytes });
  } catch (cause) {
    return blockedWithGrant({
      schedulerRunId,
      candidatePlanDigest,
      canonicalPlan,
      candidateUnits,
      grant: validatedGrant,
      reason: safeReason(cause?.code, "scheduled_acquisition_journal_unavailable"),
      disposition: "recovery_required",
      wallNowUnix,
      wake: wakeEvidence,
    });
  }

  if (journal.lastWallUnix > wallNowUnix) {
    return blockedWithGrant({
      schedulerRunId,
      candidatePlanDigest,
      canonicalPlan,
      candidateUnits,
      grant: validatedGrant,
      reason: "scheduler_clock_uncertain",
      disposition: "recovery_required",
      wallNowUnix,
      wake: wakeEvidence,
    });
  }

  const safetyBlock = worldStateSafetyBlock(safety, stateBinding);
  const grantBlocked = globalStop || !grantEvaluation.active;
  const grantReason = globalStop ? "global_stop" : grantEvaluation.reason;

  let singleFlight;
  try {
    singleFlight = acquireScheduledAcquisitionSingleFlight({
      journalPath,
      runId: schedulerRunId,
      runtimeEpoch,
      nowUnix: wallNowUnix,
      priorLiveness,
    });
  } catch (cause) {
    return blockedWithGrant({
      schedulerRunId,
      candidatePlanDigest,
      canonicalPlan,
      candidateUnits,
      grant: validatedGrant,
      reason: safeReason(cause?.code, "scheduler_liveness_ambiguous"),
      disposition: "recovery_required",
      wallNowUnix,
      wake: wakeEvidence,
    });
  }
  if (!singleFlight.acquired) {
    return blockedWithGrant({
      schedulerRunId,
      candidatePlanDigest,
      canonicalPlan,
      candidateUnits,
      grant: validatedGrant,
      reason: singleFlight.reason,
      disposition: singleFlight.recoveryRequired ? "recovery_required" : "deferred",
      wallNowUnix,
      wake: wakeEvidence,
    });
  }

  const lease = singleFlight.lease;
  try {
    // Never use eligibility or budget state sampled before single-flight.
    // A preceding invocation may have committed an auth/permission/backoff
    // outcome in the same wall-clock second before yielding the lease.
    try {
      journal = readScheduledAcquisitionJournal({
        journalPath, maxBytes: validatedGrant.journalPolicy.maxBytes,
      });
    } catch (cause) {
      releaseScheduledAcquisitionSingleFlight(lease);
      return blockedWithGrant({
        schedulerRunId, candidatePlanDigest, canonicalPlan, candidateUnits,
        grant: validatedGrant,
        reason: safeReason(cause?.code, "scheduled_acquisition_journal_unavailable"),
        disposition: "recovery_required", wallNowUnix, wake: wakeEvidence,
      });
    }
    if (journal.lastWallUnix > wallNowUnix) {
      releaseScheduledAcquisitionSingleFlight(lease);
      return blockedWithGrant({
        schedulerRunId, candidatePlanDigest, canonicalPlan, candidateUnits,
        grant: validatedGrant, reason: "scheduler_clock_uncertain",
        disposition: "recovery_required", wallNowUnix, wake: wakeEvidence,
      });
    }
    if (journal.grantRef !== validatedGrant.grantRef) {
      const accountingRef = scheduledAcquisitionGrantAccountingRef(validatedGrant);
      if (journal.grantAccountingRef !== accountingRef) {
        releaseScheduledAcquisitionSingleFlight(lease);
        return blockedWithGrant({
          schedulerRunId,
          candidatePlanDigest,
          canonicalPlan,
          candidateUnits,
          grant: validatedGrant,
          reason: "scheduled_acquisition_grant_transition_invalid",
          disposition: "recovery_required",
          wallNowUnix,
          wake: wakeEvidence,
        });
      }
      try {
        transitionScheduledAcquisitionJournalGrant({
          journalPath,
          previousGrantRef: journal.grantRef,
          nextGrant: validatedGrant,
          nowUnix: wallNowUnix,
        });
        journal = readScheduledAcquisitionJournal({ journalPath, maxBytes: validatedGrant.journalPolicy.maxBytes });
      } catch (cause) {
        try { releaseScheduledAcquisitionSingleFlight(lease); } catch {}
        return blockedWithGrant({
          schedulerRunId,
          candidatePlanDigest,
          canonicalPlan,
          candidateUnits,
          grant: validatedGrant,
          reason: safeReason(cause?.code, "scheduled_acquisition_grant_transition_invalid"),
          disposition: "recovery_required",
          wallNowUnix,
          wake: wakeEvidence,
        });
      }
    }

    const effective = buildEffectivePlan({
      canonicalPlan,
      candidatePlanDigest,
      candidateUnits,
      journal,
      grant: validatedGrant,
      grantBlocked,
      grantReason,
      safetyBlock,
      wallNowUnix,
    });
    const effectivePlanDigest = sha256(effective);
    const selectedUnits = effective.units.filter((entry) => entry.disposition === "due").map((entry) => entry.unitId);
    const nextEligibleAtUnix = minimumNextEligible(effective.units);
    const recoveryEntry = effective.units.find((entry) => entry.candidate && entry.disposition === "recovery_required");

    if (recoveryEntry) {
      releaseScheduledAcquisitionSingleFlight(lease);
      return reconciliationEnvelope({
        schedulerRunId,
        status: "recovery_required",
        reason: sanitizeReason(recoveryEntry.reason || "recovery_required"),
        candidatePlanDigest,
        effectivePlan: effective,
        effectivePlanDigest,
        invocationCapability: null,
        singleFlightLease: null,
        wake: wakeEvidence,
        nextEligibleAtUnix,
      });
    }

    if (selectedUnits.length === 0) {
      try {
        recordScheduledAcquisitionNoopReceipt({
          journalPath,
          grant: validatedGrant,
          runId: schedulerRunId,
          candidatePlanDigest,
          effectivePlanDigest,
          reason: effectiveStopReason(effective.units),
          nextEligibleAtUnix,
          nowUnix: wallNowUnix,
        });
      } catch (cause) {
        try { releaseScheduledAcquisitionSingleFlight(lease); } catch {}
        return reconciliationEnvelope({
          schedulerRunId,
          status: "recovery_required",
          reason: safeReason(cause?.code, "scheduled_acquisition_journal_write_failed"),
          candidatePlanDigest,
          effectivePlan: effective,
          effectivePlanDigest,
          invocationCapability: null,
          singleFlightLease: null,
          wake: wakeEvidence,
          nextEligibleAtUnix,
        });
      }
      releaseScheduledAcquisitionSingleFlight(lease);
      return reconciliationEnvelope({
        schedulerRunId,
        status: "no_op",
        reason: effectiveStopReason(effective.units),
        candidatePlanDigest,
        effectivePlan: effective,
        effectivePlanDigest,
        invocationCapability: null,
        singleFlightLease: null,
        wake: wakeEvidence,
        nextEligibleAtUnix,
      });
    }

    try {
      reserveScheduledAcquisitionRun({
        journalPath,
        grant: validatedGrant,
        runId: schedulerRunId,
        runtimeEpoch,
        unitIds: selectedUnits,
        candidatePlanDigest,
        effectivePlanDigest,
        initialStateBinding: stateBinding,
        nowUnix: wallNowUnix,
        // Atomic optimistic compare under the journal mutation lock. Even
        // out-of-band unit changes after plan selection cannot bypass it.
        expectedJournalDigest: sha256(journal),
      });
    } catch (cause) {
      const reason = safeReason(cause?.code, "scheduled_acquisition_journal_write_failed");
      try { releaseScheduledAcquisitionSingleFlight(lease); } catch {}
      const disposition = reason === "scheduler_budget_exhausted" ? "budget_blocked" : "recovery_required";
      const rewritten = rewriteDueDisposition(effective, disposition, reason);
      return reconciliationEnvelope({
        schedulerRunId,
        status: disposition === "budget_blocked" ? "no_op" : "recovery_required",
        reason,
        candidatePlanDigest,
        effectivePlan: rewritten,
        effectivePlanDigest: sha256(rewritten),
        invocationCapability: null,
        singleFlightLease: null,
        wake: wakeEvidence,
        nextEligibleAtUnix,
      });
    }

    const selectedOperations = selectedUnits.map((unitId) => {
      const descriptor = scheduledAcquisitionUnitDescriptor(unitId);
      return Object.freeze({ unitId, ...descriptor });
    });
    const requestBounds = Object.freeze(Object.fromEntries(selectedUnits.map((unitId) => [unitId, Object.freeze({
      httpAttempts: validatedGrant.unitBudgets[unitId].httpAttemptLimit,
      oauthAttempts: validatedGrant.unitBudgets[unitId].oauthAttemptLimit,
      runtimeMs: validatedGrant.unitBudgets[unitId].runtimeMsLimit,
    })])));
    const runtimeBudgetMs = selectedUnits.reduce((sum, unitId) => sum + validatedGrant.unitBudgets[unitId].runtimeMsLimit, 0);
    const capability = mintScheduledAcquisitionInvocationCapability({
      grant: validatedGrant,
      schedulerRunId,
      runtimeIdentity,
      installationId,
      databaseIdentity,
      accounts,
      candidatePlanDigest,
      effectivePlanDigest,
      initialStateBinding: stateBinding,
      policyIdentity,
      backoffPolicyVersion: SCHEDULED_ACQUISITION_BACKOFF_POLICY_VERSION,
      evaluatedAtUnix: wallNowUnix,
      issuedAtUnix: wallNowUnix,
      expiresAtUnix: Math.min(validatedGrant.expiresAtUnix, wallNowUnix + 300),
      runtimeEpoch,
      monotonicIssuedMs: monotonicNowMs,
      monotonicDeadlineMs: monotonicNowMs + runtimeBudgetMs,
      selectedUnits,
      selectedOperations,
      requestBounds,
    });

    return reconciliationEnvelope({
      schedulerRunId,
      status: "admitted",
      reason: null,
      candidatePlanDigest,
      effectivePlan: effective,
      effectivePlanDigest,
      invocationCapability: capability,
      singleFlightLease: lease,
      wake: wakeEvidence,
      nextEligibleAtUnix,
    });
  } catch (cause) {
    try { releaseScheduledAcquisitionSingleFlight(lease); } catch {}
    throw cause;
  }
}

export function initializeScheduledAcquisitionReconciliationJournal({ journalPath, grant, nowUnix, runtimeEpoch } = {}) {
  const evaluated = evaluateScheduledAcquisitionGrant({
    grant,
    nowUnix,
    installationId: grant?.installationId,
    databaseIdentity: grant?.databaseIdentity,
    accounts: grant?.accounts,
    codeIdentity: grant?.codeIdentity,
    configIdentity: grant?.configIdentity,
    policyIdentity: grant?.policyIdentity,
  });
  return initializeScheduledAcquisitionJournal({
    journalPath,
    installationId: evaluated.grant.installationId,
    databaseIdentity: evaluated.grant.databaseIdentity,
    policyIdentity: evaluated.grant.policyIdentity,
    grantRef: evaluated.grant.grantRef,
    grantAccountingRef: scheduledAcquisitionGrantAccountingRef(evaluated.grant),
    nowUnix,
    runtimeEpoch,
    maxBytes: evaluated.grant.journalPolicy.maxBytes,
  });
}

function buildEffectivePlan({ canonicalPlan, candidatePlanDigest, candidateUnits, journal, grant, grantBlocked, grantReason, safetyBlock, wallNowUnix }) {
  const candidateSet = new Set(candidateUnits);
  const entries = [];
  const selectedSoFar = [];
  for (const unitId of SCHEDULED_ACQUISITION_UNIT_ORDER) {
    const descriptor = scheduledAcquisitionUnitDescriptor(unitId);
    if (!candidateSet.has(unitId)) {
      entries.push(effectiveEntry(unitId, false, "fresh", "canonical_fresh", null));
      continue;
    }
    if (safetyBlock !== null) {
      entries.push(effectiveEntry(unitId, true, safetyBlock.disposition, safetyBlock.reason, null));
      continue;
    }
    if (grantBlocked) {
      entries.push(effectiveEntry(unitId, true, "authorization_blocked", grantReason || "grant_inactive", null));
      continue;
    }
    if (!grant.admittedUnits.includes(unitId)
      || !grant.allowedOperationIds.includes(descriptor.operationId)
      || !grant.allowedQueryIds.includes(descriptor.queryId)
      || !descriptor.dependencies.every((dependency) => grant.allowedDependencyIds.includes(dependency))) {
      entries.push(effectiveEntry(unitId, true, "authorization_blocked", "unit_not_admitted", null));
      continue;
    }

    const dependencyBlocked = descriptor.dependencies.find((dependency) => {
      if (!candidateSet.has(dependency)) return false;
      const prior = entries.find((entry) => entry.unitId === dependency);
      return prior && prior.disposition !== "due";
    });
    if (dependencyBlocked) {
      entries.push(effectiveEntry(unitId, true, "dependency_blocked", `dependency_${sanitizeReason(dependencyBlocked)}_blocked`, null));
      continue;
    }

    const unitState = inspectScheduledAcquisitionUnitState({ journal, unitId, nowUnix: wallNowUnix });
    if (unitState.disposition !== "eligible") {
      entries.push(effectiveEntry(unitId, true, unitState.disposition, unitState.reason, unitState.nextEligibleAtUnix));
      continue;
    }

    const budget = inspectScheduledAcquisitionBudget({ journal, grant, unitIds: [...selectedSoFar, unitId], nowUnix: wallNowUnix });
    if (!budget.allowed) {
      entries.push(effectiveEntry(unitId, true, "budget_blocked", budget.reason, null));
      continue;
    }
    selectedSoFar.push(unitId);
    entries.push(effectiveEntry(unitId, true, "due", "refresh_candidate_admitted", null));
  }

  return deepFreeze({
    version: SCHEDULED_ACQUISITION_EFFECTIVE_PLAN_VERSION,
    policyIdentity: grant.policyIdentity,
    backoffPolicyVersion: SCHEDULED_ACQUISITION_BACKOFF_POLICY_VERSION,
    refreshMode: grant.refreshMode,
    evaluatedAtUnix: wallNowUnix,
    candidatePlanDigest,
    initialReplayDigest: canonicalPlan.initialReplayDigest,
    initialDurableFingerprint: canonicalPlan.initialDurableFingerprint,
    units: entries,
  });
}

function candidateUnitsFromPlan(plan) {
  const result = [];
  const moodle = plan.sources[0];
  if (moodle.decision === "refresh") for (const key of moodle.sourceKeys) result.push(MOODLE_UNIT_BY_KEY[key]);
  if (plan.sources[1].decision === "refresh") result.push("calendar:grouped");
  if (plan.sources[2].decision === "refresh") result.push("gmail:health_receipts");
  return SCHEDULED_ACQUISITION_UNIT_ORDER.filter((unitId) => result.includes(unitId));
}

function normalizeCandidatePlan(value) {
  const counter = { nodes: 0, bytes: 0 };
  assertDataOnly(value, 0, counter);
  if (Buffer.byteLength(canonicalJson(value), "utf8") > MAX_PLAN_CANONICAL_BYTES) {
    throw reconcileError("Candidate plan exceeds aggregate canonical byte budget", "candidate_plan_invalid");
  }
  if (!isPlainObject(value) || !hasExactKeys(value, PLAN_KEYS) || value.version !== CURRENT_PLAN_VERSION) {
    throw reconcileError("Canonical acquisition candidate plan envelope is invalid", "candidate_plan_invalid");
  }
  requireDigest(value.initialReplayDigest, "initialReplayDigest");
  requireDigest(value.initialDurableFingerprint, "initialDurableFingerprint");
  if (!isPlainObject(value.evidence)) throw reconcileError("Canonical acquisition evidence must be an object", "candidate_plan_invalid");
  const plan = value.plan;
  if (!isPlainObject(plan) || !hasExactKeys(plan, INNER_PLAN_KEYS) || plan.version !== SUPERVISED_PLAN_VERSION
    || JSON.stringify(plan.sourceOrder) !== JSON.stringify(SOURCE_ORDER)
    || !Array.isArray(plan.sources) || plan.sources.length !== 3) {
    throw reconcileError("Canonical supervised acquisition plan is invalid", "candidate_plan_invalid");
  }
  validateSourceEntry(plan.sources[0], "moodle");
  validateSourceEntry(plan.sources[1], "calendar");
  validateSourceEntry(plan.sources[2], "gmail");
  validateMoodlePlan(plan.sources[0]);
  validateCalendarPlan(plan.sources[1]);
  validateGmailPlan(plan.sources[2]);
  return deepFreeze(structuredClone(value));
}

function validateSourceEntry(entry, source) {
  if (!isPlainObject(entry) || !hasExactKeys(entry, SOURCE_ENTRY_KEYS) || entry.source !== source
    || !["refresh", "skip"].includes(entry.decision)
    || !Array.isArray(entry.sourceKeys) || !Array.isArray(entry.scopes)) {
    throw reconcileError(`Canonical ${source} plan entry is invalid`, "candidate_plan_invalid");
  }
  if (entry.decision === "skip" && (entry.sourceKeys.length !== 0 || entry.scopes.length !== 0)) {
    throw reconcileError(`Canonical ${source} skip entry carries work`, "candidate_plan_invalid");
  }
}

function validateMoodlePlan(entry) {
  const seen = new Set();
  for (const key of entry.sourceKeys) {
    if (!MOODLE_KEYS.includes(key) || seen.has(key)) throw reconcileError("Canonical Moodle selection is invalid", "candidate_plan_invalid");
    seen.add(key);
  }
  const ordered = MOODLE_KEYS.filter((key) => seen.has(key));
  if (JSON.stringify(ordered) !== JSON.stringify(entry.sourceKeys)
    || JSON.stringify(ordered.map((key) => MOODLE_SCOPE_BY_KEY[key])) !== JSON.stringify(entry.scopes)
    || (entry.decision === "refresh") !== (ordered.length > 0)) {
    throw reconcileError("Canonical Moodle selection/order is invalid", "candidate_plan_invalid");
  }
}

function validateCalendarPlan(entry) {
  const keys = entry.decision === "refresh" ? ["registry", "occurrences"] : [];
  const scopes = entry.decision === "refresh" ? ["calendar_registry", "calendar_occurrences"] : [];
  if (JSON.stringify(entry.sourceKeys) !== JSON.stringify(keys) || JSON.stringify(entry.scopes) !== JSON.stringify(scopes)) {
    throw reconcileError("Canonical Calendar grouped acquisition unit is invalid", "candidate_plan_invalid");
  }
}

function validateGmailPlan(entry) {
  const keys = entry.decision === "refresh" ? ["health_receipts"] : [];
  const scopes = entry.decision === "refresh" ? ["academic_mail_receipts"] : [];
  if (JSON.stringify(entry.sourceKeys) !== JSON.stringify(keys) || JSON.stringify(entry.scopes) !== JSON.stringify(scopes)) {
    throw reconcileError("Canonical Gmail health/query plan is invalid", "candidate_plan_invalid");
  }
}

function normalizeWorldStateSafety(value) {
  if (!isPlainObject(value) || !hasExactKeys(value, SAFETY_KEYS) || value.version !== SCHEDULED_ACQUISITION_WORLD_STATE_SAFETY_VERSION) {
    throw reconcileError("Injected World State safety snapshot is invalid", "world_state_safety_invalid");
  }
  for (const key of ["integrityOk", "replayMatched", "ownerPresent", "publicationPresent", "writeLeasePresent", "recoveryRequired"]) {
    if (typeof value[key] !== "boolean") throw reconcileError("Injected World State safety snapshot is invalid", "world_state_safety_invalid");
  }
  requireDigest(value.replayDigest, "worldStateSafety.replayDigest");
  requireDigest(value.durableFingerprint, "worldStateSafety.durableFingerprint");
  return Object.freeze({ ...value });
}

function worldStateSafetyBlock(safety, stateBinding) {
  if (!safety.integrityOk || !safety.replayMatched
    || safety.replayDigest !== stateBinding.replayDigest
    || safety.durableFingerprint !== stateBinding.durableFingerprint
    || safety.ownerPresent || safety.publicationPresent || safety.recoveryRequired) {
    return Object.freeze({ disposition: "recovery_required", reason: "world_state_recovery_required" });
  }
  if (safety.writeLeasePresent) return Object.freeze({ disposition: "deferred", reason: "world_state_busy" });
  return null;
}

function blockedWithoutGrant({ schedulerRunId, candidatePlanDigest, canonicalPlan, reason, disposition, wallNowUnix, wake }) {
  const candidateUnits = new Set(candidateUnitsFromPlan(canonicalPlan.plan));
  const effective = deepFreeze({
    version: SCHEDULED_ACQUISITION_EFFECTIVE_PLAN_VERSION,
    policyIdentity: SCHEDULED_ACQUISITION_POLICY_VERSION,
    backoffPolicyVersion: SCHEDULED_ACQUISITION_BACKOFF_POLICY_VERSION,
    refreshMode: "on_nonfresh",
    evaluatedAtUnix: wallNowUnix,
    candidatePlanDigest,
    initialReplayDigest: canonicalPlan.initialReplayDigest,
    initialDurableFingerprint: canonicalPlan.initialDurableFingerprint,
    units: SCHEDULED_ACQUISITION_UNIT_ORDER.map((unitId) => candidateUnits.has(unitId)
      ? effectiveEntry(unitId, true, disposition, reason, null)
      : effectiveEntry(unitId, false, "fresh", "canonical_fresh", null)),
  });
  return reconciliationEnvelope({
    schedulerRunId,
    status: disposition === "recovery_required" ? "recovery_required" : "no_op",
    reason,
    candidatePlanDigest,
    effectivePlan: effective,
    effectivePlanDigest: sha256(effective),
    invocationCapability: null,
    singleFlightLease: null,
    wake,
    nextEligibleAtUnix: null,
  });
}

function blockedWithGrant({ schedulerRunId, candidatePlanDigest, canonicalPlan, candidateUnits, grant, reason, disposition, wallNowUnix, wake }) {
  const candidateSet = new Set(candidateUnits);
  const effective = deepFreeze({
    version: SCHEDULED_ACQUISITION_EFFECTIVE_PLAN_VERSION,
    policyIdentity: grant.policyIdentity,
    backoffPolicyVersion: SCHEDULED_ACQUISITION_BACKOFF_POLICY_VERSION,
    refreshMode: grant.refreshMode,
    evaluatedAtUnix: wallNowUnix,
    candidatePlanDigest,
    initialReplayDigest: canonicalPlan.initialReplayDigest,
    initialDurableFingerprint: canonicalPlan.initialDurableFingerprint,
    units: SCHEDULED_ACQUISITION_UNIT_ORDER.map((unitId) => candidateSet.has(unitId)
      ? effectiveEntry(unitId, true, disposition, reason, null)
      : effectiveEntry(unitId, false, "fresh", "canonical_fresh", null)),
  });
  return reconciliationEnvelope({
    schedulerRunId,
    status: disposition === "recovery_required" ? "recovery_required" : "no_op",
    reason,
    candidatePlanDigest,
    effectivePlan: effective,
    effectivePlanDigest: sha256(effective),
    invocationCapability: null,
    singleFlightLease: null,
    wake,
    nextEligibleAtUnix: null,
  });
}

function effectiveEntry(unitId, candidate, disposition, reason, nextEligibleAtUnix) {
  if (!DISPOSITIONS.has(disposition)) throw reconcileError("Effective disposition is outside the closed domain");
  const descriptor = scheduledAcquisitionUnitDescriptor(unitId);
  return Object.freeze({ unitId, candidate, disposition, reason, nextEligibleAtUnix, operationId: descriptor.operationId, queryId: descriptor.queryId, dependencies: descriptor.dependencies });
}

function rewriteDueDisposition(effective, disposition, reason) {
  return deepFreeze({
    ...effective,
    units: effective.units.map((entry) => entry.disposition === "due"
      ? effectiveEntry(entry.unitId, true, disposition, reason, entry.nextEligibleAtUnix)
      : entry),
  });
}

function effectiveStopReason(entries) {
  const candidates = entries.filter((entry) => entry.candidate);
  if (candidates.length === 0) return "all_sources_fresh";
  const precedence = ["recovery_required", "authentication_required", "authorization_blocked", "dependency_blocked", "budget_blocked", "deferred"];
  for (const disposition of precedence) {
    const found = candidates.find((entry) => entry.disposition === disposition);
    if (found) return sanitizeReason(found.reason || disposition);
  }
  return "no_admitted_work";
}

function minimumNextEligible(entries) {
  const values = entries.map((entry) => entry.nextEligibleAtUnix).filter((value) => Number.isSafeInteger(value));
  return values.length === 0 ? null : Math.min(...values);
}

function reconciliationEnvelope({ schedulerRunId, status, reason, candidatePlanDigest, effectivePlan, effectivePlanDigest, invocationCapability, singleFlightLease, wake, nextEligibleAtUnix }) {
  return Object.freeze({
    version: SCHEDULED_ACQUISITION_RECONCILIATION_VERSION,
    schedulerRunId,
    status,
    reason,
    candidatePlanDigest,
    effectivePlan,
    effectivePlanDigest,
    invocationCapability,
    singleFlightLease,
    wake,
    nextEligibleAtUnix,
    providerCalls: 0,
    oauthCalls: 0,
    providerWriteAuthorized: false,
    externalWriteAuthorized: false,
    modelExecutionAuthorized: false,
    notificationAuthorized: false,
    semanticEmailAuthorized: false,
    missedRunsReplayed: 0,
  });
}

function normalizeWake(value) {
  if (!isPlainObject(value) || !hasExactKeys(value, WAKE_KEYS) || !["scheduled", "manual", "resume"].includes(value.kind)
    || !Number.isSafeInteger(value.missedTickCount) || value.missedTickCount < 0) {
    throw reconcileError("Scheduler wake evidence is invalid", "scheduler_wake_invalid");
  }
  return Object.freeze({ kind: value.kind, missedTickCount: value.missedTickCount });
}

function normalizeStateBinding(value) {
  if (!isPlainObject(value) || !hasExactKeys(value, STATE_BINDING_KEYS)) throw reconcileError("Initial World State binding is invalid");
  requireDigest(value.replayDigest, "initialStateBinding.replayDigest");
  requireDigest(value.durableFingerprint, "initialStateBinding.durableFingerprint");
  return Object.freeze({ replayDigest: value.replayDigest, durableFingerprint: value.durableFingerprint });
}

function assertDataOnly(value, depth, counter) {
  counter.nodes += 1;
  if (counter.nodes > 2_048 || depth > 32) throw reconcileError("Candidate plan exceeds bounded structure", "candidate_plan_invalid");
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "string") {
    const bytes = Buffer.byteLength(value, "utf8");
    if (bytes > MAX_PLAN_STRING_BYTES) throw reconcileError("Candidate plan string is too large", "candidate_plan_invalid");
    counter.bytes += bytes;
    if (counter.bytes > MAX_PLAN_CANONICAL_BYTES) throw reconcileError("Candidate plan exceeds aggregate byte budget", "candidate_plan_invalid");
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw reconcileError("Candidate plan contains a non-finite number", "candidate_plan_invalid");
    counter.bytes += 16;
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 512) throw reconcileError("Candidate plan array is too large", "candidate_plan_invalid");
    for (const item of value) assertDataOnly(item, depth + 1, counter);
    return;
  }
  if (!isPlainObject(value)) throw reconcileError("Candidate plan contains executable or unsupported data", "candidate_plan_invalid");
  if (Object.keys(value).length > 256) throw reconcileError("Candidate plan object is too large", "candidate_plan_invalid");
  for (const [key, child] of Object.entries(value)) {
    const keyBytes = Buffer.byteLength(key, "utf8");
    if (keyBytes > 256) throw reconcileError("Candidate plan key is too large", "candidate_plan_invalid");
    counter.bytes += keyBytes;
    if (counter.bytes > MAX_PLAN_CANONICAL_BYTES) throw reconcileError("Candidate plan exceeds aggregate byte budget", "candidate_plan_invalid");
    assertDataOnly(child, depth + 1, counter);
  }
}

function sanitizeReason(value) {
  if (typeof value !== "string") return "blocked";
  const normalized = value.replaceAll(":", "_").replaceAll(".", "_");
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(normalized) ? normalized : "blocked";
}

function safeReason(value, fallback) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,79}$/.test(value) ? value : fallback;
}

function requireIdentifier(value, name) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) throw reconcileError(`${name} is invalid`);
}

function requireDigest(value, name) {
  if (typeof value !== "string" || !DIGEST.test(value)) throw reconcileError(`${name} must be a sha256 digest`);
}

function requireUnix(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw reconcileError(`${name} must be a non-negative safe integer`);
}

function requireMonotonic(value, name) {
  if (!Number.isFinite(value) || value < 0) throw reconcileError(`${name} must be a non-negative finite monotonic value`);
}

function hasExactKeys(value, keys) {
  const actual = Object.keys(value).sort(binaryCompare);
  const expected = [...keys].sort(binaryCompare);
  return actual.length === expected.length && expected.every((key, index) => key === actual[index]);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function binaryCompare(left, right) {
  return Buffer.from(left, "utf8").compare(Buffer.from(right, "utf8"));
}

function reconcileError(message, code = "scheduled_acquisition_reconciliation_invalid") {
  return new ScheduledAcquisitionReconciliationError(message, code);
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}
