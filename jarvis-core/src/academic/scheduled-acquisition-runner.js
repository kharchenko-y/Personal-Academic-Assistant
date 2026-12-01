import { canonicalJson } from "../canonical.js";
import { performance } from "node:perf_hooks";
import {
  consumeScheduledAcquisitionInvocationCapability,
} from "./scheduled-acquisition-admission.js";
import {
  completeScheduledAcquisitionRun,
  markScheduledAcquisitionRunStarted,
  releaseScheduledAcquisitionSingleFlight,
  SCHEDULED_ACQUISITION_BACKOFF_POLICY_VERSION,
  SCHEDULED_ACQUISITION_OUTCOME_CATEGORIES,
} from "./scheduled-acquisition-journal.js";
import { SCHEDULED_ACQUISITION_POLICY_VERSION } from "./scheduled-acquisition-grant.js";

export const SCHEDULED_ACQUISITION_RUNNER_VERSION = "scheduled-acquisition-one-cycle-runner-v1";
export const SCHEDULED_ACQUISITION_SUCCESSOR_PROOF_VERSION = "scheduled-acquisition-successor-proof-v1";

const INPUT_KEYS = Object.freeze([
  "reconciliation",
  "grant",
  "journalPath",
  "runtimeIdentity",
  "installationId",
  "databaseIdentity",
  "accounts",
  "initialStateBinding",
  "policyIdentity",
  "wallNowUnix",
  "monotonicNowMs",
  "executeSyntheticCycle",
  "completionNowUnix",
  "completionMonotonicNowMs",
  "completionRuntimeEpoch",
]);
const OUTCOME_KEYS = Object.freeze([
  "status",
  "failureCategory",
  "finalStateBinding",
  "successorProof",
  "retryNotBeforeUnix",
  "artifactRefs",
  "providerCalls",
  "oauthCalls",
  "providerWriteAttempted",
  "externalWriteAttempted",
  "modelExecutionAttempted",
  "notificationAttempted",
  "semanticEmailAttempted",
]);
const OUTCOME_WITH_UNIT_KEYS = Object.freeze([...OUTCOME_KEYS, "unitOutcomes", "cycleStatus"]);
const SUCCESSOR_PROOF_KEYS = Object.freeze([
  "version",
  "schedulerRunId",
  "candidatePlanDigest",
  "effectivePlanDigest",
  "initialStateBinding",
  "finalStateBinding",
]);
const STATE_BINDING_KEYS = Object.freeze(["replayDigest", "durableFingerprint"]);
const DIGEST = /^[a-f0-9]{64}$/;
const outcomeCategorySet = new Set(SCHEDULED_ACQUISITION_OUTCOME_CATEGORIES);
const activeExecutionContexts = new WeakMap();
const verifiedSuccessorProofs = new WeakSet();

export class ScheduledAcquisitionRunnerError extends Error {
  constructor(message, code = "scheduled_acquisition_runner_invalid", cause = undefined) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ScheduledAcquisitionRunnerError";
    this.code = code;
  }
}

export function verifyScheduledAcquisitionSyntheticSuccessor({
  executionContract,
  suppliedFinalStateBinding,
  observedFinalStateBinding,
} = {}) {
  const context = executionContract && typeof executionContract === "object"
    ? activeExecutionContexts.get(executionContract)
    : null;
  if (!context) {
    throw runnerError("Successor verification requires the active locally-admitted execution contract", "scheduler_successor_verification_invalid");
  }
  const supplied = normalizeStateBinding(suppliedFinalStateBinding);
  const observed = normalizeStateBinding(observedFinalStateBinding);
  if (canonicalJson(supplied) !== canonicalJson(observed)) {
    throw runnerError("Supplied successor does not match independently observed successor", "scheduler_successor_verification_mismatch");
  }
  if (canonicalJson(observed) === canonicalJson(context.initialStateBinding)) {
    throw runnerError("Completed acquisition cannot claim an unchanged successor", "scheduler_successor_unchanged");
  }
  const proof = Object.freeze({
    version: SCHEDULED_ACQUISITION_SUCCESSOR_PROOF_VERSION,
    schedulerRunId: context.schedulerRunId,
    candidatePlanDigest: context.candidatePlanDigest,
    effectivePlanDigest: context.effectivePlanDigest,
    initialStateBinding: context.initialStateBinding,
    finalStateBinding: observed,
  });
  verifiedSuccessorProofs.add(proof);
  return proof;
}

export async function runScheduledAcquisitionOneCycle(input = {}) {
  if (!isPlainObject(input) || Object.keys(input).some((key) => !INPUT_KEYS.includes(key))) {
    throw runnerError("One-cycle runner input contains a forbidden or unknown capability", "scheduler_runner_input_invalid");
  }
  const {
    reconciliation,
    grant,
    journalPath,
    runtimeIdentity,
    installationId,
    databaseIdentity,
    accounts,
    initialStateBinding,
    policyIdentity = SCHEDULED_ACQUISITION_POLICY_VERSION,
    wallNowUnix,
    monotonicNowMs,
    executeSyntheticCycle,
    // Independently sampled only AFTER executeSyntheticCycle resolves.
    completionNowUnix = () => Math.floor(Date.now() / 1_000),
    completionMonotonicNowMs = () => performance.now(),
    completionRuntimeEpoch = () => reconciliation.invocationCapability.runtimeEpoch,
  } = input;

  if (!reconciliation || reconciliation.status !== "admitted"
    || !reconciliation.invocationCapability || !reconciliation.singleFlightLease) {
    throw runnerError("One-cycle runner requires an admitted reconciliation", "scheduler_runner_not_admitted");
  }
  if (typeof completionNowUnix !== "function"
    || typeof completionMonotonicNowMs !== "function"
    || typeof completionRuntimeEpoch !== "function") {
    throw runnerError("Fresh completion clock injectors are invalid", "scheduler_clock_uncertain");
  }
  if (typeof executeSyntheticCycle !== "function") {
    throw runnerError("ACQ-2A requires an injected provider-free synthetic executor", "scheduler_runner_executor_invalid");
  }
  requireUnix(wallNowUnix, "wallNowUnix");
  requireMonotonic(monotonicNowMs, "monotonicNowMs");
  const initialBinding = normalizeStateBinding(initialStateBinding);

  const runId = reconciliation.schedulerRunId;
  const lease = reconciliation.singleFlightLease;
  try {
    markScheduledAcquisitionRunStarted({
      journalPath,
      grant,
      runId,
      runtimeEpoch: reconciliation.invocationCapability.runtimeEpoch,
      nowUnix: wallNowUnix,
    });
  } catch (cause) {
    return recoveryEnvelope({ runId, reason: safeReason(cause?.code, "scheduler_journal_start_failed"), executorCalls: 0, leaseReleased: false });
  }

  let executionContract;
  try {
    executionContract = consumeScheduledAcquisitionInvocationCapability({
      capability: reconciliation.invocationCapability,
      grant,
      runtimeIdentity,
      installationId,
      databaseIdentity,
      accounts,
      candidatePlanDigest: reconciliation.candidatePlanDigest,
      effectivePlanDigest: reconciliation.effectivePlanDigest,
      initialStateBinding: initialBinding,
      policyIdentity,
      backoffPolicyVersion: SCHEDULED_ACQUISITION_BACKOFF_POLICY_VERSION,
      wallNowUnix,
      monotonicNowMs,
    });
  } catch (cause) {
    return recoveryEnvelope({ runId, reason: safeReason(cause?.code, "invocation_capability_invalid"), executorCalls: 0, leaseReleased: false });
  }

  activeExecutionContexts.set(executionContract, Object.freeze({
    schedulerRunId: runId,
    candidatePlanDigest: reconciliation.candidatePlanDigest,
    effectivePlanDigest: reconciliation.effectivePlanDigest,
    initialStateBinding: initialBinding,
  }));

  let rawOutcome;
  let executorCalls = 0;
  try {
    executorCalls += 1;
    rawOutcome = await executeSyntheticCycle(executionContract);
  } catch {
    rawOutcome = syntheticFailure("unknown", initialBinding);
  } finally {
    activeExecutionContexts.delete(executionContract);
  }

  let outcome;
  try {
    outcome = normalizeSyntheticOutcome(rawOutcome, {
      initialStateBinding: initialBinding,
      schedulerRunId: runId,
      candidatePlanDigest: reconciliation.candidatePlanDigest,
      effectivePlanDigest: reconciliation.effectivePlanDigest,
    });
  } catch {
    outcome = syntheticFailure("malformed_result", initialBinding);
  }

  // Unlike the admission timestamp, completion is observed after awaited
  // execution. Clock reversal, epoch disagreement or grant expiry leave a
  // STARTED, conservatively charged run as recovery evidence, not success.
  let observedCompletionUnix;
  try {
    observedCompletionUnix = completionNowUnix();
    requireUnix(observedCompletionUnix, "completionNowUnix");
    const endMono = completionMonotonicNowMs();
    requireMonotonic(endMono, "completionMonotonicNowMs");
    const monoElapsed = endMono - monotonicNowMs;
    const wallElapsed = (observedCompletionUnix - wallNowUnix) * 1_000;
    if (!Number.isFinite(monoElapsed) || monoElapsed < 0
      || !Number.isSafeInteger(Math.trunc(monoElapsed))
      || !Number.isSafeInteger(wallElapsed)
      // Unix is sampled in whole seconds, allowing a bounded 2s
      // quantization budget; an actual +/- one-hour wall jump fails.
      || Math.abs(wallElapsed - monoElapsed) > 2_000
      || monoElapsed > Math.min(86_400_000, grant.rollingBudget.runtimeMsLimit)
      || completionRuntimeEpoch() !== reconciliation.invocationCapability.runtimeEpoch
      || observedCompletionUnix < wallNowUnix
      || observedCompletionUnix >= grant.expiresAtUnix) {
      throw runnerError("Completion clock/epoch/expiry is uncertain", "scheduler_clock_uncertain");
    }
    if (outcome.retryNotBeforeUnix !== null && outcome.retryNotBeforeUnix < observedCompletionUnix) {
      throw runnerError("Retry-after cannot precede freshly observed completion", "scheduler_clock_uncertain");
    }
  } catch {
    return recoveryEnvelope({
      runId, reason: "scheduler_clock_uncertain", executorCalls, leaseReleased: false,
    });
  }

  const outcomeCategory = outcome.status === "completed" ? "completed"
    : outcome.status === "recovery_required" ? "recovery_required"
      : outcome.failureCategory;

  let terminal;
  try {
    terminal = completeScheduledAcquisitionRun({
      journalPath,
      grant,
      runId,
      outcomeCategory,
      finalStateBinding: outcome.finalStateBinding,
      nowUnix: observedCompletionUnix,
      retryNotBeforeUnix: outcome.retryNotBeforeUnix,
      unitOutcomes: outcome.unitOutcomes,
      cycleStatus: outcome.cycleStatus,
      artifactRefs: outcome.artifactRefs,
    });
  } catch (cause) {
    return recoveryEnvelope({ runId, reason: safeReason(cause?.code, "scheduler_journal_completion_failed"), executorCalls, leaseReleased: false });
  }

  let leaseReleased = false;
  try {
    releaseScheduledAcquisitionSingleFlight(lease);
    leaseReleased = true;
  } catch (cause) {
    return recoveryEnvelope({ runId, reason: safeReason(cause?.code, "scheduler_single_flight_release_failed"), executorCalls, leaseReleased: false });
  }

  return Object.freeze({
    version: SCHEDULED_ACQUISITION_RUNNER_VERSION,
    schedulerRunId: runId,
    status: terminal.recoveryRequired ? "recovery_required"
      : outcome.status === "completed" ? "completed"
        : outcome.status === "recovery_required" ? "recovery_required" : "stopped",
    reason: terminal.recoveryRequired ? "recovery_required"
      : outcome.status === "completed" ? null : outcomeCategory,
    outcomeCategory,
    outcomeProvenance: terminal.outcomeProvenance,
    completionNowUnix: observedCompletionUnix,
    finalStateBinding: outcome.finalStateBinding,
    executorCalls,
    coordinatorRetries: 0,
    leaseReleased,
    providerCalls: 0,
    oauthCalls: 0,
    providerWriteAuthorized: false,
    externalWriteAuthorized: false,
    modelExecutionAuthorized: false,
    notificationAuthorized: false,
    semanticEmailAuthorized: false,
  });
}

function normalizeSyntheticOutcome(value, context) {
  if (!isPlainObject(value) || !(hasExactKeys(value, OUTCOME_KEYS)
    || hasExactKeys(value, OUTCOME_WITH_UNIT_KEYS))) {
    throw runnerError("Synthetic one-cycle result has an invalid closed shape");
  }
  if (!["completed", "failed", "recovery_required"].includes(value.status)) throw runnerError("Synthetic one-cycle status is invalid");
  if (value.status === "completed" && value.failureCategory !== null) throw runnerError("Completed synthetic result cannot carry a failure category");
  if (value.status === "failed" && !outcomeCategorySet.has(value.failureCategory)) throw runnerError("Synthetic failure category is outside the closed domain");
  if (value.status === "recovery_required" && value.failureCategory !== "recovery_required") throw runnerError("Recovery-required synthetic result is malformed");
  if (value.failureCategory === "completed") throw runnerError("Failure category cannot be completed");
  const finalStateBinding = value.finalStateBinding === null ? null : normalizeStateBinding(value.finalStateBinding);
  if (value.status === "completed") {
    if (finalStateBinding === null) throw runnerError("Completed synthetic result must bind final World State");
    verifySuccessorProof(value.successorProof, { ...context, finalStateBinding });
  } else if (value.successorProof !== null) {
    throw runnerError("Non-completed synthetic result cannot carry successor authority");
  }
  if (value.retryNotBeforeUnix !== null) requireUnix(value.retryNotBeforeUnix, "retryNotBeforeUnix");
  if (!Array.isArray(value.artifactRefs) || value.artifactRefs.length > 16
    || value.artifactRefs.some((ref) => typeof ref !== "string" || !/^sha256:[a-f0-9]{64}$/.test(ref))) {
    throw runnerError("Synthetic artifact references are invalid");
  }
  if (value.providerCalls !== 0 || value.oauthCalls !== 0
    || value.providerWriteAttempted !== false
    || value.externalWriteAttempted !== false
    || value.modelExecutionAttempted !== false
    || value.notificationAttempted !== false
    || value.semanticEmailAttempted !== false) {
    throw runnerError("ACQ-2A synthetic executor attempted a forbidden effect", "scheduler_forbidden_effect");
  }
  return Object.freeze({
    status: value.status,
    failureCategory: value.failureCategory,
    finalStateBinding: finalStateBinding ?? context.initialStateBinding,
    retryNotBeforeUnix: value.retryNotBeforeUnix,
    artifactRefs: Object.freeze([...value.artifactRefs]),
    // This remains UNTRUSTED caller data; the journal is responsible for
    // closed validation, conservative charging, and recovery-only semantics.
    unitOutcomes: Object.hasOwn(value, "unitOutcomes") ? value.unitOutcomes : null,
    cycleStatus: Object.hasOwn(value, "cycleStatus") ? value.cycleStatus : null,
  });
}

function verifySuccessorProof(proof, context) {
  if (!isPlainObject(proof) || !hasExactKeys(proof, SUCCESSOR_PROOF_KEYS)
    || !verifiedSuccessorProofs.has(proof)
    || proof.version !== SCHEDULED_ACQUISITION_SUCCESSOR_PROOF_VERSION
    || proof.schedulerRunId !== context.schedulerRunId
    || proof.candidatePlanDigest !== context.candidatePlanDigest
    || proof.effectivePlanDigest !== context.effectivePlanDigest
    || canonicalJson(proof.initialStateBinding) !== canonicalJson(context.initialStateBinding)
    || canonicalJson(proof.finalStateBinding) !== canonicalJson(context.finalStateBinding)
    || canonicalJson(context.finalStateBinding) === canonicalJson(context.initialStateBinding)) {
    throw runnerError("Completed synthetic successor is not independently verified", "scheduler_successor_verification_invalid");
  }
}

function syntheticFailure(failureCategory, initialStateBinding) {
  return Object.freeze({
    status: failureCategory === "recovery_required" ? "recovery_required" : "failed",
    failureCategory,
    finalStateBinding: normalizeStateBinding(initialStateBinding),
    successorProof: null,
    retryNotBeforeUnix: null,
    artifactRefs: Object.freeze([]),
  });
}

function normalizeStateBinding(value) {
  if (!isPlainObject(value) || !hasExactKeys(value, STATE_BINDING_KEYS)) throw runnerError("Runner World State binding is invalid");
  if (!DIGEST.test(value.replayDigest || "") || !DIGEST.test(value.durableFingerprint || "")) throw runnerError("Runner World State binding digest is invalid");
  return Object.freeze({ replayDigest: value.replayDigest, durableFingerprint: value.durableFingerprint });
}

function recoveryEnvelope({ runId, reason, executorCalls, leaseReleased }) {
  return Object.freeze({
    version: SCHEDULED_ACQUISITION_RUNNER_VERSION,
    schedulerRunId: runId,
    status: "recovery_required",
    reason,
    outcomeCategory: "recovery_required",
    finalStateBinding: null,
    executorCalls,
    coordinatorRetries: 0,
    leaseReleased,
    providerCalls: 0,
    oauthCalls: 0,
    providerWriteAuthorized: false,
    externalWriteAuthorized: false,
    modelExecutionAuthorized: false,
    notificationAuthorized: false,
    semanticEmailAuthorized: false,
  });
}

function requireUnix(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw runnerError(`${name} must be a non-negative safe integer`);
}

function requireMonotonic(value, name) {
  if (!Number.isFinite(value) || value < 0) throw runnerError(`${name} must be a non-negative finite monotonic value`);
}

function safeReason(value, fallback) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,79}$/.test(value) ? value : fallback;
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

function runnerError(message, code = "scheduled_acquisition_runner_invalid") {
  return new ScheduledAcquisitionRunnerError(message, code);
}
