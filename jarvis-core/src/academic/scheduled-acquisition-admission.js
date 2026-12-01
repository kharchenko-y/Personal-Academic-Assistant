import { canonicalJson } from "../canonical.js";
import {
  SCHEDULED_ACQUISITION_POLICY_VERSION,
  scheduledAcquisitionUnitDescriptor,
  validateScheduledAcquisitionGrant,
} from "./scheduled-acquisition-grant.js";
import { SCHEDULED_ACQUISITION_BACKOFF_POLICY_VERSION } from "./scheduled-acquisition-journal.js";

export const SCHEDULED_ACQUISITION_INVOCATION_VERSION = "scheduled-acquisition-invocation-capability-v1";

const DIGEST = /^[a-f0-9]{64}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const SOURCE_ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const CAPABILITY_KEYS = Object.freeze([
  "version",
  "grantVersion",
  "grantRef",
  "schedulerRunId",
  "runtimeIdentity",
  "installationId",
  "databaseIdentity",
  "accounts",
  "candidatePlanDigest",
  "effectivePlanDigest",
  "initialStateBinding",
  "policyIdentity",
  "backoffPolicyVersion",
  "evaluatedAtUnix",
  "issuedAtUnix",
  "expiresAtUnix",
  "runtimeEpoch",
  "monotonicIssuedMs",
  "monotonicDeadlineMs",
  "selectedUnits",
  "selectedOperations",
  "requestBounds",
  "providerReadAuthorized",
  "providerWriteAuthorized",
  "externalWriteAuthorized",
  "modelExecutionAuthorized",
  "notificationAuthorized",
  "semanticEmailAuthorized",
]);
const STATE_BINDING_KEYS = Object.freeze(["replayDigest", "durableFingerprint"]);
const ACCOUNT_KEYS = Object.freeze(["moodle", "calendar", "gmail"]);
const OPERATION_KEYS = Object.freeze(["unitId", "operationId", "queryId", "dependencies"]);
const REQUEST_BOUND_KEYS = Object.freeze(["httpAttempts", "oauthAttempts", "runtimeMs"]);
const capabilityBrand = new WeakSet();
const consumedCapabilities = new WeakSet();

export class ScheduledAcquisitionAdmissionError extends Error {
  constructor(message, code = "scheduled_acquisition_admission_invalid", cause = undefined) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ScheduledAcquisitionAdmissionError";
    this.code = code;
  }
}

export function mintScheduledAcquisitionInvocationCapability({
  grant,
  schedulerRunId,
  runtimeIdentity,
  installationId,
  databaseIdentity,
  accounts,
  candidatePlanDigest,
  effectivePlanDigest,
  initialStateBinding,
  policyIdentity = SCHEDULED_ACQUISITION_POLICY_VERSION,
  backoffPolicyVersion = SCHEDULED_ACQUISITION_BACKOFF_POLICY_VERSION,
  evaluatedAtUnix,
  issuedAtUnix,
  expiresAtUnix,
  runtimeEpoch,
  monotonicIssuedMs,
  monotonicDeadlineMs,
  selectedUnits,
  selectedOperations,
  requestBounds,
} = {}) {
  const validatedGrant = validateScheduledAcquisitionGrant(grant);
  requireIdentifier(schedulerRunId, "schedulerRunId");
  requireIdentifier(runtimeIdentity, "runtimeIdentity");
  requireIdentifier(installationId, "installationId");
  requireIdentifier(databaseIdentity, "databaseIdentity");
  const normalizedAccounts = normalizeAccounts(accounts);
  requireDigest(candidatePlanDigest, "candidatePlanDigest");
  requireDigest(effectivePlanDigest, "effectivePlanDigest");
  const stateBinding = normalizeStateBinding(initialStateBinding);
  requireIdentifier(policyIdentity, "policyIdentity");
  requireIdentifier(backoffPolicyVersion, "backoffPolicyVersion");
  requireUnix(evaluatedAtUnix, "evaluatedAtUnix");
  requireUnix(issuedAtUnix, "issuedAtUnix");
  requireUnix(expiresAtUnix, "expiresAtUnix");
  requireIdentifier(runtimeEpoch, "runtimeEpoch");
  requireMonotonic(monotonicIssuedMs, "monotonicIssuedMs");
  requireMonotonic(monotonicDeadlineMs, "monotonicDeadlineMs");
  if (expiresAtUnix <= issuedAtUnix || monotonicDeadlineMs <= monotonicIssuedMs) {
    throw admissionError("Invocation capability lifetime is invalid");
  }

  if (validatedGrant.installationId !== installationId
    || validatedGrant.databaseIdentity !== databaseIdentity
    || canonicalJson(validatedGrant.accounts) !== canonicalJson(normalizedAccounts)
    || validatedGrant.policyIdentity !== policyIdentity) {
    throw admissionError("Invocation capability bindings do not match recurring grant", "scheduled_acquisition_admission_mismatch");
  }

  const units = normalizeSelectedUnits(selectedUnits, validatedGrant);
  if (units.length === 0) throw admissionError("Invocation capability must select at least one acquisition unit");
  const operations = normalizeSelectedOperations(selectedOperations, units, validatedGrant);
  const bounds = normalizeRequestBounds(requestBounds, units, validatedGrant);

  const capability = Object.freeze({
    version: SCHEDULED_ACQUISITION_INVOCATION_VERSION,
    grantVersion: validatedGrant.version,
    grantRef: validatedGrant.grantRef,
    schedulerRunId,
    runtimeIdentity,
    installationId,
    databaseIdentity,
    accounts: normalizedAccounts,
    candidatePlanDigest,
    effectivePlanDigest,
    initialStateBinding: stateBinding,
    policyIdentity,
    backoffPolicyVersion,
    evaluatedAtUnix,
    issuedAtUnix,
    expiresAtUnix,
    runtimeEpoch,
    monotonicIssuedMs,
    monotonicDeadlineMs,
    selectedUnits: Object.freeze(units),
    selectedOperations: Object.freeze(operations),
    requestBounds: bounds,
    providerReadAuthorized: true,
    providerWriteAuthorized: false,
    externalWriteAuthorized: false,
    modelExecutionAuthorized: false,
    notificationAuthorized: false,
    semanticEmailAuthorized: false,
  });
  capabilityBrand.add(capability);
  return capability;
}

export function consumeScheduledAcquisitionInvocationCapability({
  capability,
  grant,
  runtimeIdentity,
  installationId,
  databaseIdentity,
  accounts,
  candidatePlanDigest,
  effectivePlanDigest,
  initialStateBinding,
  policyIdentity = SCHEDULED_ACQUISITION_POLICY_VERSION,
  backoffPolicyVersion = SCHEDULED_ACQUISITION_BACKOFF_POLICY_VERSION,
  wallNowUnix,
  monotonicNowMs,
} = {}) {
  if (!isPlainObject(capability)
    || !hasExactKeys(capability, CAPABILITY_KEYS)
    || !capabilityBrand.has(capability)) {
    throw admissionError("Invocation capability is not a locally minted branded capability", "invocation_capability_invalid");
  }
  if (consumedCapabilities.has(capability)) {
    throw admissionError("Invocation capability has already been consumed", "invocation_capability_reused");
  }
  const validatedGrant = validateScheduledAcquisitionGrant(grant);
  requireUnix(wallNowUnix, "wallNowUnix");
  requireMonotonic(monotonicNowMs, "monotonicNowMs");
  const currentAccounts = normalizeAccounts(accounts);
  const currentState = normalizeStateBinding(initialStateBinding);

  const matched = capability.grantVersion === validatedGrant.version
    && capability.grantRef === validatedGrant.grantRef
    && capability.runtimeIdentity === runtimeIdentity
    && capability.installationId === installationId
    && capability.databaseIdentity === databaseIdentity
    && canonicalJson(capability.accounts) === canonicalJson(currentAccounts)
    && capability.candidatePlanDigest === candidatePlanDigest
    && capability.effectivePlanDigest === effectivePlanDigest
    && canonicalJson(capability.initialStateBinding) === canonicalJson(currentState)
    && capability.policyIdentity === policyIdentity
    && capability.backoffPolicyVersion === backoffPolicyVersion;
  if (!matched) {
    throw admissionError("Invocation capability bindings changed after admission", "invocation_capability_binding_changed");
  }
  if (validatedGrant.paused || validatedGrant.revoked
    || wallNowUnix < validatedGrant.activeFromUnix
    || wallNowUnix >= validatedGrant.expiresAtUnix) {
    throw admissionError("Recurring grant is no longer active", "invocation_capability_grant_inactive");
  }
  if (wallNowUnix >= capability.expiresAtUnix || monotonicNowMs >= capability.monotonicDeadlineMs) {
    throw admissionError("Invocation capability expired before dispatch", "invocation_capability_expired");
  }

  normalizeSelectedUnits(capability.selectedUnits, validatedGrant);
  normalizeSelectedOperations(capability.selectedOperations, capability.selectedUnits, validatedGrant);
  normalizeRequestBounds(capability.requestBounds, capability.selectedUnits, validatedGrant);
  consumedCapabilities.add(capability);

  return Object.freeze({
    version: "scheduled-acquisition-execution-contract-v1",
    schedulerRunId: capability.schedulerRunId,
    runtimeIdentity: capability.runtimeIdentity,
    runtimeEpoch: capability.runtimeEpoch,
    selectedUnits: capability.selectedUnits,
    selectedOperations: capability.selectedOperations,
    requestBounds: capability.requestBounds,
    monotonicDeadlineMs: capability.monotonicDeadlineMs,
    providerReadAuthorized: true,
    providerWriteAuthorized: false,
    externalWriteAuthorized: false,
    modelExecutionAuthorized: false,
    notificationAuthorized: false,
    semanticEmailAuthorized: false,
  });
}

export function isScheduledAcquisitionInvocationCapability(value) {
  return Boolean(value && typeof value === "object" && capabilityBrand.has(value) && !consumedCapabilities.has(value));
}

function normalizeSelectedUnits(value, grant) {
  if (!Array.isArray(value)) throw admissionError("Selected acquisition units must be an array");
  const admitted = new Set(grant.admittedUnits);
  const seen = new Set();
  for (const unitId of value) {
    if (typeof unitId !== "string" || !admitted.has(unitId) || seen.has(unitId)) {
      throw admissionError("Selected acquisition unit is not admitted by the recurring grant");
    }
    seen.add(unitId);
  }
  return grant.admittedUnits.filter((unitId) => seen.has(unitId));
}

function normalizeSelectedOperations(value, units, grant) {
  if (!Array.isArray(value) || value.length !== units.length) throw admissionError("Selected operation list is invalid");
  const byUnit = new Map();
  for (const operation of value) {
    if (!isPlainObject(operation) || !hasExactKeys(operation, OPERATION_KEYS) || byUnit.has(operation.unitId)) {
      throw admissionError("Selected operation entry is invalid");
    }
    const descriptor = scheduledAcquisitionUnitDescriptor(operation.unitId);
    if (!units.includes(operation.unitId)
      || operation.operationId !== descriptor.operationId
      || operation.queryId !== descriptor.queryId
      || canonicalJson(operation.dependencies) !== canonicalJson(descriptor.dependencies)
      || !grant.allowedOperationIds.includes(operation.operationId)
      || !grant.allowedQueryIds.includes(operation.queryId)
      || !operation.dependencies.every((dependency) => grant.allowedDependencyIds.includes(dependency))) {
      throw admissionError("Selected operation exceeds the recurring grant");
    }
    byUnit.set(operation.unitId, Object.freeze({
      unitId: operation.unitId,
      operationId: operation.operationId,
      queryId: operation.queryId,
      dependencies: descriptor.dependencies,
    }));
  }
  return units.map((unitId) => byUnit.get(unitId));
}

function normalizeRequestBounds(value, units, grant) {
  if (!isPlainObject(value) || !hasExactKeys(value, units)) throw admissionError("Invocation request bounds must exactly match selected units");
  const result = {};
  for (const unitId of units) {
    const bound = value[unitId];
    if (!isPlainObject(bound) || !hasExactKeys(bound, REQUEST_BOUND_KEYS)) throw admissionError("Invocation request bound is invalid");
    const unitBudget = grant.unitBudgets[unitId];
    const httpAttempts = boundedInteger(bound.httpAttempts, 0, unitBudget.httpAttemptLimit, "httpAttempts");
    const oauthAttempts = boundedInteger(bound.oauthAttempts, 0, unitBudget.oauthAttemptLimit, "oauthAttempts");
    const runtimeMs = boundedInteger(bound.runtimeMs, 1, unitBudget.runtimeMsLimit, "runtimeMs");
    result[unitId] = Object.freeze({ httpAttempts, oauthAttempts, runtimeMs });
  }
  return Object.freeze(result);
}

function normalizeAccounts(value) {
  if (!isPlainObject(value) || !hasExactKeys(value, ACCOUNT_KEYS)) throw admissionError("Invocation account binding is invalid");
  return Object.freeze(Object.fromEntries(ACCOUNT_KEYS.map((key) => {
    const account = value[key];
    if (typeof account !== "string" || !SOURCE_ACCOUNT.test(account)) throw admissionError(`Invocation ${key} account is invalid`);
    return [key, account];
  })));
}

function normalizeStateBinding(value) {
  if (!isPlainObject(value) || !hasExactKeys(value, STATE_BINDING_KEYS)) throw admissionError("Invocation World State binding is invalid");
  requireDigest(value.replayDigest, "replayDigest");
  requireDigest(value.durableFingerprint, "durableFingerprint");
  return Object.freeze({ replayDigest: value.replayDigest, durableFingerprint: value.durableFingerprint });
}

function requireIdentifier(value, name) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) throw admissionError(`${name} is invalid`);
  return value;
}

function requireDigest(value, name) {
  if (typeof value !== "string" || !DIGEST.test(value)) throw admissionError(`${name} must be a sha256 digest`);
}

function requireUnix(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw admissionError(`${name} must be a non-negative safe integer`);
}

function requireMonotonic(value, name) {
  if (!Number.isFinite(value) || value < 0) throw admissionError(`${name} must be a non-negative finite monotonic value`);
}

function boundedInteger(value, min, max, name) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw admissionError(`${name} is out of bounds`);
  return value;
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

function admissionError(message, code = "scheduled_acquisition_admission_invalid") {
  return new ScheduledAcquisitionAdmissionError(message, code);
}
