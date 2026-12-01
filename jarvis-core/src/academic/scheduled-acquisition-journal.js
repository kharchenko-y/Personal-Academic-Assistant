import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { openReadOnlyStore } from "../read-only-store.js";
import { verifyReplay } from "../replay.js";
import { computeWorldStateDurableFingerprint } from "../world-state-durable-fingerprint.js";
import { inspectWorldStateAccess } from "../world-state-access-ownership.js";
import { consumeTrustedMoodleFixtureReceipt } from "./scheduled-acquisition-moodle-trusted-transport.js";
import { randomUUID } from "node:crypto";

import { canonicalJson, sha256 } from "../canonical.js";
import {
  validateUntrustedScheduledAcquisitionUnitOutcomes,
  SCHEDULED_ACQUISITION_UNIT_OUTCOME_CONTRACT_VERSION,
} from "./scheduled-acquisition-unit-outcome-contract.js";
import {
  SCHEDULED_ACQUISITION_UNIT_ORDER,
  validateScheduledAcquisitionGrant,
} from "./scheduled-acquisition-grant.js";

export const SCHEDULED_ACQUISITION_JOURNAL_VERSION = "scheduled-acquisition-journal-v3";
export const SCHEDULED_ACQUISITION_BACKOFF_POLICY_VERSION = "scheduled-acquisition-backoff-v1";
export const SCHEDULED_ACQUISITION_TRANSIENT_BACKOFF_SECONDS = Object.freeze([
  15 * 60,
  30 * 60,
  60 * 60,
  2 * 60 * 60,
  6 * 60 * 60,
]);
export const SCHEDULED_ACQUISITION_RECOVERY_VERSION = "scheduled-acquisition-recovery-v1";
export const SCHEDULED_ACQUISITION_MUTATION_LOCK_VERSION = "scheduled-acquisition-journal-mutation-lock-v1";

export const SCHEDULED_ACQUISITION_OUTCOME_CATEGORIES = Object.freeze([
  "completed",
  "transient_failure",
  "rate_limited",
  "authentication_required",
  "permission_denied",
  "malformed_result",
  "replay_integrity_failure",
  "recovery_required",
  "unknown",
]);

const RECOVERY_KINDS = new Set([
  "uncertain_run_reconciled",
  "world_state_recovered",
  "authentication_reauthorized",
  "permission_reauthorized",
]);
const JOURNAL_KEYS = Object.freeze([
  "version",
  "installationId",
  "databaseIdentity",
  "policyIdentity",
  "grantRef",
  "grantAccountingRef",
  "createdAtUnix",
  "updatedAtUnix",
  "lastWallUnix",
  "runtimeEpoch",
  "budgetWindow",
  "units",
  "runs",
  "receipts",
]);
const BUDGET_WINDOW_KEYS = Object.freeze([
  "startedAtUnix",
  "lastChargeAtUnix",
  "attempts",
  "httpAttempts",
  "oauthAttempts",
  "runtimeMs",
  "unitAttempts",
]);
const UNIT_STATE_KEYS = Object.freeze([
  "failureStreak",
  "nextAttemptNotBeforeUnix",
  "rateLimitNotBeforeUnix",
  "authenticationRequired",
  "authorizationBlocked",
  "recoveryRequired",
  "lastOutcome",
  "lastCompletedAtUnix",
  "lastRecoveryRef",
]);
const RUN_KEYS = Object.freeze([
  "runId",
  "runtimeEpoch",
  "state",
  "unitIds",
  "candidatePlanDigest",
  "effectivePlanDigest",
  "initialStateBinding",
  "reservedAtUnix",
  "startedAtUnix",
  "completedAtUnix",
  "outcomeCategory",
  "finalStateBinding",
  "reservedBudget",
  "artifactRefs",
  "uncertain",
  "unitOutcomes",
  "outcomeProvenance",
]);
const STATE_BINDING_KEYS = Object.freeze(["replayDigest", "durableFingerprint"]);
const PER_UNIT_OUTCOME_KEYS = Object.freeze([
  "unitId", "disposition", "dispatch", "providerContact", "publication", "errorCode",
  "retryNotBeforeUnix", "httpAttempts", "oauthAttempts", "evidenceRefs",
  "initialStateBinding", "finalStateBinding",
]);
const OUTCOME_PROVENANCE = new Set(["synthetic_offline", "untrusted_claim", "recovery_recorded", "trusted_moodle_verified"]);
const CLAIM_RECOVERY_ERRORS = new Set([
  "provider_contact_uncertain", "publication_uncertain", "clock_uncertain",
  "recovery_required", "unknown",
]);
const RESERVED_BUDGET_KEYS = Object.freeze(["attempts", "httpAttempts", "oauthAttempts", "runtimeMs", "unitAttempts"]);
const RECEIPT_KEYS = Object.freeze([
  "runId",
  "kind",
  "status",
  "recordedAtUnix",
  "reason",
  "candidatePlanDigest",
  "effectivePlanDigest",
  "nextEligibleAtUnix",
]);
const SCHEDULER_LOCK_KEYS = Object.freeze(["version", "journalPathHash", "runId", "runtimeEpoch", "acquiredAtUnix"]);
const MUTATION_LOCK_KEYS = Object.freeze(["version", "journalPathHash", "mutationId"]);
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const ARTIFACT_REF = /^sha256:[a-f0-9]{64}$/;
const GRANT_ACCOUNTING_REF = /^sacct\.[a-f0-9]{32}$/;
const activeLeases = new WeakSet();
const disposableWorkspaces = new WeakMap();
const trustedMoodleBoundaries = new WeakMap();
const consumedTrustedBoundaries = new WeakSet();
const outcomeSet = new Set(SCHEDULED_ACQUISITION_OUTCOME_CATEGORIES);
const unitSet = new Set(SCHEDULED_ACQUISITION_UNIT_ORDER);

export class ScheduledAcquisitionJournalError extends Error {
  constructor(message, code = "scheduled_acquisition_journal_invalid", cause = undefined) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ScheduledAcquisitionJournalError";
    this.code = code;
  }
}

export function scheduledAcquisitionGrantAccountingRef(grant) {
  const value = validateScheduledAcquisitionGrant(grant);
  const {
    version: grantVersion,
    grantRef: _grantRef,
    activeFromUnix: _activeFromUnix,
    expiresAtUnix: _expiresAtUnix,
    paused: _paused,
    revoked: _revoked,
    ...stable
  } = value;
  return `sacct.${sha256({
    version: "scheduled-acquisition-grant-accounting-v1",
    grantVersion,
    ...stable,
  }).slice(0, 32)}`;
}

export function initializeScheduledAcquisitionJournal({
  journalPath,
  installationId,
  databaseIdentity,
  policyIdentity,
  grantRef,
  grantAccountingRef = grantRef,
  nowUnix,
  runtimeEpoch,
  maxBytes,
} = {}) {
  const target = normalizeAbsolutePath(journalPath);
  requireIdentifier(installationId, "installationId");
  requireIdentifier(databaseIdentity, "databaseIdentity");
  requireIdentifier(policyIdentity, "policyIdentity");
  requireGrantRef(grantRef);
  requireGrantAccountingRef(grantAccountingRef, { allowLegacyGrantRef: true });
  requireIdentifier(runtimeEpoch, "runtimeEpoch");
  requireUnix(nowUnix, "nowUnix");
  requireBoundedInteger(maxBytes, 16_384, 16 * 1024 * 1024, "maxBytes");
  ensureParentDirectory(target);

  if (fs.existsSync(target)) {
    const journal = readScheduledAcquisitionJournal({ journalPath: target, maxBytes });
    assertJournalIdentity(journal, { installationId, databaseIdentity, policyIdentity, grantRef, grantAccountingRef });
    return journal;
  }

  const units = Object.fromEntries(SCHEDULED_ACQUISITION_UNIT_ORDER.map((unitId) => [unitId, emptyUnitState()]));
  const unitAttempts = Object.fromEntries(SCHEDULED_ACQUISITION_UNIT_ORDER.map((unitId) => [unitId, 0]));
  const journal = {
    version: SCHEDULED_ACQUISITION_JOURNAL_VERSION,
    installationId,
    databaseIdentity,
    policyIdentity,
    grantRef,
    grantAccountingRef,
    createdAtUnix: nowUnix,
    updatedAtUnix: nowUnix,
    lastWallUnix: nowUnix,
    runtimeEpoch,
    budgetWindow: {
      startedAtUnix: nowUnix,
      lastChargeAtUnix: null,
      attempts: 0,
      httpAttempts: 0,
      oauthAttempts: 0,
      runtimeMs: 0,
      unitAttempts,
    },
    units,
    runs: [],
    receipts: [],
  };
  writeExclusiveJournal(target, journal, maxBytes);
  return validateJournal(journal, maxBytes);
}

export function readScheduledAcquisitionJournal({ journalPath, maxBytes } = {}) {
  const target = normalizeAbsolutePath(journalPath);
  requireBoundedInteger(maxBytes, 16_384, 16 * 1024 * 1024, "maxBytes");
  let raw;
  try {
    const stat = fs.statSync(target);
    if (!stat.isFile() || stat.size > maxBytes) throw journalError("Scheduler journal file is missing, non-regular or over budget");
    raw = fs.readFileSync(target, "utf8");
  } catch (cause) {
    if (cause instanceof ScheduledAcquisitionJournalError) throw cause;
    throw new ScheduledAcquisitionJournalError("Scheduler journal cannot be read", "scheduled_acquisition_journal_unavailable", cause);
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch (cause) {
    throw new ScheduledAcquisitionJournalError("Scheduler journal JSON is corrupt", "scheduled_acquisition_journal_corrupt", cause);
  }
  return validateJournal(value, maxBytes);
}

export function acquireScheduledAcquisitionSingleFlight({
  journalPath,
  runId,
  runtimeEpoch,
  nowUnix,
  priorLiveness = null,
} = {}) {
  const target = normalizeAbsolutePath(journalPath);
  requireIdentifier(runId, "runId");
  requireIdentifier(runtimeEpoch, "runtimeEpoch");
  requireUnix(nowUnix, "nowUnix");
  const lockPath = schedulerLockPath(target);
  const lockRecord = {
    version: "scheduled-acquisition-single-flight-v1",
    journalPathHash: sha256(target),
    runId,
    runtimeEpoch,
    acquiredAtUnix: nowUnix,
  };

  try {
    fs.writeFileSync(lockPath, JSON.stringify(lockRecord) + "\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
    const lease = Object.freeze({
      version: "scheduled-acquisition-single-flight-lease-v1",
      journalPath: target,
      lockPath,
      runId,
      runtimeEpoch,
    });
    activeLeases.add(lease);
    return Object.freeze({ acquired: true, reason: null, recoveryRequired: false, lease });
  } catch (cause) {
    if (cause?.code !== "EEXIST") {
      throw new ScheduledAcquisitionJournalError("Scheduler single-flight lock cannot be created", "scheduler_single_flight_unavailable", cause);
    }
  }

  const existing = readSchedulerLock(lockPath, target);
  const liveness = normalizePriorLiveness(priorLiveness, existing, "runId");
  if (liveness.state === "active") {
    return Object.freeze({ acquired: false, reason: "scheduler_invocation_active", recoveryRequired: false, lease: null });
  }
  if (liveness.state === "recovered") {
    removeExactSchedulerLock(lockPath, existing);
    return acquireScheduledAcquisitionSingleFlight({
      journalPath: target,
      runId,
      runtimeEpoch,
      nowUnix,
      priorLiveness: null,
    });
  }
  return Object.freeze({ acquired: false, reason: "scheduler_liveness_ambiguous", recoveryRequired: true, lease: null });
}

export function releaseScheduledAcquisitionSingleFlight(lease) {
  if (!lease || typeof lease !== "object" || !activeLeases.has(lease)) {
    throw journalError("Scheduler single-flight lease is invalid", "scheduler_single_flight_invalid");
  }
  const current = readSchedulerLock(lease.lockPath, lease.journalPath);
  if (current.runId !== lease.runId || current.runtimeEpoch !== lease.runtimeEpoch) {
    throw journalError("Scheduler single-flight lock no longer matches the lease", "scheduler_single_flight_mismatch");
  }
  removeExactSchedulerLock(lease.lockPath, current);
  activeLeases.delete(lease);
  return Object.freeze({ released: true, runId: lease.runId });
}

export function inspectScheduledAcquisitionMutationLock({ journalPath } = {}) {
  const target = normalizeAbsolutePath(journalPath);
  const lockPath = mutationLockPath(target);
  if (!fs.existsSync(lockPath)) return null;
  return readMutationLock(lockPath, target);
}

export function recoverScheduledAcquisitionMutationLock({
  journalPath,
  maxBytes,
  priorLiveness,
} = {}) {
  const target = normalizeAbsolutePath(journalPath);
  requireBoundedInteger(maxBytes, 16_384, 16 * 1024 * 1024, "maxBytes");
  const lockPath = mutationLockPath(target);
  if (!fs.existsSync(lockPath)) {
    return Object.freeze({ recovered: false, recoveryRequired: false, reason: "journal_mutation_lock_absent" });
  }
  const existing = readMutationLock(lockPath, target);
  const liveness = normalizePriorLiveness(priorLiveness, existing, "mutationId");
  if (liveness.state === "active") {
    return Object.freeze({ recovered: false, recoveryRequired: false, reason: "journal_mutation_active" });
  }
  if (liveness.state !== "recovered") {
    return Object.freeze({ recovered: false, recoveryRequired: true, reason: "journal_mutation_liveness_ambiguous" });
  }
  readScheduledAcquisitionJournal({ journalPath: target, maxBytes });
  removeExactMutationLock(lockPath, target, existing);
  return Object.freeze({ recovered: true, recoveryRequired: false, reason: null, mutationId: existing.mutationId });
}

export function transitionScheduledAcquisitionJournalGrant({
  journalPath,
  previousGrantRef,
  nextGrant,
  nowUnix,
} = {}) {
  const validatedGrant = validateScheduledAcquisitionGrant(nextGrant);
  requireGrantRef(previousGrantRef);
  requireUnix(nowUnix, "nowUnix");
  const nextAccountingRef = scheduledAcquisitionGrantAccountingRef(validatedGrant);
  return mutateJournal({ journalPath, maxBytes: validatedGrant.journalPolicy.maxBytes }, (journal) => {
    assertWallClockMonotonic(journal, nowUnix);
    if (journal.grantRef !== previousGrantRef || journal.grantAccountingRef !== nextAccountingRef
      || journal.installationId !== validatedGrant.installationId
      || journal.databaseIdentity !== validatedGrant.databaseIdentity
      || journal.policyIdentity !== validatedGrant.policyIdentity) {
      throw journalError("Scheduler grant transition does not preserve accounting identity", "scheduled_acquisition_grant_transition_invalid");
    }
    const next = clone(journal);
    next.grantRef = validatedGrant.grantRef;
    next.updatedAtUnix = nowUnix;
    next.lastWallUnix = Math.max(next.lastWallUnix, nowUnix);
    return {
      journal: next,
      result: Object.freeze({ transitioned: true, previousGrantRef, grantRef: validatedGrant.grantRef, grantAccountingRef: nextAccountingRef }),
    };
  });
}

export function inspectScheduledAcquisitionUnitState({ journal, unitId, nowUnix } = {}) {
  const value = validateJournal(journal, Number.MAX_SAFE_INTEGER);
  requireUnit(unitId);
  requireUnix(nowUnix, "nowUnix");
  const state = value.units[unitId];
  let disposition = "eligible";
  let reason = null;
  let nextEligibleAtUnix = null;
  if (state.recoveryRequired) {
    disposition = "recovery_required";
    reason = "unit_recovery_required";
  } else if (state.authenticationRequired) {
    disposition = "authentication_required";
    reason = "unit_authentication_required";
  } else if (state.authorizationBlocked) {
    disposition = "authorization_blocked";
    reason = "unit_authorization_blocked";
  } else {
    const lowerBound = maxNullable(state.nextAttemptNotBeforeUnix, state.rateLimitNotBeforeUnix);
    if (lowerBound !== null && nowUnix < lowerBound) {
      disposition = "deferred";
      reason = state.rateLimitNotBeforeUnix !== null && lowerBound === state.rateLimitNotBeforeUnix
        ? "rate_limit_not_before"
        : "backoff_not_before";
      nextEligibleAtUnix = lowerBound;
    }
  }
  return Object.freeze({ unitId, disposition, reason, nextEligibleAtUnix, state });
}

export function inspectScheduledAcquisitionBudget({ journal, grant, unitIds, nowUnix } = {}) {
  const validatedGrant = validateScheduledAcquisitionGrant(grant);
  let value = validateJournal(journal, validatedGrant.journalPolicy.maxBytes);
  assertJournalIdentity(value, validatedGrant);
  requireUnix(nowUnix, "nowUnix");
  const selected = normalizeUnitIds(unitIds);
  value = rollBudgetWindow(value, validatedGrant, nowUnix);
  const required = requestedBudget(validatedGrant, selected);
  const budget = value.budgetWindow;

  for (const unitId of selected) {
    if (budget.unitAttempts[unitId] + 1 > validatedGrant.unitBudgets[unitId].attemptLimit) {
      return Object.freeze({ allowed: false, reason: "unit_attempt_budget_exhausted", required, journal: value });
    }
  }
  if (budget.attempts + required.attempts > validatedGrant.rollingBudget.attemptLimit
    || budget.httpAttempts + required.httpAttempts > validatedGrant.rollingBudget.httpAttemptLimit
    || budget.oauthAttempts + required.oauthAttempts > validatedGrant.rollingBudget.oauthAttemptLimit
    || budget.runtimeMs + required.runtimeMs > validatedGrant.rollingBudget.runtimeMsLimit) {
    return Object.freeze({ allowed: false, reason: "rolling_budget_exhausted", required, journal: value });
  }
  return Object.freeze({ allowed: true, reason: null, required, journal: value });
}

export function reserveScheduledAcquisitionRun({
  journalPath,
  grant,
  runId,
  runtimeEpoch,
  unitIds,
  candidatePlanDigest,
  effectivePlanDigest,
  initialStateBinding,
  nowUnix,
  expectedJournalDigest = null,
} = {}) {
  const validatedGrant = validateScheduledAcquisitionGrant(grant);
  if (expectedJournalDigest !== null) requireDigest(expectedJournalDigest, "expectedJournalDigest");
  requireIdentifier(runId, "runId");
  requireIdentifier(runtimeEpoch, "runtimeEpoch");
  requireDigest(candidatePlanDigest, "candidatePlanDigest");
  requireDigest(effectivePlanDigest, "effectivePlanDigest");
  const stateBinding = normalizeStateBinding(initialStateBinding);
  requireUnix(nowUnix, "nowUnix");
  const selected = normalizeUnitIds(unitIds);
  if (selected.length === 0) throw journalError("Attempt reservation requires at least one acquisition unit");

  return mutateJournal({ journalPath, maxBytes: validatedGrant.journalPolicy.maxBytes }, (journal) => {
    assertJournalIdentity(journal, validatedGrant);
    assertWallClockMonotonic(journal, nowUnix);
    if (expectedJournalDigest !== null && sha256(journal) !== expectedJournalDigest) {
      throw journalError("Journal changed after selection", "scheduler_journal_changed");
    }
    for (const unitId of selected) {
      if (inspectScheduledAcquisitionUnitState({ journal, unitId, nowUnix }).disposition !== "eligible") {
        throw journalError("Selected unit is no longer eligible", "scheduler_unit_no_longer_eligible");
      }
    }
    if (journal.runs.some((run) => run.state === "reserved" || run.state === "started")) {
      throw journalError("Unresolved scheduler attempt blocks new dispatch", "scheduler_attempt_unresolved");
    }
    let next = rollBudgetWindow(journal, validatedGrant, nowUnix);
    const budgetCheck = inspectScheduledAcquisitionBudget({ journal: next, grant: validatedGrant, unitIds: selected, nowUnix });
    if (!budgetCheck.allowed) throw journalError("Scheduler acquisition budget is exhausted", "scheduler_budget_exhausted");
    next = clone(next);
    const required = budgetCheck.required;
    next.budgetWindow.attempts += required.attempts;
    next.budgetWindow.httpAttempts += required.httpAttempts;
    next.budgetWindow.oauthAttempts += required.oauthAttempts;
    next.budgetWindow.runtimeMs += required.runtimeMs;
    next.budgetWindow.lastChargeAtUnix = nowUnix;
    for (const unitId of selected) next.budgetWindow.unitAttempts[unitId] += 1;
    next.runs.push({
      runId,
      runtimeEpoch,
      state: "reserved",
      unitIds: selected,
      candidatePlanDigest,
      effectivePlanDigest,
      initialStateBinding: stateBinding,
      reservedAtUnix: nowUnix,
      startedAtUnix: null,
      completedAtUnix: null,
      outcomeCategory: null,
      finalStateBinding: null,
      reservedBudget: required,
      artifactRefs: [],
      uncertain: false,
      unitOutcomes: [],
      outcomeProvenance: null,
    });
    next.updatedAtUnix = nowUnix;
    next.lastWallUnix = Math.max(next.lastWallUnix, nowUnix);
    next.runtimeEpoch = runtimeEpoch;
    compactJournal(next, validatedGrant.journalPolicy);
    assertTerminalHeadroom(next, validatedGrant.journalPolicy.maxBytes);
    return { journal: next, result: Object.freeze({ runId, reserved: true, reservedBudget: deepFreeze(clone(required)) }) };
  });
}

export function markScheduledAcquisitionRunStarted({ journalPath, grant, runId, runtimeEpoch, nowUnix } = {}) {
  const validatedGrant = validateScheduledAcquisitionGrant(grant);
  requireIdentifier(runId, "runId");
  requireIdentifier(runtimeEpoch, "runtimeEpoch");
  requireUnix(nowUnix, "nowUnix");
  return mutateJournal({ journalPath, maxBytes: validatedGrant.journalPolicy.maxBytes }, (journal) => {
    assertJournalIdentity(journal, validatedGrant);
    assertWallClockMonotonic(journal, nowUnix);
    const next = clone(journal);
    const run = requireRun(next, runId);
    if (run.state !== "reserved" || run.runtimeEpoch !== runtimeEpoch) {
      throw journalError("Scheduler run cannot transition to started", "scheduler_run_state_invalid");
    }
    run.state = "started";
    run.startedAtUnix = nowUnix;
    next.budgetWindow.lastChargeAtUnix = nowUnix;
    next.updatedAtUnix = nowUnix;
    next.lastWallUnix = Math.max(next.lastWallUnix, nowUnix);
    return { journal: next, result: Object.freeze({ runId, started: true }) };
  });
}

/**
 * C1b-J records closed but UNTRUSTED per-unit diagnostics atomically alongside
 * the single conservative budget ledger. No source-bound provider/World State
 * producer exists in this package, therefore even "verified_published" claims
 * NEVER call applyUnitOutcome or grant freshness/auth/zero-request authority.
 */
export function completeScheduledAcquisitionRun({
  journalPath,
  grant,
  runId,
  outcomeCategory,
  finalStateBinding,
  nowUnix,
  retryNotBeforeUnix = null,
  artifactRefs = [],
  unitOutcomes = null,
  cycleStatus = null,
} = {}) {
  const validatedGrant = validateScheduledAcquisitionGrant(grant);
  requireIdentifier(runId, "runId");
  if (!outcomeSet.has(outcomeCategory)) throw journalError("Scheduler outcome category is outside the closed domain");
  const finalBinding = finalStateBinding === null ? null : normalizeStateBinding(finalStateBinding);
  requireUnix(nowUnix, "nowUnix");
  if (retryNotBeforeUnix !== null) requireUnix(retryNotBeforeUnix, "retryNotBeforeUnix");
  const refs = normalizeArtifactRefs(artifactRefs);
  if (unitOutcomes !== null && !Array.isArray(unitOutcomes)) {
    throw journalError("Per-unit outcomes must be an exact bounded array", "scheduled_acquisition_unit_outcome_invalid");
  }
  if (cycleStatus !== null && !["completed", "stopped", "recovery_required"].includes(cycleStatus)) {
    throw journalError("Cycle status is invalid", "scheduled_acquisition_unit_outcome_invalid");
  }

  return mutateJournal({ journalPath, maxBytes: validatedGrant.journalPolicy.maxBytes }, (journal) => {
    assertJournalIdentity(journal, validatedGrant);
    assertWallClockMonotonic(journal, nowUnix);
    const next = clone(journal);
    const run = requireRun(next, runId);
    if (!["reserved", "started"].includes(run.state)) {
      throw journalError("Scheduler run cannot transition to completed", "scheduler_run_state_invalid");
    }
    if (nowUnix < run.reservedAtUnix || (run.startedAtUnix !== null && nowUnix < run.startedAtUnix)) {
      throw journalError("Completion precedes reservation/start", "scheduler_clock_uncertain");
    }
    const synthetic = unitOutcomes === null;
    const inputUnits = synthetic
      ? syntheticOfflineUnitOutcomes(run, outcomeCategory)
      : unitOutcomes;
    const status = cycleStatus ?? (synthetic
      ? (["unknown", "recovery_required"].includes(outcomeCategory) ? "recovery_required" : "stopped")
      : (inputUnits.some((unit) => unit.disposition === "uncertain")
        ? "recovery_required" : "stopped"));
    if (synthetic && cycleStatus !== null && cycleStatus !== status) {
      throw journalError("Synthetic cycle status cannot assert a verified provider cycle", "scheduled_acquisition_unit_outcome_invalid");
    }
    let diagnostic;
    try {
      diagnostic = validateUntrustedScheduledAcquisitionUnitOutcomes({
        version: SCHEDULED_ACQUISITION_UNIT_OUTCOME_CONTRACT_VERSION,
        runId: run.runId, runtimeEpoch: run.runtimeEpoch,
        installationId: validatedGrant.installationId,
        databaseIdentity: validatedGrant.databaseIdentity,
        grantRef: validatedGrant.grantRef, accounts: validatedGrant.accounts,
        codeIdentity: validatedGrant.codeIdentity,
        configIdentity: validatedGrant.configIdentity,
        policyIdentity: validatedGrant.policyIdentity,
        candidatePlanDigest: run.candidatePlanDigest,
        effectivePlanDigest: run.effectivePlanDigest,
        initialStateBinding: run.initialStateBinding,
        finalStateBinding: status === "completed" ? finalBinding : null,
        cycleStatus: status,
        selectedUnits: run.unitIds,
        units: inputUnits,
      });
    } catch {
      throw journalError("Untrusted per-unit claims failed closed validation", "scheduled_acquisition_unit_outcome_invalid");
    }

    run.state = "completed";
    run.completedAtUnix = nowUnix;
    // Synthetic status remains a diagnostic, NEVER a trusted provider success.
    run.outcomeCategory = outcomeCategory;
    run.finalStateBinding = finalBinding;
    run.artifactRefs = refs;
    run.unitOutcomes = clone(diagnostic.units);
    run.outcomeProvenance = synthetic ? "synthetic_offline" : "untrusted_claim";
    run.uncertain = status === "recovery_required" || !synthetic;
    next.budgetWindow.lastChargeAtUnix = nowUnix;

    // An untrusted assertion of real dispatch/contact/publication cannot
    // update the provider's lastOutcome, its auth park, retry schedule or
    // budget. Preserve an explicit recovery block instead.
    if (run.uncertain) {
      // Cycle-level uncertainty blocks ALL reserved/selected units from a
      // later dispatch until explicit reviewed recovery. It must NOT stamp
      // a never-dispatched unit with a fabricated failed/completed timestamp.
      for (const unit of diagnostic.units) {
        const state = next.units[unit.unitId];
        state.recoveryRequired = true;
        if (unit.disposition !== "selected_not_executed"
          && unit.disposition !== "blocked_pre_dispatch") {
          state.lastOutcome = "recovery_required";
          state.lastCompletedAtUnix = nowUnix;
        }
      }
    }
    next.updatedAtUnix = nowUnix;
    next.lastWallUnix = Math.max(next.lastWallUnix, nowUnix);
    compactJournal(next, validatedGrant.journalPolicy);
    return {
      journal: next,
      result: Object.freeze({
        runId, completed: true, outcomeCategory,
        outcomeProvenance: run.outcomeProvenance,
        recoveryRequired: run.uncertain,
      }),
    };
  });
}


/** G1 fixture-only workspace: generated internally, never an injected DB or journal path. */
export function createTrustedMoodleDisposableWorkspace() {
  if (process.env.JARVIS_OPERATION_MODE !== "halt" || process.env.JARVIS_ALLOW_NETWORK !== "false") {
    throw journalError("Fixture workspace requires HALT and network disabled", "fixture_boundary_denied");
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-t4a1-fixture-"));
  const token = Object.freeze(Object.create(null));
  disposableWorkspaces.set(token, Object.freeze({ directory,
    dbPath: path.join(directory, "world.sqlite"),
    journalPath: path.join(directory, "journal.json") }));
  return token;
}

export function assertTrustedMoodleDisposableSession(session) {
  if (process.env.JARVIS_OPERATION_MODE !== "halt" || process.env.JARVIS_ALLOW_NETWORK !== "false") {
    throw journalError("Fixture authority cannot enter live mode", "fixture_boundary_denied");
  }
  const workspace = disposableWorkspaces.get(session);
  if (!workspace || !fs.existsSync(workspace.directory) ||
    fs.realpathSync(workspace.directory) !== workspace.directory ||
    !fs.statSync(workspace.directory).isDirectory()) {
    throw journalError("Unbranded or abandoned disposable workspace", "fixture_boundary_denied");
  }
  for (const file of [workspace.dbPath, workspace.journalPath]) {
    if (fs.existsSync(file) && (fs.lstatSync(file).isSymbolicLink() ||
      !fs.statSync(file).isFile() || path.dirname(fs.realpathSync(file)) !== workspace.directory)) {
      throw journalError("Fixture path escaped disposable workspace", "fixture_boundary_denied");
    }
  }
  return workspace;
}

export function disposeTrustedMoodleDisposableWorkspace(session) {
  const workspace = disposableWorkspaces.get(session);
  if (!workspace) throw journalError("Not a disposable fixture", "fixture_boundary_denied");
  disposableWorkspaces.delete(session);
  fs.rmSync(workspace.directory, { recursive: true, force: true });
}

/** Capture a private pre-cycle source-run boundary; never caller data. */
export function captureTrustedMoodleSourceBoundary({ session, grant, runId, runtimeEpoch, sourceAccount,
  initialStateBinding, nowUnix, candidatePlanDigest, effectivePlanDigest } = {}) {
  const ws = assertTrustedMoodleDisposableSession(session);
  const approved = validateScheduledAcquisitionGrant(grant);
  if (sourceAccount !== approved.accounts.moodle) throw journalError("Account mismatch", "trusted_moodle_boundary_invalid");
  const journal = readScheduledAcquisitionJournal({ journalPath: ws.journalPath, maxBytes: approved.journalPolicy.maxBytes });
  assertJournalIdentity(journal, approved);
  const run = requireRun(journal, runId);
  if (run.state !== "started" || run.runtimeEpoch !== runtimeEpoch ||
    run.unitIds.length !== 1 || run.unitIds[0] !== "moodle:capabilities" ||
    run.candidatePlanDigest !== candidatePlanDigest || run.effectivePlanDigest !== effectivePlanDigest ||
    canonicalJson(run.initialStateBinding) !== canonicalJson(initialStateBinding) ||
    run.reservedBudget.httpAttempts !== 1 || run.reservedBudget.oauthAttempts !== 0) {
    throw journalError("Started reservation mismatch", "trusted_moodle_boundary_invalid");
  }
  const access = inspectWorldStateAccess(ws.dbPath);
  if (access.owner || access.publication || access.leases.some(l=>l.kind==="write")) {
    throw journalError("World State not quiescent", "trusted_moodle_boundary_invalid");
  }
  const replay = verifyReplay(ws.dbPath);
  const fingerprint = computeWorldStateDurableFingerprint(ws.dbPath);
  if (!replay.matched || replay.actualDigest !== initialStateBinding.replayDigest ||
    fingerprint !== initialStateBinding.durableFingerprint) {
    throw journalError("Initial durable binding mismatch", "trusted_moodle_boundary_invalid");
  }
  const store = openReadOnlyStore(ws.dbPath);
  let priorRunId;
  try {
    if (store.integrityCheck() !== "ok" || store.getStatus().activeLocks !== 0) throw new Error("unsafe state");
    priorRunId = store.getLatestRunForScope({sourceType:"vu_moodle",sourceAccount,scope:"source_capabilities"})?.id ?? null;
  } finally { store.close(); }
  const witness = Object.freeze(Object.create(null));
  trustedMoodleBoundaries.set(witness, Object.freeze({ session, grantRef: approved.grantRef,
    runId, runtimeEpoch, sourceAccount, initialStateBinding: structuredClone(initialStateBinding),
    nowUnix, candidatePlanDigest, effectivePlanDigest, priorRunId,
    reservedBudget: structuredClone(run.reservedBudget) }));
  return witness;
}

/**
 * Verify the in-process branded lease AND the durable single-flight file while
 * holding the journal mutation lock. Neither a copied lease nor a fixture
 * witness proves that scheduler liveness is still exclusively owned.
 */
function assertTrustedMoodleSingleFlight({ lease, journalPath, run, journal }) {
  const target = normalizeAbsolutePath(journalPath);
  if (!lease || typeof lease !== "object" || !activeLeases.has(lease) ||
    lease.version !== "scheduled-acquisition-single-flight-lease-v1" ||
    lease.journalPath !== target || lease.lockPath !== schedulerLockPath(target) ||
    lease.runId !== run.runId || lease.runtimeEpoch !== run.runtimeEpoch ||
    journal.runtimeEpoch !== run.runtimeEpoch) {
    throw journalError("Trusted Moodle single-flight lease is not active and exactly bound", "trusted_moodle_single_flight_invalid");
  }
  // readSchedulerLock independently checks the exact journal path hash, shape,
  // on-disk version, and file existence. A bad file cannot be waived by the
  // branded in-memory lease; even a well-formed *foreign* file is refused.
  const lock = readSchedulerLock(lease.lockPath, target);
  if (lock.runId !== run.runId || lock.runtimeEpoch !== run.runtimeEpoch ||
    lock.acquiredAtUnix !== run.reservedAtUnix) {
    throw journalError("Trusted Moodle single-flight lock changed", "trusted_moodle_single_flight_mismatch");
  }
}

/**
 * Separate trusted finalization; the untrusted C1b-J completion API is untouched.
 * The private receipt is consumed within the journal mutation lock, and durable
 * World State is independently inspected before publishing the terminal record.
 */
export function completeTrustedMoodleVerifiedRun({ session, witness, receipt, grant, nowUnix,
  cycle, singleFlightLease } = {}) {
  const ws = assertTrustedMoodleDisposableSession(session);
  const bound = trustedMoodleBoundaries.get(witness);
  if (!bound || consumedTrustedBoundaries.has(witness) || bound.session !== session) {
    throw journalError("Trusted witness missing or used", "trusted_moodle_witness_invalid");
  }
  const approved = validateScheduledAcquisitionGrant(grant);
  if (approved.grantRef !== bound.grantRef || !Number.isSafeInteger(nowUnix) || nowUnix < bound.nowUnix ||
    cycle?.cycleId !== bound.runId || cycle?.status !== "completed" || cycle?.recoveryRequired !== false ||
    cycle?.moodleSourceEvidence?.status !== "verified" || cycle?.moodleSourceEvidence?.cycleId !== bound.runId ||
    cycle?.moodleSourceEvidence?.sourceAccount !== bound.sourceAccount ||
    cycle?.moodleSourceEvidence?.sourceKeys?.join() !== "capabilities" ||
    cycle?.moodleSourceEvidence?.scopes?.join() !== "source_capabilities") {
    throw journalError("Trusted source envelope does not match", "trusted_moodle_source_invalid");
  }
  // Hold a read lease across verification and the existing journal atomic write.
  const store = openReadOnlyStore(ws.dbPath);
  try {
    return mutateJournal({ journalPath: ws.journalPath, maxBytes: approved.journalPolicy.maxBytes }, (journal) => {
      assertJournalIdentity(journal, approved);
      assertWallClockMonotonic(journal, nowUnix);
      const run = requireRun(journal, bound.runId);
      if (run.state !== "started" || run.runtimeEpoch !== bound.runtimeEpoch ||
        run.startedAtUnix === null || run.candidatePlanDigest !== bound.candidatePlanDigest ||
        run.effectivePlanDigest !== bound.effectivePlanDigest ||
        canonicalJson(run.initialStateBinding) !== canonicalJson(bound.initialStateBinding) ||
        canonicalJson(run.reservedBudget) !== canonicalJson(bound.reservedBudget) ||
        journal.runtimeEpoch !== bound.runtimeEpoch) {
        throw journalError("Started journal run changed", "trusted_moodle_journal_drift");
      }
      // This assertion runs inside mutateJournal's exclusive mutation lock,
      // before receipt consumption or any verified terminal journal write.
      assertTrustedMoodleSingleFlight({
        lease: singleFlightLease, journalPath: ws.journalPath, run, journal,
      });
      const access = inspectWorldStateAccess(ws.dbPath);
      if (access.owner || access.publication || access.leases.some(l => l.kind === "write") ||
        store.integrityCheck() !== "ok" || store.getStatus().activeLocks !== 0) {
        throw journalError("World State not fully released", "trusted_moodle_world_state_unsafe");
      }
      const identity = { sourceType:"vu_moodle",sourceAccount:bound.sourceAccount,scope:"source_capabilities" };
      const latest = store.getLatestRunForScope(identity);
      const projection = store.getProjectionScope(identity);
      const checkpoint = store.getCheckpoint(identity);
      if (!latest || latest.id === bound.priorRunId || latest.status !== "verified" ||
        latest.triggerName !== "supervised_acquisition" || latest.operationMode !== "read_only" ||
        latest.startedAt !== new Date(bound.nowUnix*1000).toISOString() ||
        latest.finishedAt !== latest.startedAt || latest.errorCode !== null ||
        projection.status !== "verified" || !checkpoint ||
        projection.lastCompleteRunId !== latest.id || checkpoint.lastCompleteRunId !== latest.id) {
        throw journalError("No independently verified new source run", "trusted_moodle_source_invalid");
      }
      // Complete-scope durable commit, not merely latest-run or projection claims.
      const db = new DatabaseSync(ws.dbPath, { readOnly:true });
      let commit;
      try {
        db.exec("PRAGMA query_only=ON; BEGIN");
        commit = db.prepare(`SELECT id,commit_kind FROM scope_commit WHERE source_type=? AND source_account=? AND scope=? AND run_id=? ORDER BY id DESC LIMIT 1`)
          .get("vu_moodle", bound.sourceAccount,"source_capabilities",latest.id);
        db.exec("COMMIT");
      } finally { db.close(); }
      if (!commit || commit.commit_kind !== "complete_scope") {
        throw journalError("Source commit absent", "trusted_moodle_source_invalid");
      }
      const replay = verifyReplay(ws.dbPath);
      const fingerprint = computeWorldStateDurableFingerprint(ws.dbPath);
      if (!replay.matched || replay.actualDigest === bound.initialStateBinding.replayDigest ||
        replay.actualDigest !== cycle.finalReplayDigest || !/^[a-f0-9]{64}$/.test(fingerprint)) {
        throw journalError("Replay/fingerprint invalid", "trusted_moodle_replay_invalid");
      }
      const observed = consumeTrustedMoodleFixtureReceipt(receipt, {
        session, runId: bound.runId, account: bound.sourceAccount,
      });
      if (observed.attempts !== 1 || observed.oauthAttempts !== 0 || !observed.ownerId ||
        cycle.moodleSourceEvidence?.ownerId !== observed.ownerId) {
        throw journalError("Transport/owner not independently paired", "trusted_moodle_transport_invalid");
      }
      consumedTrustedBoundaries.add(witness);
      const next = clone(journal);
      const current = requireRun(next, bound.runId);
      const finalBinding = { replayDigest: replay.actualDigest, durableFingerprint: fingerprint };
      const evidenceRef = `sha256:${sha256({ version:"t4a1-fixture-verified-v1",runId:bound.runId,
        grantRef:bound.grantRef,baseline:bound.initialStateBinding,finalBinding,latestRunId:latest.id,
        commitId:commit.id,attempts:1,attemptLedger:observed.ledger,ownerId:observed.ownerId })}`;
      current.state="completed";
      current.completedAtUnix=nowUnix;
      current.outcomeCategory="completed";
      current.finalStateBinding=finalBinding;
      current.artifactRefs=[evidenceRef];
      current.unitOutcomes=[{
        unitId:"moodle:capabilities",disposition:"completed",dispatch:"dispatched",
        providerContact:"attempted",publication:"verified_published",errorCode:null,
        retryNotBeforeUnix:null,httpAttempts:1,oauthAttempts:0,evidenceRefs:[evidenceRef],
        initialStateBinding:bound.initialStateBinding,finalStateBinding:finalBinding,
      }];
      current.outcomeProvenance="trusted_moodle_verified";
      current.uncertain=false;
      next.budgetWindow.lastChargeAtUnix=nowUnix;
      applyUnitOutcome(next.units["moodle:capabilities"],{
        unitId:"moodle:capabilities",grantRef:approved.grantRef,outcomeCategory:"completed",nowUnix,
        retryNotBeforeUnix:null,
      });
      next.updatedAtUnix=nowUnix;
      next.lastWallUnix=Math.max(next.lastWallUnix,nowUnix);
      compactJournal(next,approved.journalPolicy);
      return { journal:next, result:Object.freeze({
        simulationOnly:true,trust:"simulation_only",completed:true,runId:bound.runId,
        outcomeProvenance:"trusted_moodle_verified",evidenceRef,sourceRunId:latest.id,
        httpAttempts:1,oauthAttempts:0,
      }) };
    });
  } finally { store.close(); }
}

function syntheticOfflineUnitOutcomes(run, category) {
  // The synthetic executor can observe a local code result, NOT a source read.
  // No selected unit is "completed"/"verified_published" as a result.
  // "completed" here describes only the offline synthetic executor, not a
  // completed *provider* unit; record an explicit pre-dispatch diagnostic.
  const blocked = !["recovery_required", "unknown"].includes(category);
  const uncertain = ["recovery_required", "unknown"].includes(category);
  return run.unitIds.map((unitId, index) => ({
    unitId,
    disposition: index === 0 && uncertain ? "uncertain"
      : index === 0 && blocked ? "blocked_pre_dispatch" : "selected_not_executed",
    dispatch: index === 0 && uncertain ? "unknown" : "not_dispatched",
    providerContact: "unknown",
    publication: "unknown",
    errorCode: index === 0 && uncertain ? "recovery_required"
      : index === 0 && blocked
        ? (["transient_failure", "rate_limited", "authentication_required",
          "permission_denied", "malformed_result", "replay_integrity_failure"].includes(category)
          ? category : "blocked_dependency") : null,
    retryNotBeforeUnix: null,
    httpAttempts: null,
    oauthAttempts: null,
    evidenceRefs: [],
    initialStateBinding: run.initialStateBinding,
    finalStateBinding: null,
  }));
}

export function recordScheduledAcquisitionNoopReceipt({
  journalPath,
  grant,
  runId,
  candidatePlanDigest,
  effectivePlanDigest,
  reason,
  nextEligibleAtUnix = null,
  nowUnix,
} = {}) {
  const validatedGrant = validateScheduledAcquisitionGrant(grant);
  requireIdentifier(runId, "runId");
  requireDigest(candidatePlanDigest, "candidatePlanDigest");
  requireDigest(effectivePlanDigest, "effectivePlanDigest");
  requireIdentifier(reason, "reason");
  requireUnix(nowUnix, "nowUnix");
  if (nextEligibleAtUnix !== null) requireUnix(nextEligibleAtUnix, "nextEligibleAtUnix");
  return mutateJournal({ journalPath, maxBytes: validatedGrant.journalPolicy.maxBytes }, (journal) => {
    assertJournalIdentity(journal, validatedGrant);
    assertWallClockMonotonic(journal, nowUnix);
    const next = clone(journal);
    next.receipts.push({
      runId,
      kind: "reconciliation",
      status: "no_op",
      recordedAtUnix: nowUnix,
      reason,
      candidatePlanDigest,
      effectivePlanDigest,
      nextEligibleAtUnix,
    });
    next.updatedAtUnix = nowUnix;
    next.lastWallUnix = Math.max(next.lastWallUnix, nowUnix);
    compactJournal(next, validatedGrant.journalPolicy);
    return { journal: next, result: Object.freeze({ recorded: true, runId }) };
  });
}

export function recordScheduledAcquisitionRecovery({
  journalPath,
  grant,
  recoveryKind,
  recoveryEvidenceDigest,
  operatorStateDigest,
  runIds,
  unitIds,
  nowUnix,
} = {}) {
  const validatedGrant = validateScheduledAcquisitionGrant(grant);
  if (!RECOVERY_KINDS.has(recoveryKind)) throw journalError("Scheduler recovery kind is outside the closed domain", "scheduled_acquisition_recovery_invalid");
  requireDigest(recoveryEvidenceDigest, "recoveryEvidenceDigest");
  requireDigest(operatorStateDigest, "operatorStateDigest");
  const selected = normalizeUnitIds(unitIds);
  if (selected.length === 0) throw journalError("Scheduler recovery must cover at least one acquisition unit", "scheduled_acquisition_recovery_scope_mismatch");
  const requestedRunIds = normalizeRunIds(runIds);
  requireUnix(nowUnix, "nowUnix");

  return mutateJournal({ journalPath, maxBytes: validatedGrant.journalPolicy.maxBytes }, (journal) => {
    assertJournalIdentity(journal, validatedGrant);
    assertWallClockMonotonic(journal, nowUnix);
    const next = clone(journal);
    const unresolved = next.runs.filter((run) => run.state === "reserved" || run.state === "started");
    const unresolvedRunIds = sortIdentifiers(unresolved.map((run) => run.runId));
    let affectedUnits = selected;

    if (recoveryKind === "uncertain_run_reconciled") {
      if (unresolved.length === 0 || canonicalJson(requestedRunIds) !== canonicalJson(unresolvedRunIds)) {
        throw journalError("Recovery evidence does not bind the exact unresolved scheduler runs", "scheduled_acquisition_recovery_scope_mismatch");
      }
      affectedUnits = normalizeUnitIds([...new Set(unresolved.flatMap((run) => run.unitIds))]);
      if (canonicalJson(selected) !== canonicalJson(affectedUnits)) {
        throw journalError("Recovery evidence does not cover every unit in the unresolved run set", "scheduled_acquisition_recovery_scope_mismatch");
      }
    } else if (requestedRunIds.length !== 0) {
      throw journalError("Unit-state recovery cannot claim unresolved scheduler runs", "scheduled_acquisition_recovery_scope_mismatch");
    }

    const recoveryRef = `sha256:${sha256({
      version: SCHEDULED_ACQUISITION_RECOVERY_VERSION,
      recoveryKind,
      recoveryEvidenceDigest,
      operatorStateDigest,
      grantRef: validatedGrant.grantRef,
      runIds: requestedRunIds,
      unitIds: selected,
    })}`;

    if (recoveryKind === "uncertain_run_reconciled") {
      for (const run of unresolved) {
        run.state = "completed";
        run.completedAtUnix = nowUnix;
        run.outcomeCategory = "unknown";
        run.finalStateBinding = null;
        run.artifactRefs = [recoveryRef];
        run.unitOutcomes = syntheticOfflineUnitOutcomes(run, "recovery_required").map((unit) => ({
          ...unit, evidenceRefs: [recoveryRef],
        }));
        run.outcomeProvenance = "recovery_recorded";
        run.uncertain = true;
      }
      next.budgetWindow.lastChargeAtUnix = nowUnix;
      for (const unitId of affectedUnits) {
        next.units[unitId].recoveryRequired = true;
        next.units[unitId].lastOutcome = "recovery_required";
      }
    } else if (recoveryKind === "world_state_recovered") {
      for (const unitId of selected) {
        if (next.units[unitId].recoveryRequired !== true) {
          throw journalError("World-State recovery does not match the selected unit block", "scheduled_acquisition_recovery_state_mismatch");
        }
        next.units[unitId].recoveryRequired = false;
      }
    } else if (recoveryKind === "authentication_reauthorized") {
      for (const unitId of selected) {
        if (next.units[unitId].authenticationRequired !== true) {
          throw journalError("Authentication recovery does not match the selected unit block", "scheduled_acquisition_recovery_state_mismatch");
        }
        next.units[unitId].authenticationRequired = false;
      }
    } else if (recoveryKind === "permission_reauthorized") {
      for (const unitId of selected) {
        if (next.units[unitId].authorizationBlocked !== true) {
          throw journalError("Permission recovery does not match the selected unit block", "scheduled_acquisition_recovery_state_mismatch");
        }
        next.units[unitId].authorizationBlocked = false;
      }
    }

    for (const unitId of selected) next.units[unitId].lastRecoveryRef = recoveryRef;
    next.updatedAtUnix = nowUnix;
    next.lastWallUnix = Math.max(next.lastWallUnix, nowUnix);
    compactJournal(next, validatedGrant.journalPolicy);
    return {
      journal: next,
      result: Object.freeze({
        recovered: true,
        recoveryKind,
        recoveryRef,
        runIds: Object.freeze([...requestedRunIds]),
        unitIds: Object.freeze([...selected]),
      }),
    };
  });
}

function applyUnitOutcome(state, { unitId, grantRef, outcomeCategory, nowUnix, retryNotBeforeUnix }) {
  state.lastOutcome = outcomeCategory;
  state.lastCompletedAtUnix = nowUnix;
  if (outcomeCategory === "completed") {
    state.failureStreak = 0;
    state.nextAttemptNotBeforeUnix = null;
    state.rateLimitNotBeforeUnix = null;
    state.authenticationRequired = false;
    state.authorizationBlocked = false;
    state.recoveryRequired = false;
    return;
  }
  if (outcomeCategory === "transient_failure") {
    state.failureStreak += 1;
    const base = SCHEDULED_ACQUISITION_TRANSIENT_BACKOFF_SECONDS[
      Math.min(state.failureStreak - 1, SCHEDULED_ACQUISITION_TRANSIENT_BACKOFF_SECONDS.length - 1)
    ];
    const jitter = stableJitterSeconds({ grantRef, unitId, failureStreak: state.failureStreak, baseSeconds: base });
    state.nextAttemptNotBeforeUnix = Math.max(nowUnix + base + jitter, retryNotBeforeUnix ?? 0);
    return;
  }
  if (outcomeCategory === "rate_limited") {
    state.rateLimitNotBeforeUnix = retryNotBeforeUnix ?? nowUnix + 6 * 60 * 60;
    state.nextAttemptNotBeforeUnix = maxNullable(state.nextAttemptNotBeforeUnix, state.rateLimitNotBeforeUnix);
    return;
  }
  if (outcomeCategory === "authentication_required") {
    state.authenticationRequired = true;
    return;
  }
  if (outcomeCategory === "permission_denied") {
    state.authorizationBlocked = true;
    return;
  }
  state.recoveryRequired = true;
}

export function stableJitterSeconds({ grantRef, unitId, failureStreak, baseSeconds } = {}) {
  requireGrantRef(grantRef);
  requireUnit(unitId);
  requireBoundedInteger(failureStreak, 1, 1_000_000, "failureStreak");
  requireBoundedInteger(baseSeconds, 1, 86_400, "baseSeconds");
  const maxJitter = Math.min(300, Math.floor(baseSeconds / 10));
  if (maxJitter <= 0) return 0;
  const value = Number.parseInt(sha256(`${grantRef}\0${unitId}\0${failureStreak}`).slice(0, 8), 16);
  return value % (maxJitter + 1);
}

function requestedBudget(grant, selected) {
  const unitAttempts = Object.fromEntries(SCHEDULED_ACQUISITION_UNIT_ORDER.map((unitId) => [unitId, selected.includes(unitId) ? 1 : 0]));
  return deepFreeze({
    attempts: selected.length,
    httpAttempts: selected.reduce((sum, unitId) => sum + grant.unitBudgets[unitId].httpAttemptLimit, 0),
    oauthAttempts: selected.reduce((sum, unitId) => sum + grant.unitBudgets[unitId].oauthAttemptLimit, 0),
    runtimeMs: selected.reduce((sum, unitId) => sum + grant.unitBudgets[unitId].runtimeMsLimit, 0),
    unitAttempts,
  });
}

// V3 conservative trailing-window bound: charge remains until one full
// window after its latest possible consumption (including completion/recovery).
// May under-admit but never over-admits relative to a true trailing window.
function rollBudgetWindow(journal, grant, nowUnix) {
  const last = journal.budgetWindow.lastChargeAtUnix;
  if (last === null || nowUnix < last || nowUnix - last < grant.rollingBudget.windowSeconds
    || journal.runs.some((run) => run.state !== "completed")) return journal;
  const next = clone(journal);
  next.budgetWindow = {
    startedAtUnix: nowUnix,
    lastChargeAtUnix: null,
    attempts: 0,
    httpAttempts: 0,
    oauthAttempts: 0,
    runtimeMs: 0,
    unitAttempts: Object.fromEntries(SCHEDULED_ACQUISITION_UNIT_ORDER.map((unitId) => [unitId, 0])),
  };
  return next;
}
function compactJournal(journal, policy) {
  const protectedRuns = journal.runs.filter((run) => run.state !== "completed" || run.uncertain);
  if (protectedRuns.length > policy.maxRuns) {
    throw journalError("Essential run evidence count exceeded", "scheduler_journal_capacity_exhausted");
  }
  const ordinary = journal.runs.filter((run) => run.state === "completed" && !run.uncertain);
  const slots = policy.maxRuns - protectedRuns.length;
  journal.runs = [...protectedRuns, ...(slots === 0 ? [] : ordinary.slice(-slots))];
  journal.receipts = journal.receipts.slice(-policy.maxNoopReceipts);
}
function assertTerminalHeadroom(journal, maxBytes) {
  const probe = clone(journal);
  const run = [...probe.runs].reverse().find((item) => item.state === "reserved");
  if (!run) throw journalError("Reservation lost", "scheduler_journal_capacity_exhausted");
  run.state = "completed";
  run.startedAtUnix = run.reservedAtUnix;
  run.completedAtUnix = run.reservedAtUnix;
  run.outcomeCategory = "replay_integrity_failure";
  run.finalStateBinding = { replayDigest: "a".repeat(64), durableFingerprint: "b".repeat(64) };
  run.artifactRefs = Array.from({ length: 16 }, (_, i) => "sha256:" + i.toString(16).padStart(64, "0"));
  run.uncertain = true;
  run.outcomeProvenance = "recovery_recorded";
  // Deliberately over-approximate each terminal per-unit field independent
  // of valid cross-field combinations: an untrusted diagnostic cannot exceed
  // this byte envelope AFTER the reservation has already charged budgets.
  run.unitOutcomes = run.unitIds.map((unitId) => ({
    unitId,
    disposition: "selected_not_executed",
    dispatch: "not_dispatched",
    providerContact: "zero_attested",
    publication: "not_published_attested",
    errorCode: "provider_contact_uncertain",
    retryNotBeforeUnix: Number.MAX_SAFE_INTEGER,
    httpAttempts: 1_000_000, oauthAttempts: 1_000_000,
    evidenceRefs: Array.from({ length: 16 }, (_, i) => "sha256:" + i.toString(16).padStart(64, "0")),
    initialStateBinding: run.initialStateBinding,
    finalStateBinding: { replayDigest: "a".repeat(64), durableFingerprint: "b".repeat(64) },
  }));
  for (const unitId of run.unitIds) {
    const unit = probe.units[unitId];
    unit.nextAttemptNotBeforeUnix = Number.MAX_SAFE_INTEGER;
    unit.rateLimitNotBeforeUnix = Number.MAX_SAFE_INTEGER;
    unit.lastCompletedAtUnix = Number.MAX_SAFE_INTEGER;
    unit.lastOutcome = "recovery_required";
    unit.lastRecoveryRef = "sha256:" + "f".repeat(64);
  }
  if (Buffer.byteLength(JSON.stringify(probe, null, 2) + "\n", "utf8") > maxBytes) {
    throw journalError("No terminal evidence headroom", "scheduler_journal_capacity_exhausted");
  }
}
function mutateJournal({ journalPath, maxBytes }, mutator) {
  const target = normalizeAbsolutePath(journalPath);
  const lockPath = mutationLockPath(target);
  const lockRecord = Object.freeze({
    version: SCHEDULED_ACQUISITION_MUTATION_LOCK_VERSION,
    journalPathHash: sha256(target),
    mutationId: randomUUID(),
  });
  try {
    fs.writeFileSync(lockPath, JSON.stringify(lockRecord) + "\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (cause) {
    if (cause?.code === "EEXIST") {
      try { readMutationLock(lockPath, target); } catch {}
      throw new ScheduledAcquisitionJournalError(
        "Scheduler journal mutation liveness is unresolved",
        "scheduled_acquisition_journal_mutation_liveness_ambiguous",
        cause,
      );
    }
    throw new ScheduledAcquisitionJournalError("Scheduler journal mutation lock is unavailable", "scheduled_acquisition_journal_busy", cause);
  }

  let result;
  let failure = null;
  try {
    const current = readScheduledAcquisitionJournal({ journalPath: target, maxBytes });
    const mutation = mutator(current);
    const next = validateJournal(mutation.journal, maxBytes);
    writeJournalAtomic(target, next, maxBytes);
    result = mutation.result;
  } catch (cause) {
    failure = cause;
  }

  let cleanupFailure = null;
  try {
    removeExactMutationLock(lockPath, target, lockRecord);
  } catch (cause) {
    cleanupFailure = cause;
  }
  if (failure) throw failure;
  if (cleanupFailure) {
    throw new ScheduledAcquisitionJournalError(
      "Scheduler journal mutation completed but lock cleanup is unverified",
      "scheduled_acquisition_journal_mutation_cleanup_failed",
      cleanupFailure,
    );
  }
  return result;
}

function validateJournal(value, maxBytes) {
  if (!isPlainObject(value) || !hasExactKeys(value, JOURNAL_KEYS) || value.version !== SCHEDULED_ACQUISITION_JOURNAL_VERSION) {
    throw journalError("Scheduler journal has an invalid closed shape", "scheduled_acquisition_journal_corrupt");
  }
  requireIdentifier(value.installationId, "installationId");
  requireIdentifier(value.databaseIdentity, "databaseIdentity");
  requireIdentifier(value.policyIdentity, "policyIdentity");
  requireGrantRef(value.grantRef);
  requireGrantAccountingRef(value.grantAccountingRef, { allowLegacyGrantRef: true });
  requireUnix(value.createdAtUnix, "createdAtUnix");
  requireUnix(value.updatedAtUnix, "updatedAtUnix");
  requireUnix(value.lastWallUnix, "lastWallUnix");
  requireIdentifier(value.runtimeEpoch, "runtimeEpoch");
  validateBudgetWindow(value.budgetWindow);
  if (value.budgetWindow.lastChargeAtUnix !== null && value.budgetWindow.lastChargeAtUnix > value.lastWallUnix) throw journalError("Future charge timestamp", "scheduled_acquisition_journal_corrupt");
  validateUnits(value.units);
  if (!Array.isArray(value.runs) || !Array.isArray(value.receipts)) throw journalError("Scheduler journal run/receipt state is invalid", "scheduled_acquisition_journal_corrupt");
  for (const run of value.runs) validateRun(run);
  for (const receipt of value.receipts) validateReceipt(receipt);
  if (new Set(value.runs.map((run) => run.runId)).size !== value.runs.length || value.runs.length > 4_096 || value.receipts.length > 1_024) throw journalError("Unbounded or duplicate evidence", "scheduled_acquisition_journal_corrupt");
  const encoded = Buffer.byteLength(JSON.stringify(value), "utf8");
  if (encoded > maxBytes) throw journalError("Scheduler journal exceeds its storage budget", "scheduled_acquisition_journal_budget_exceeded");
  return deepFreeze(clone(value));
}

function validateBudgetWindow(value) {
  if (!isPlainObject(value) || !hasExactKeys(value, BUDGET_WINDOW_KEYS)) throw journalError("Scheduler budget window is corrupt", "scheduled_acquisition_journal_corrupt");
  requireUnix(value.startedAtUnix, "startedAtUnix");
  if (value.lastChargeAtUnix !== null) {
    requireUnix(value.lastChargeAtUnix, "lastChargeAtUnix");
    if (value.lastChargeAtUnix < value.startedAtUnix) throw journalError("Charge precedes window", "scheduled_acquisition_journal_corrupt");
  }
  for (const key of ["attempts", "httpAttempts", "oauthAttempts", "runtimeMs"]) requireNonNegative(value[key], key);
  if (!isPlainObject(value.unitAttempts) || !hasExactKeys(value.unitAttempts, SCHEDULED_ACQUISITION_UNIT_ORDER)) throw journalError("Per-unit attempt accounting is corrupt", "scheduled_acquisition_journal_corrupt");
  for (const count of Object.values(value.unitAttempts)) requireNonNegative(count, "unitAttempts");
  const charged = value.attempts > 0 || value.httpAttempts > 0 || value.oauthAttempts > 0 || value.runtimeMs > 0 || Object.values(value.unitAttempts).some((n) => n > 0);
  if (charged !== (value.lastChargeAtUnix !== null)) throw journalError("Charge and counter mismatch", "scheduled_acquisition_journal_corrupt");
}

function validateUnits(value) {
  if (!isPlainObject(value) || !hasExactKeys(value, SCHEDULED_ACQUISITION_UNIT_ORDER)) throw journalError("Scheduler unit state is corrupt", "scheduled_acquisition_journal_corrupt");
  for (const state of Object.values(value)) {
    if (!isPlainObject(state) || !hasExactKeys(state, UNIT_STATE_KEYS)) throw journalError("Scheduler unit record is corrupt", "scheduled_acquisition_journal_corrupt");
    requireNonNegative(state.failureStreak, "failureStreak");
    for (const key of ["nextAttemptNotBeforeUnix", "rateLimitNotBeforeUnix", "lastCompletedAtUnix"]) {
      if (state[key] !== null) requireUnix(state[key], key);
    }
    for (const key of ["authenticationRequired", "authorizationBlocked", "recoveryRequired"]) {
      if (typeof state[key] !== "boolean") throw journalError("Scheduler unit block state is corrupt", "scheduled_acquisition_journal_corrupt");
    }
    if (state.lastOutcome !== null && !outcomeSet.has(state.lastOutcome)) throw journalError("Scheduler unit outcome is corrupt", "scheduled_acquisition_journal_corrupt");
    if (state.lastRecoveryRef !== null && !ARTIFACT_REF.test(state.lastRecoveryRef)) throw journalError("Scheduler unit recovery reference is corrupt", "scheduled_acquisition_journal_corrupt");
  }
}

function validateRun(run) {
  if (!isPlainObject(run) || !hasExactKeys(run, RUN_KEYS)) throw journalError("Scheduler run record is corrupt", "scheduled_acquisition_journal_corrupt");
  requireIdentifier(run.runId, "runId");
  requireIdentifier(run.runtimeEpoch, "runtimeEpoch");
  if (!["reserved", "started", "completed"].includes(run.state)) throw journalError("Scheduler run state is corrupt", "scheduled_acquisition_journal_corrupt");
  normalizeUnitIds(run.unitIds);
  requireDigest(run.candidatePlanDigest, "candidatePlanDigest");
  requireDigest(run.effectivePlanDigest, "effectivePlanDigest");
  normalizeStateBinding(run.initialStateBinding);
  requireUnix(run.reservedAtUnix, "reservedAtUnix");
  if (run.startedAtUnix !== null) requireUnix(run.startedAtUnix, "startedAtUnix");
  if (run.completedAtUnix !== null) requireUnix(run.completedAtUnix, "completedAtUnix");
  if (run.outcomeCategory !== null && !outcomeSet.has(run.outcomeCategory)) throw journalError("Scheduler run outcome is corrupt", "scheduled_acquisition_journal_corrupt");
  if (run.finalStateBinding !== null) normalizeStateBinding(run.finalStateBinding);
  validateReservedBudget(run.reservedBudget);
  normalizeArtifactRefs(run.artifactRefs);
  if (typeof run.uncertain !== "boolean") throw journalError("Scheduler run uncertainty state is corrupt", "scheduled_acquisition_journal_corrupt");
  if (run.outcomeProvenance !== null && !OUTCOME_PROVENANCE.has(run.outcomeProvenance)) {
    throw journalError("Untrusted outcome provenance is invalid", "scheduled_acquisition_journal_corrupt");
  }
  if (!Array.isArray(run.unitOutcomes)
    || (run.state !== "completed" && (run.unitOutcomes.length !== 0 || run.outcomeProvenance !== null))
    || (run.state === "completed" && (run.unitOutcomes.length !== run.unitIds.length
      || run.outcomeProvenance === null))) {
    throw journalError("Missing or mismatched per-unit terminal evidence", "scheduled_acquisition_journal_corrupt");
  }
  if (run.state === "completed") {
    const ids = normalizeUnitIds(run.unitOutcomes.map((unit) => unit.unitId));
    if (canonicalJson(ids) !== canonicalJson(run.unitIds)) {
      throw journalError("Per-unit evidence does not match selected reservation", "scheduled_acquisition_journal_corrupt");
    }
    for (let i = 0; i < run.unitOutcomes.length; i++) {
      const unit = run.unitOutcomes[i];
      if (!isPlainObject(unit) || !hasExactKeys(unit, PER_UNIT_OUTCOME_KEYS)
        || unit.unitId !== run.unitIds[i]) {
        throw journalError("Per-unit terminal contract is invalid", "scheduled_acquisition_journal_corrupt");
      }
      if (!["selected_not_executed","blocked_pre_dispatch","failed","completed","uncertain"].includes(unit.disposition)
        || !["not_dispatched","dispatched","unknown"].includes(unit.dispatch)
        || !["zero_attested","attempted","unknown"].includes(unit.providerContact)
        || !["not_published_attested","verified_published","unknown"].includes(unit.publication)) {
        throw journalError("Per-unit dimensions are out of domain", "scheduled_acquisition_journal_corrupt");
      }
      if (unit.errorCode !== null && ![
        "transient_failure", "rate_limited", "authentication_required", "permission_denied",
        "malformed_result", "replay_integrity_failure", "recovery_required", "unknown",
        "prior_unit_failed", "blocked_dependency", "grant_expired", "grant_revoked",
        "grant_paused", "clock_uncertain", "provider_contact_uncertain", "publication_uncertain",
      ].includes(unit.errorCode)) throw journalError("Invalid closed error code", "scheduled_acquisition_journal_corrupt");
      if (unit.retryNotBeforeUnix !== null) requireUnix(unit.retryNotBeforeUnix, "retryNotBeforeUnix");
      for (const counter of [unit.httpAttempts, unit.oauthAttempts]) {
        if (counter !== null && (!Number.isSafeInteger(counter) || counter < 0 || counter > 1_000_000)) {
          throw journalError("Per-unit attempt count invalid", "scheduled_acquisition_journal_corrupt");
        }
      }
      normalizeStateBinding(unit.initialStateBinding);
      if (unit.finalStateBinding !== null) normalizeStateBinding(unit.finalStateBinding);
      normalizeArtifactRefs(unit.evidenceRefs);
      if (unit.providerContact === "zero_attested"
        && (unit.httpAttempts !== 0 || unit.oauthAttempts !== 0)) {
        throw journalError("Per-unit claimed zero lacks both counters", "scheduled_acquisition_journal_corrupt");
      }
      if (unit.providerContact === "unknown"
        && ((unit.httpAttempts !== null && unit.httpAttempts > 0)
          || (unit.oauthAttempts !== null && unit.oauthAttempts > 0))) {
        throw journalError("Unknown contact contradicts positive count", "scheduled_acquisition_journal_corrupt");
      }
      if (unit.dispatch === "not_dispatched" && (unit.providerContact === "attempted"
        || unit.httpAttempts > 0 || unit.oauthAttempts > 0)) {
        throw journalError("Never-dispatched unit claims an attempted call", "scheduled_acquisition_journal_corrupt");
      }
      if (unit.disposition === "selected_not_executed" && (
        unit.dispatch !== "not_dispatched" || unit.errorCode !== null
        || unit.retryNotBeforeUnix !== null || unit.finalStateBinding !== null)) {
        throw journalError("Selected-but-unattempted record is invalid", "scheduled_acquisition_journal_corrupt");
      }
      if (unit.disposition === "completed" && (
        unit.dispatch !== "dispatched" || unit.providerContact !== "attempted"
        || unit.publication !== "verified_published" || unit.finalStateBinding === null
        || unit.errorCode !== null || unit.retryNotBeforeUnix !== null
        || unit.evidenceRefs.length === 0
        || canonicalJson(unit.initialStateBinding) === canonicalJson(unit.finalStateBinding)
      )) throw journalError("Published unit claim is inconsistent", "scheduled_acquisition_journal_corrupt");
      if (unit.disposition === "failed" && (
        unit.dispatch !== "dispatched" || unit.providerContact === "unknown"
        || unit.publication !== "not_published_attested" || unit.errorCode === null
        || CLAIM_RECOVERY_ERRORS.has(unit.errorCode) || unit.finalStateBinding !== null
      )) throw journalError("Failed unit claim lacks safe classification", "scheduled_acquisition_journal_corrupt");
      if (unit.disposition === "uncertain" && (
        unit.errorCode === null || unit.retryNotBeforeUnix !== null
        || unit.publication === "verified_published" || unit.finalStateBinding !== null
      )) throw journalError("Uncertain unit claims a safe result", "scheduled_acquisition_journal_corrupt");
      if (unit.disposition === "blocked_pre_dispatch" && (
        unit.dispatch !== "not_dispatched" || unit.providerContact === "attempted"
        || unit.errorCode === null || unit.finalStateBinding !== null
      )) throw journalError("Blocked pre-dispatch unit is inconsistent", "scheduled_acquisition_journal_corrupt");
      if (unit.publication === "verified_published" && unit.disposition !== "completed") {
        throw journalError("Untrusted publication claimed by wrong disposition", "scheduled_acquisition_journal_corrupt");
      }
      if (unit.providerContact === "attempted" && unit.httpAttempts === 0 && unit.oauthAttempts === 0) {
        throw journalError("Attempted contact has two exact zero counters", "scheduled_acquisition_journal_corrupt");
      }
      if (unit.dispatch !== "not_dispatched" && (unit.providerContact === "unknown"
        || unit.publication === "unknown") && unit.disposition !== "uncertain") {
        throw journalError("Unknown dispatched contact/publication cannot be safely stopped", "scheduled_acquisition_journal_corrupt");
      }
      if (run.outcomeProvenance === "synthetic_offline" && (
        unit.disposition === "completed" || unit.disposition === "failed"
        || unit.providerContact !== "unknown" || unit.publication !== "unknown"
        || unit.httpAttempts !== null || unit.oauthAttempts !== null)) {
        throw journalError("Synthetic unit fabricates provider authority", "scheduled_acquisition_journal_corrupt");
      }
    }
    if (run.outcomeProvenance === "trusted_moodle_verified") {
      const unit = run.unitOutcomes[0];
      if (run.uncertain !== false || run.outcomeCategory !== "completed" ||
        run.startedAtUnix === null || run.completedAtUnix === null ||
        run.completedAtUnix < run.startedAtUnix ||
        run.unitIds.length !== 1 || run.unitIds[0] !== "moodle:capabilities" ||
        run.unitOutcomes.length !== 1 || !unit || unit.disposition !== "completed" ||
        unit.httpAttempts !== 1 || unit.oauthAttempts !== 0 ||
        unit.dispatch !== "dispatched" || unit.providerContact !== "attempted" ||
        unit.publication !== "verified_published" ||
        run.reservedBudget.httpAttempts !== 1 || run.reservedBudget.oauthAttempts !== 0 ||
        run.reservedBudget.unitAttempts["moodle:capabilities"] !== 1 ||
        run.finalStateBinding === null ||
        canonicalJson(unit.finalStateBinding) !== canonicalJson(run.finalStateBinding) ||
        canonicalJson(unit.initialStateBinding) !== canonicalJson(run.initialStateBinding) ||
        run.artifactRefs.length !== 1 || unit.evidenceRefs.length !== 1 ||
        run.artifactRefs[0] !== unit.evidenceRefs[0]) {
        throw journalError("Trusted Moodle terminal invariants invalid", "scheduled_acquisition_journal_corrupt");
      }
    } else if (run.outcomeProvenance !== "synthetic_offline" && run.uncertain !== true) {
      throw journalError("Untrusted producer cannot clear recovery state", "scheduled_acquisition_journal_corrupt");
    }
  }
}

function validateReservedBudget(value) {
  if (!isPlainObject(value) || !hasExactKeys(value, RESERVED_BUDGET_KEYS)) throw journalError("Reserved scheduler budget is corrupt", "scheduled_acquisition_journal_corrupt");
  for (const key of ["attempts", "httpAttempts", "oauthAttempts", "runtimeMs"]) requireNonNegative(value[key], key);
  if (!isPlainObject(value.unitAttempts) || !hasExactKeys(value.unitAttempts, SCHEDULED_ACQUISITION_UNIT_ORDER)) throw journalError("Reserved unit budget is corrupt", "scheduled_acquisition_journal_corrupt");
  for (const count of Object.values(value.unitAttempts)) requireNonNegative(count, "unitAttempts");
}

function validateReceipt(value) {
  if (!isPlainObject(value) || !hasExactKeys(value, RECEIPT_KEYS)) throw journalError("Scheduler receipt is corrupt", "scheduled_acquisition_journal_corrupt");
  requireIdentifier(value.runId, "runId");
  if (value.kind !== "reconciliation" || value.status !== "no_op") throw journalError("Scheduler receipt kind/status is corrupt", "scheduled_acquisition_journal_corrupt");
  requireUnix(value.recordedAtUnix, "recordedAtUnix");
  requireIdentifier(value.reason, "reason");
  requireDigest(value.candidatePlanDigest, "candidatePlanDigest");
  requireDigest(value.effectivePlanDigest, "effectivePlanDigest");
  if (value.nextEligibleAtUnix !== null) requireUnix(value.nextEligibleAtUnix, "nextEligibleAtUnix");
}

function assertJournalIdentity(journal, binding) {
  const grantRef = binding.grantRef;
  const expectedAccountingRef = binding.unitBudgets
    ? scheduledAcquisitionGrantAccountingRef(binding)
    : (binding.grantAccountingRef ?? binding.grantRef);
  const legacyExact = journal.grantAccountingRef === journal.grantRef && journal.grantRef === grantRef;
  if (journal.installationId !== binding.installationId
    || journal.databaseIdentity !== binding.databaseIdentity
    || journal.policyIdentity !== binding.policyIdentity
    || journal.grantRef !== grantRef
    || (journal.grantAccountingRef !== expectedAccountingRef && !legacyExact)) {
    throw journalError("Scheduler journal identity does not match recurring authority", "scheduled_acquisition_journal_identity_mismatch");
  }
}

function assertWallClockMonotonic(journal, nowUnix) {
  if (nowUnix < journal.lastWallUnix) {
    throw journalError("Backward wall-clock movement makes persisted scheduler authority uncertain", "scheduler_clock_uncertain");
  }
}

function emptyUnitState() {
  return {
    failureStreak: 0,
    nextAttemptNotBeforeUnix: null,
    rateLimitNotBeforeUnix: null,
    authenticationRequired: false,
    authorizationBlocked: false,
    recoveryRequired: false,
    lastOutcome: null,
    lastCompletedAtUnix: null,
    lastRecoveryRef: null,
  };
}

function normalizeStateBinding(value) {
  if (!isPlainObject(value) || !hasExactKeys(value, STATE_BINDING_KEYS)) throw journalError("World State binding is invalid");
  requireDigest(value.replayDigest, "replayDigest");
  requireDigest(value.durableFingerprint, "durableFingerprint");
  return deepFreeze({ replayDigest: value.replayDigest, durableFingerprint: value.durableFingerprint });
}

function normalizeArtifactRefs(value) {
  if (!Array.isArray(value) || value.length > 16) throw journalError("Scheduler artifact references are invalid");
  const seen = new Set();
  const result = [];
  for (const ref of value) {
    if (typeof ref !== "string" || !ARTIFACT_REF.test(ref) || seen.has(ref)) throw journalError("Scheduler artifact reference is invalid");
    seen.add(ref);
    result.push(ref);
  }
  return result;
}

function normalizeUnitIds(value) {
  if (!Array.isArray(value)) throw journalError("Scheduler acquisition unit list is invalid");
  const seen = new Set();
  for (const unitId of value) {
    requireUnit(unitId);
    if (seen.has(unitId)) throw journalError("Scheduler acquisition unit list contains duplicates");
    seen.add(unitId);
  }
  return SCHEDULED_ACQUISITION_UNIT_ORDER.filter((unitId) => seen.has(unitId));
}

function normalizeRunIds(value) {
  if (!Array.isArray(value) || value.length > 128) throw journalError("Scheduler recovery run list is invalid", "scheduled_acquisition_recovery_invalid");
  const seen = new Set();
  const result = [];
  for (const runId of value) {
    requireIdentifier(runId, "runId");
    if (seen.has(runId)) throw journalError("Scheduler recovery run list contains duplicates", "scheduled_acquisition_recovery_invalid");
    seen.add(runId);
    result.push(runId);
  }
  return sortIdentifiers(result);
}

function sortIdentifiers(value) {
  return [...value].sort(binaryCompare);
}

function normalizePriorLiveness(value, existing, identityKey) {
  if (value === null || value === undefined) return Object.freeze({ state: "ambiguous" });
  if (!isPlainObject(value) || !hasExactKeys(value, ["state", identityKey]) || !["active", "recovered", "ambiguous"].includes(value.state)) {
    throw journalError("Prior scheduler liveness evidence is invalid", "scheduler_liveness_invalid");
  }
  if (value[identityKey] !== existing[identityKey]) return Object.freeze({ state: "ambiguous" });
  return Object.freeze({ state: value.state });
}

function readSchedulerLock(lockPath, journalPath) {
  let value;
  try {
    const stat = fs.statSync(lockPath);
    if (!stat.isFile() || stat.size > 4_096) throw new Error("invalid lock");
    value = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch (cause) {
    throw new ScheduledAcquisitionJournalError("Scheduler single-flight state is corrupt", "scheduler_liveness_ambiguous", cause);
  }
  if (!isPlainObject(value) || !hasExactKeys(value, SCHEDULER_LOCK_KEYS)
    || value.version !== "scheduled-acquisition-single-flight-v1"
    || value.journalPathHash !== sha256(journalPath)) {
    throw journalError("Scheduler single-flight state is corrupt", "scheduler_liveness_ambiguous");
  }
  requireIdentifier(value.runId, "runId");
  requireIdentifier(value.runtimeEpoch, "runtimeEpoch");
  requireUnix(value.acquiredAtUnix, "acquiredAtUnix");
  return Object.freeze(value);
}

function readMutationLock(lockPath, journalPath) {
  let value;
  try {
    const stat = fs.statSync(lockPath);
    if (!stat.isFile() || stat.size > 4_096) throw new Error("invalid lock");
    value = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch (cause) {
    throw new ScheduledAcquisitionJournalError("Scheduler journal mutation lock is corrupt", "scheduled_acquisition_journal_mutation_liveness_ambiguous", cause);
  }
  if (!isPlainObject(value) || !hasExactKeys(value, MUTATION_LOCK_KEYS)
    || value.version !== SCHEDULED_ACQUISITION_MUTATION_LOCK_VERSION
    || value.journalPathHash !== sha256(journalPath)) {
    throw journalError("Scheduler journal mutation lock is corrupt", "scheduled_acquisition_journal_mutation_liveness_ambiguous");
  }
  requireIdentifier(value.mutationId, "mutationId");
  return Object.freeze(value);
}

function removeExactSchedulerLock(lockPath, expected) {
  const current = readSchedulerLock(lockPath, path.resolve(lockPath.slice(0, -".scheduler-lock".length)));
  if (canonicalJson(current) !== canonicalJson(expected)) throw journalError("Scheduler single-flight state changed", "scheduler_liveness_ambiguous");
  try {
    fs.unlinkSync(lockPath);
  } catch (cause) {
    throw new ScheduledAcquisitionJournalError("Scheduler single-flight lock cannot be removed", "scheduler_single_flight_unavailable", cause);
  }
}

function removeExactMutationLock(lockPath, journalPath, expected) {
  const current = readMutationLock(lockPath, journalPath);
  if (canonicalJson(current) !== canonicalJson(expected)) {
    throw journalError("Scheduler journal mutation lock changed", "scheduled_acquisition_journal_mutation_liveness_ambiguous");
  }
  try {
    fs.unlinkSync(lockPath);
  } catch (cause) {
    throw new ScheduledAcquisitionJournalError("Scheduler journal mutation lock cannot be removed", "scheduled_acquisition_journal_mutation_liveness_ambiguous", cause);
  }
}

function schedulerLockPath(journalPath) {
  return `${journalPath}.scheduler-lock`;
}

function mutationLockPath(journalPath) {
  return `${journalPath}.write-lock`;
}

function writeExclusiveJournal(target, value, maxBytes) {
  const text = JSON.stringify(value, null, 2) + "\n";
  if (Buffer.byteLength(text, "utf8") > maxBytes) throw journalError("Scheduler journal exceeds storage budget", "scheduled_acquisition_journal_budget_exceeded");
  try {
    fs.writeFileSync(target, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (cause) {
    throw new ScheduledAcquisitionJournalError("Scheduler journal cannot be initialized", "scheduled_acquisition_journal_write_failed", cause);
  }
}

function writeJournalAtomic(target, value, maxBytes) {
  const text = JSON.stringify(value, null, 2) + "\n";
  if (Buffer.byteLength(text, "utf8") > maxBytes) throw journalError("Scheduler journal exceeds storage budget", "scheduled_acquisition_journal_budget_exceeded");
  const temp = `${target}.tmp.${process.pid}.${randomUUID()}`;
  try {
    fs.writeFileSync(temp, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
    fs.renameSync(temp, target);
  } catch (cause) {
    try { fs.unlinkSync(temp); } catch {}
    throw new ScheduledAcquisitionJournalError("Scheduler journal atomic write failed", "scheduled_acquisition_journal_write_failed", cause);
  }
}

function ensureParentDirectory(target) {
  const parent = path.dirname(target);
  let stat;
  try {
    stat = fs.statSync(parent);
  } catch (cause) {
    throw new ScheduledAcquisitionJournalError("Scheduler journal parent directory is unavailable", "scheduled_acquisition_journal_unavailable", cause);
  }
  if (!stat.isDirectory()) throw journalError("Scheduler journal parent is not a directory", "scheduled_acquisition_journal_unavailable");
}

function requireRun(journal, runId) {
  const matches = journal.runs.filter((run) => run.runId === runId);
  if (matches.length !== 1) throw journalError("Scheduler run record is missing or duplicated", "scheduler_run_state_invalid");
  return matches[0];
}

function requireUnit(unitId) {
  if (typeof unitId !== "string" || !unitSet.has(unitId)) throw journalError("Scheduler acquisition unit is outside the closed domain");
}

function requireIdentifier(value, name) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) throw journalError(`${name} is invalid`);
  return value;
}

function requireGrantRef(value) {
  if (typeof value !== "string" || !/^sgrant\.[a-f0-9]{32}$/.test(value)) throw journalError("grantRef is invalid");
}

function requireGrantAccountingRef(value, { allowLegacyGrantRef = false } = {}) {
  if (typeof value !== "string" || (!GRANT_ACCOUNTING_REF.test(value) && !(allowLegacyGrantRef && /^sgrant\.[a-f0-9]{32}$/.test(value)))) {
    throw journalError("grantAccountingRef is invalid");
  }
}

function requireDigest(value, name) {
  if (typeof value !== "string" || !DIGEST.test(value)) throw journalError(`${name} must be a sha256 digest`);
}

function requireUnix(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw journalError(`${name} must be a non-negative safe integer`);
}

function requireNonNegative(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw journalError(`${name} must be a non-negative safe integer`, "scheduled_acquisition_journal_corrupt");
}

function requireBoundedInteger(value, min, max, name) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw journalError(`${name} is out of bounds`);
}

function normalizeAbsolutePath(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 4_096 || !path.isAbsolute(value)) {
    throw journalError("Scheduler journal path must be a bounded absolute path");
  }
  return path.resolve(value);
}

function maxNullable(left, right) {
  if (left === null) return right;
  if (right === null) return left;
  return Math.max(left, right);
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

function clone(value) {
  return structuredClone(value);
}

function journalError(message, code = "scheduled_acquisition_journal_invalid") {
  return new ScheduledAcquisitionJournalError(message, code);
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}
