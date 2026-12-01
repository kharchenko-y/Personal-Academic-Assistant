import { canonicalJson, sha256 } from "../canonical.js";
import { ACADEMIC_FRESHNESS_POLICY } from "../freshness.js";
import {
  SCHEDULED_ACQUISITION_POLICY_VERSION,
  SCHEDULED_ACQUISITION_REFRESH_MODE,
  SCHEDULED_ACQUISITION_UNIT_ORDER,
  scheduledAcquisitionUnitDescriptor,
} from "./scheduled-acquisition-grant.js";
import {
  SCHEDULED_ACQUISITION_EFFECTIVE_PLAN_VERSION,
  SCHEDULED_ACQUISITION_RECONCILIATION_VERSION,
} from "./scheduled-acquisition-reconciliation.js";
import { SCHEDULED_ACQUISITION_BACKOFF_POLICY_VERSION } from "./scheduled-acquisition-journal.js";
import { isScheduledAcquisitionInvocationCapability } from "./scheduled-acquisition-admission.js";
import { SUPERVISED_ACQUISITION_PLAN_VERSION } from "./supervised-acquisition-cycle.js";

// This is a non-authoritative compatibility binding, never a dispatch capability.
// In particular, the three digests belong to THREE DISTINCT preimage domains.
export const SCHEDULED_ACQUISITION_MOODLE_PLAN_BINDING_VERSION =
  "scheduled-acquisition-moodle-plan-binding-v1";

const CURRENT_PLAN_VERSION = "current-academic-acquisition-plan-v1";
const SOURCE_ORDER = Object.freeze(["moodle", "calendar", "gmail"]);
const POLICY_KEYS = Object.freeze(Object.keys(ACADEMIC_FRESHNESS_POLICY.sources));
const POLICY_SCOPES = Object.freeze(Object.fromEntries(
  POLICY_KEYS.map((key) => [key, ACADEMIC_FRESHNESS_POLICY.sources[key].scope]),
));
const MOODLE_UNIT_IDS = Object.freeze(SCHEDULED_ACQUISITION_UNIT_ORDER.filter((id) => id.startsWith("moodle:")));
const UNIT_TO_KEY = Object.freeze(Object.fromEntries(MOODLE_UNIT_IDS.map((id) => [id, id.slice(7)])));
const INPUT_KEYS = ["candidatePlan", "reconciliation", "expectedRunId", "sourceAccount", "initialStateBinding"];
const CANDIDATE_KEYS = ["version", "plan", "initialReplayDigest", "initialDurableFingerprint", "evidence"];
const PLAN_KEYS = ["version", "sourceOrder", "sources"];
const SOURCE_KEYS = ["source", "decision", "sourceKeys", "scopes"];
const EFFECTIVE_KEYS = [
  "version", "policyIdentity", "backoffPolicyVersion", "refreshMode",
  "evaluatedAtUnix", "candidatePlanDigest", "initialReplayDigest",
  "initialDurableFingerprint", "units",
];
const UNIT_KEYS = [
  "unitId", "candidate", "disposition", "reason", "nextEligibleAtUnix",
  "operationId", "queryId", "dependencies",
];
const RECONCILIATION_KEYS = [
  "version", "schedulerRunId", "status", "reason", "candidatePlanDigest",
  "effectivePlan", "effectivePlanDigest", "invocationCapability",
  "singleFlightLease", "wake", "nextEligibleAtUnix", "providerCalls",
  "oauthCalls", "providerWriteAuthorized", "externalWriteAuthorized",
  "modelExecutionAuthorized", "notificationAuthorized",
  "semanticEmailAuthorized", "missedRunsReplayed",
];
const BLOCKED = new Set([
  "deferred", "authorization_blocked", "budget_blocked",
  "dependency_blocked", "authentication_required",
]);
const DIGEST = /^[a-f0-9]{64}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const MAX_INPUT_BYTES = 128 * 1024;

export class ScheduledAcquisitionMoodlePlanBindingError extends Error {
  constructor(message) {
    super(message);
    this.name = "ScheduledAcquisitionMoodlePlanBindingError";
    this.code = "scheduled_acquisition_moodle_plan_binding_invalid";
  }
}

function invalid(message) {
  throw new ScheduledAcquisitionMoodlePlanBindingError(message);
}

function plain(value) {
  return value !== null && typeof value === "object"
    && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function exact(value, keys) {
  if (!plain(value)) invalid("Expected a closed plain object");
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== keys.length || !keys.every((key) =>
    Object.hasOwn(value, key) && Object.getOwnPropertyDescriptor(value, key)?.get === undefined
    && Object.getOwnPropertyDescriptor(value, key)?.set === undefined)) {
    invalid("Unexpected, missing, or executable fields");
  }
}

function equal(left, right) {
  return canonicalJson(left) === canonicalJson(right);
}

function digest(value) {
  if (typeof value !== "string" || !DIGEST.test(value)) invalid("Invalid SHA-256 digest");
}

function identifier(value) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) invalid("Invalid identity");
}

function dataOnly(value) {
  const seen = new WeakSet();
  let nodes = 0;
  let bytes = 0;
  function visit(current, depth) {
    if (++nodes > 2048 || depth > 32) invalid("Input exceeds structural bounds");
    if (current === null || typeof current === "boolean") return;
    if (typeof current === "number") {
      if (!Number.isFinite(current)) invalid("Non-finite input number");
      bytes += 16;
    } else if (typeof current === "string") {
      const length = Buffer.byteLength(current);
      if (length > 4096) invalid("Oversized input string");
      bytes += length;
    } else if (Array.isArray(current) || plain(current)) {
      if (seen.has(current)) invalid("Cyclic or shared data structure");
      seen.add(current);
      if (Array.isArray(current)) {
        // Inspect descriptors only: neither array iteration nor indexed reads are
        // safe until every own index has been proven to be a data property.
        const keys = Reflect.ownKeys(current);
        const lengthDescriptor = Object.getOwnPropertyDescriptor(current, "length");
        const length = lengthDescriptor?.value;
        if (!lengthDescriptor || !Object.hasOwn(lengthDescriptor, "value")
          || !Number.isSafeInteger(length) || length < 0 || length > 512
          || keys.length !== length + 1 || keys[length] !== "length") {
          invalid("Invalid input array");
        }
        const values = new Array(length);
        for (let index = 0; index < length; index += 1) {
          const key = String(index);
          if (keys[index] !== key) invalid("Invalid input array");
          const descriptor = Object.getOwnPropertyDescriptor(current, key);
          if (!descriptor || !Object.hasOwn(descriptor, "value") || descriptor.enumerable !== true) {
            invalid("Executable or non-data array index");
          }
          values[index] = descriptor.value;
        }
        for (let index = 0; index < length; index += 1) {
          visit(values[index], depth + 1);
        }
      } else {
        if (Reflect.ownKeys(current).length > 256) invalid("Oversized input object");
        for (const key of Reflect.ownKeys(current)) {
          if (typeof key !== "string") invalid("Symbol key forbidden");
          const descriptor = Object.getOwnPropertyDescriptor(current, key);
          if (!Object.hasOwn(descriptor, "value") || Buffer.byteLength(key) > 256) invalid("Executable or oversized field");
          bytes += Buffer.byteLength(key);
          visit(descriptor.value, depth + 1);
        }
      }
    } else {
      invalid("Executable or non-data input");
    }
    if (bytes > MAX_INPUT_BYTES) invalid("Input exceeds byte budget");
  }
  visit(value, 0);
  if (Buffer.byteLength(canonicalJson(value)) > MAX_INPUT_BYTES) invalid("Input exceeds canonical byte budget");
}

function validateCandidate(candidate) {
  dataOnly(candidate);
  exact(candidate, CANDIDATE_KEYS);
  if (candidate.version !== CURRENT_PLAN_VERSION) invalid("Candidate envelope version mismatch");
  digest(candidate.initialReplayDigest);
  digest(candidate.initialDurableFingerprint);
  if (!plain(candidate.evidence)) invalid("Candidate evidence invalid");
  // Evidence is caller-originated, not source proof. Reject explicit promotions.
  for (const key of ["trust", "authoritative", "providerReadAuthorized", "sourcePlanDigest", "executionPermit"]) {
    if (Object.hasOwn(candidate.evidence, key)) invalid("Candidate evidence claims unsupported authority");
  }
  const plan = candidate.plan;
  exact(plan, PLAN_KEYS);
  if (plan.version !== SUPERVISED_ACQUISITION_PLAN_VERSION
    || !equal(plan.sourceOrder, SOURCE_ORDER)
    || !Array.isArray(plan.sources) || plan.sources.length !== 3) invalid("Candidate inner plan mismatch");
  for (let index = 0; index < SOURCE_ORDER.length; index += 1) {
    const source = plan.sources[index];
    exact(source, SOURCE_KEYS);
    if (source.source !== SOURCE_ORDER[index] || !["refresh", "skip"].includes(source.decision)
      || !Array.isArray(source.sourceKeys) || !Array.isArray(source.scopes)) invalid("Candidate source invalid");
  }
  const moodle = plan.sources[0];
  const selected = new Set(moodle.sourceKeys);
  if (selected.size !== moodle.sourceKeys.length
    || moodle.sourceKeys.some((key) => !POLICY_KEYS.includes(key))) invalid("Unknown or duplicate Moodle key");
  const ordered = POLICY_KEYS.filter((key) => selected.has(key));
  if (!equal(moodle.sourceKeys, ordered)
    || !equal(moodle.scopes, ordered.map((key) => POLICY_SCOPES[key]))
    || (moodle.decision === "refresh") !== (ordered.length > 0)) invalid("Moodle keys/scopes/order mismatch");
  for (const index of [1, 2]) {
    const source = plan.sources[index];
    if (source.decision !== "skip" || source.sourceKeys.length !== 0 || source.scopes.length !== 0) {
      invalid("Only Moodle acquisition is in scope");
    }
  }
  if (ordered.length === 0) invalid("No Moodle refresh candidate");
  return new Set(ordered.map((key) => "moodle:" + key));
}

function validateEffective(candidate, reconciliation, expectedRunId, initialStateBinding, sourceAccount, candidateUnits) {
  exact(reconciliation, RECONCILIATION_KEYS);
  if (reconciliation.version !== SCHEDULED_ACQUISITION_RECONCILIATION_VERSION
    || reconciliation.status !== "admitted" || reconciliation.reason !== null
    || reconciliation.schedulerRunId !== expectedRunId) invalid("Reconciliation is not an admitted matching run");
  if (reconciliation.providerCalls !== 0 || reconciliation.oauthCalls !== 0
    || reconciliation.missedRunsReplayed !== 0
    || ["providerWriteAuthorized", "externalWriteAuthorized", "modelExecutionAuthorized",
      "notificationAuthorized", "semanticEmailAuthorized"].some((key) => reconciliation[key] !== false)) {
    invalid("Reconciliation asserts forbidden side effects or authority");
  }
  exact(reconciliation.wake, ["kind", "missedTickCount"]);
  if (!["scheduled", "manual", "resume"].includes(reconciliation.wake.kind)
    || !Number.isSafeInteger(reconciliation.wake.missedTickCount)
    || reconciliation.wake.missedTickCount < 0) invalid("Scheduler wake invalid");
  const candidateDigest = sha256(candidate);
  digest(reconciliation.candidatePlanDigest);
  digest(reconciliation.effectivePlanDigest);
  if (candidateDigest !== reconciliation.candidatePlanDigest) invalid("Candidate digest mismatch");

  const effective = reconciliation.effectivePlan;
  exact(effective, EFFECTIVE_KEYS);
  dataOnly(effective);
  if (effective.version !== SCHEDULED_ACQUISITION_EFFECTIVE_PLAN_VERSION
    || effective.policyIdentity !== SCHEDULED_ACQUISITION_POLICY_VERSION
    || effective.backoffPolicyVersion !== SCHEDULED_ACQUISITION_BACKOFF_POLICY_VERSION
    || effective.refreshMode !== SCHEDULED_ACQUISITION_REFRESH_MODE
    || !Number.isSafeInteger(effective.evaluatedAtUnix) || effective.evaluatedAtUnix < 0
    || effective.candidatePlanDigest !== candidateDigest
    || effective.initialReplayDigest !== initialStateBinding.replayDigest
    || effective.initialDurableFingerprint !== initialStateBinding.durableFingerprint
    || !Array.isArray(effective.units)
    || effective.units.length !== SCHEDULED_ACQUISITION_UNIT_ORDER.length) {
    invalid("Effective plan binding/version/shape mismatch");
  }
  // Nested arrays were descriptor-checked before plan field access or hashing.
  if (sha256(effective) !== reconciliation.effectivePlanDigest) invalid("Effective digest mismatch");

  const actualDue = [];
  const entries = new Map();
  const eligibleTimes = [];
  for (let index = 0; index < SCHEDULED_ACQUISITION_UNIT_ORDER.length; index += 1) {
    const entry = effective.units[index];
    exact(entry, UNIT_KEYS);
    const unitId = SCHEDULED_ACQUISITION_UNIT_ORDER[index];
    const descriptor = scheduledAcquisitionUnitDescriptor(unitId);
    const candidateFlag = candidateUnits.has(unitId);
    if (entry.unitId !== unitId || entry.candidate !== candidateFlag
      || entry.operationId !== descriptor.operationId
      || entry.queryId !== descriptor.queryId
      || !equal(entry.dependencies, descriptor.dependencies)) invalid("Effective unit descriptor/candidate/order mismatch");
    if (entry.nextEligibleAtUnix !== null) {
      if (!Number.isSafeInteger(entry.nextEligibleAtUnix) || entry.nextEligibleAtUnix < 0) invalid("Invalid next eligibility time");
      eligibleTimes.push(entry.nextEligibleAtUnix);
    }
    if (!candidateFlag) {
      if (entry.disposition !== "fresh" || entry.reason !== "canonical_fresh"
        || entry.nextEligibleAtUnix !== null) invalid("Noncandidate unit was promoted");
    } else if (entry.disposition === "due") {
      if (entry.reason !== "refresh_candidate_admitted" || entry.nextEligibleAtUnix !== null) invalid("Due entry is noncanonical");
      actualDue.push(unitId);
    } else if (!BLOCKED.has(entry.disposition)
      || typeof entry.reason !== "string"
      || !IDENTIFIER.test(entry.reason)) {
      invalid("Candidate effective disposition invalid for admitted reconciliation");
    }
    entries.set(unitId, entry);
  }
  if (actualDue.length === 0 || actualDue.some((id) => !MOODLE_UNIT_IDS.includes(id))) {
    invalid("No admitted Moodle-only effective work");
  }
  for (const unitId of candidateUnits) {
    const entry = entries.get(unitId);
    const blockedDependency = scheduledAcquisitionUnitDescriptor(unitId).dependencies.find(
      (dependency) => candidateUnits.has(dependency) && entries.get(dependency)?.disposition !== "due",
    );
    if (entry.disposition === "due" && blockedDependency) invalid("Dependent unit promoted over blocked candidate dependency");
    if (entry.disposition === "dependency_blocked") {
      if (!blockedDependency || entry.reason !== "dependency_" + blockedDependency.replaceAll(":", "_").replaceAll(".", "_") + "_blocked") {
        invalid("Forged dependency disposition");
      }
    }
  }
  const nextEligible = eligibleTimes.length === 0 ? null : Math.min(...eligibleTimes);
  if (reconciliation.nextEligibleAtUnix !== nextEligible) invalid("Next eligible timestamp mismatch");

  // Brand is a WeakSet created by the existing admission module, not JSON.
  // Checking it is NON-consuming and never mints a new capability.
  const cap = reconciliation.invocationCapability;
  if (!isScheduledAcquisitionInvocationCapability(cap)
    || !reconciliation.singleFlightLease || typeof reconciliation.singleFlightLease !== "object") {
    invalid("Missing or forged in-process admission/lease evidence");
  }
  const lease = reconciliation.singleFlightLease;
  exact(lease, ["version", "journalPath", "lockPath", "runId", "runtimeEpoch"]);
  if (lease.version !== "scheduled-acquisition-single-flight-lease-v1"
    || lease.runId !== expectedRunId || lease.runtimeEpoch !== cap.runtimeEpoch) {
    invalid("Single-flight lease identity mismatch");
  }
  if (cap.schedulerRunId !== expectedRunId
    || cap.accounts?.moodle !== sourceAccount
    || cap.candidatePlanDigest !== candidateDigest
    || cap.effectivePlanDigest !== reconciliation.effectivePlanDigest
    || cap.policyIdentity !== effective.policyIdentity
    || cap.backoffPolicyVersion !== effective.backoffPolicyVersion
    || cap.evaluatedAtUnix !== effective.evaluatedAtUnix
    || cap.issuedAtUnix !== effective.evaluatedAtUnix
    || !equal(cap.initialStateBinding, initialStateBinding)
    || !equal(cap.selectedUnits, actualDue)
    || !Array.isArray(cap.selectedOperations) || cap.selectedOperations.length !== actualDue.length) {
    invalid("Invocation binding/account/selection mismatch");
  }
  for (let i = 0; i < actualDue.length; i += 1) {
    const descriptor = scheduledAcquisitionUnitDescriptor(actualDue[i]);
    if (!equal(cap.selectedOperations[i], { unitId: actualDue[i], ...descriptor })) {
      invalid("Invocation operation/query/dependency mismatch");
    }
  }
  return { candidateDigest, effectiveDigest: reconciliation.effectivePlanDigest, selectedUnits: actualDue };
}

function frozen(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) frozen(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * Validates one *in-process* admitted scheduler reconciliation against its
 * candidate, current externally observed initial World State binding, run and
 * Moodle source account. This function does not attest World State ownership,
 * consume a capability, or authorize provider I/O.
 */
export function deriveUntrustedScheduledMoodlePlanBinding(input = {}) {
  exact(input, INPUT_KEYS);
  const { candidatePlan, reconciliation, expectedRunId, sourceAccount, initialStateBinding } = input;
  identifier(expectedRunId);
  identifier(sourceAccount);
  exact(initialStateBinding, ["replayDigest", "durableFingerprint"]);
  digest(initialStateBinding.replayDigest);
  digest(initialStateBinding.durableFingerprint);
  const candidateUnits = validateCandidate(candidatePlan);
  if (candidatePlan.initialReplayDigest !== initialStateBinding.replayDigest
    || candidatePlan.initialDurableFingerprint !== initialStateBinding.durableFingerprint) {
    invalid("Candidate initial World State binding mismatch");
  }
  const checked = validateEffective(
    candidatePlan, reconciliation, expectedRunId, initialStateBinding, sourceAccount, candidateUnits,
  );
  const selectedSet = new Set(checked.selectedUnits.map((id) => UNIT_TO_KEY[id]));
  const sourceKeys = POLICY_KEYS.filter((key) => selectedSet.has(key));
  const scopes = sourceKeys.map((key) => POLICY_SCOPES[key]);
  const selectedMoodleUnits = checked.selectedUnits.map((unitId) => {
    const descriptor = scheduledAcquisitionUnitDescriptor(unitId);
    return {
      unitId,
      sourceKey: UNIT_TO_KEY[unitId],
      scope: POLICY_SCOPES[UNIT_TO_KEY[unitId]],
      operationId: descriptor.operationId,
      queryId: descriptor.queryId,
      dependencies: [...descriptor.dependencies],
    };
  });
  return frozen({
    version: SCHEDULED_ACQUISITION_MOODLE_PLAN_BINDING_VERSION,
    trust: "untrusted",
    authoritative: false,
    providerReadAuthorized: false,
    providerWriteAuthorized: false,
    schedulerRunId: expectedRunId,
    sourceAccount,
    initialStateBinding: { ...initialStateBinding },
    schedulerCandidatePlanDigest: checked.candidateDigest,
    schedulerEffectivePlanDigest: checked.effectiveDigest,
    sourcePlanDigest: null, // independently calculated by C2B1, never guessed
    selectedUnitIds: [...checked.selectedUnits],
    selectedMoodleUnits,
    sourcePlanInputs: {
      // A proposed ACQ-1 cycle binding, not evidence of an executed cycle.
      cycleId: expectedRunId,
      sourceAccount,
      sourceKeys,
      scopes,
    },
  });
}
