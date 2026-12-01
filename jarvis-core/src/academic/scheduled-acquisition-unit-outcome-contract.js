import { SCHEDULED_ACQUISITION_UNIT_ORDER } from "./scheduled-acquisition-grant.js";

// C1a is intentionally NOT a producer of trusted provider, counter or publication
// evidence. Accepted objects remain caller-declared, untrusted descriptions.
export const SCHEDULED_ACQUISITION_UNIT_OUTCOME_CONTRACT_VERSION =
  "scheduled-acquisition-unit-outcome-contract-v1";
export const SCHEDULED_ACQUISITION_UNIT_DISPOSITIONS = Object.freeze([
  "selected_not_executed", "blocked_pre_dispatch", "failed", "completed", "uncertain",
]);
export const SCHEDULED_ACQUISITION_UNIT_DISPATCH_STATES = Object.freeze([
  "not_dispatched", "dispatched", "unknown",
]);
export const SCHEDULED_ACQUISITION_UNIT_CONTACT_STATES = Object.freeze([
  "zero_attested", "attempted", "unknown",
]);
export const SCHEDULED_ACQUISITION_UNIT_PUBLICATION_STATES = Object.freeze([
  "not_published_attested", "verified_published", "unknown",
]);
export const SCHEDULED_ACQUISITION_CYCLE_STATES = Object.freeze([
  "completed", "stopped", "recovery_required",
]);
export const SCHEDULED_ACQUISITION_UNIT_ERROR_CODES = Object.freeze([
  "transient_failure", "rate_limited", "authentication_required",
  "permission_denied", "malformed_result", "replay_integrity_failure",
  "recovery_required", "unknown", "prior_unit_failed", "blocked_dependency",
  "grant_expired", "grant_revoked", "grant_paused", "clock_uncertain",
  "provider_contact_uncertain", "publication_uncertain",
]);

const INPUT_KEYS = [
  "version", "runId", "runtimeEpoch", "installationId", "databaseIdentity",
  "grantRef", "accounts", "codeIdentity", "configIdentity", "policyIdentity",
  "candidatePlanDigest", "effectivePlanDigest", "initialStateBinding",
  "finalStateBinding", "cycleStatus", "selectedUnits", "units",
];
const ACCOUNT_KEYS = ["moodle", "calendar", "gmail"];
const UNIT_KEYS = [
  "unitId", "disposition", "dispatch", "providerContact", "publication",
  "errorCode", "retryNotBeforeUnix", "httpAttempts", "oauthAttempts",
  "evidenceRefs", "initialStateBinding", "finalStateBinding",
];
const BINDING_KEYS = ["replayDigest", "durableFingerprint"];
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const EVIDENCE = /^sha256:[a-f0-9]{64}$/;
const GRANT_REF = /^sgrant\.[a-f0-9]{32}$/;
const UNITS = new Set(SCHEDULED_ACQUISITION_UNIT_ORDER);
const DISPOSITIONS = new Set(SCHEDULED_ACQUISITION_UNIT_DISPOSITIONS);
const DISPATCH = new Set(SCHEDULED_ACQUISITION_UNIT_DISPATCH_STATES);
const CONTACT = new Set(SCHEDULED_ACQUISITION_UNIT_CONTACT_STATES);
const PUBLICATION = new Set(SCHEDULED_ACQUISITION_UNIT_PUBLICATION_STATES);
const CYCLES = new Set(SCHEDULED_ACQUISITION_CYCLE_STATES);
const ERRORS = new Set(SCHEDULED_ACQUISITION_UNIT_ERROR_CODES);
const RECOVERY_ONLY_ERRORS = new Set([
  "provider_contact_uncertain", "publication_uncertain", "clock_uncertain",
  "recovery_required",
]);

export class ScheduledAcquisitionUnitOutcomeContractError extends Error {
  constructor() {
    super("Untrusted scheduled acquisition per-unit outcome has an invalid closed contract");
    this.name = "ScheduledAcquisitionUnitOutcomeContractError";
    this.code = "scheduled_acquisition_unit_outcome_invalid";
  }
}
function invalid() { throw new ScheduledAcquisitionUnitOutcomeContractError(); }
function plain(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}
function exact(value, keys) {
  if (!plain(value)) invalid();
  const actual = Object.keys(value);
  if (actual.length !== keys.length || keys.some(k => !Object.hasOwn(value, k))) invalid();
}
function id(value) {
  if (typeof value !== "string" || !ID.test(value)) invalid();
  return value;
}
function digest(value) {
  if (typeof value !== "string" || !DIGEST.test(value)) invalid();
  return value;
}
function unixOrNull(value) {
  if (value !== null && (!Number.isSafeInteger(value) || value < 0)) invalid();
  return value;
}
function countOrNull(value) {
  if (value !== null && (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000)) invalid();
  return value;
}
function member(value, choices) {
  if (!choices.has(value)) invalid();
  return value;
}
function binding(value) {
  exact(value, BINDING_KEYS);
  return { replayDigest: digest(value.replayDigest), durableFingerprint: digest(value.durableFingerprint) };
}
function maybeBinding(value) { return value === null ? null : binding(value); }
function sameBinding(a, b) {
  return a.replayDigest === b.replayDigest && a.durableFingerprint === b.durableFingerprint;
}
function refs(value) {
  if (!Array.isArray(value) || value.length > 16) invalid();
  const seen = new Set();
  for (const ref of value) {
    if (typeof ref !== "string" || !EVIDENCE.test(ref) || seen.has(ref)) invalid();
    seen.add(ref);
  }
  return [...seen].sort();
}
function selectedIds(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > UNITS.size) invalid();
  const seen = new Set();
  for (const u of value) {
    if (typeof u !== "string" || !UNITS.has(u) || seen.has(u)) invalid();
    seen.add(u);
  }
  return SCHEDULED_ACQUISITION_UNIT_ORDER.filter(u => seen.has(u));
}
function normalizedUnit(value) {
  exact(value, UNIT_KEYS);
  if (typeof value.unitId !== "string" || !UNITS.has(value.unitId)) invalid();
  const disposition = member(value.disposition, DISPOSITIONS);
  const dispatch = member(value.dispatch, DISPATCH);
  const providerContact = member(value.providerContact, CONTACT);
  const publication = member(value.publication, PUBLICATION);
  const errorCode = value.errorCode === null ? null : member(value.errorCode, ERRORS);
  const retryNotBeforeUnix = unixOrNull(value.retryNotBeforeUnix);
  const httpAttempts = countOrNull(value.httpAttempts);
  const oauthAttempts = countOrNull(value.oauthAttempts);
  const evidenceRefs = refs(value.evidenceRefs);
  // Each unit may start after a preceding unit published a new generation.
  // Pure normalization cannot attest a successor chain or require every
  // per-unit initial binding to equal the cycle's original state.
  const initialStateBinding = binding(value.initialStateBinding);
  const finalStateBinding = maybeBinding(value.finalStateBinding);

  // Claims of zero must be explicit AND backed by independently obtained
  // counters in a later producer. Here even matching zero claims remain untrusted.
  if (providerContact === "zero_attested" &&
    (httpAttempts !== 0 || oauthAttempts !== 0)) invalid();
  if (providerContact === "attempted" && httpAttempts === 0 && oauthAttempts === 0) invalid();
  if (providerContact === "unknown" &&
    ((httpAttempts !== null && httpAttempts > 0) ||
      (oauthAttempts !== null && oauthAttempts > 0))) {
    // Independent nullable counters: 0/null and null/0 are legitimate
    // partial observations. Positive reported contact contradicts unknown.
    invalid();
  }
  if (dispatch === "not_dispatched" && (
    providerContact === "attempted" || (httpAttempts !== null && httpAttempts > 0)
    || (oauthAttempts !== null && oauthAttempts > 0))) invalid();
  if (publication === "verified_published" && (
    disposition !== "completed" || dispatch !== "dispatched"
    || providerContact !== "attempted" || finalStateBinding === null
    || sameBinding(initialStateBinding, finalStateBinding) || evidenceRefs.length === 0
  )) invalid();

  if (disposition === "completed") {
    if (dispatch !== "dispatched" || providerContact !== "attempted"
      || publication !== "verified_published" || errorCode !== null
      || retryNotBeforeUnix !== null) invalid();
  } else {
    if (publication === "verified_published") invalid();
    if (errorCode === null && disposition !== "selected_not_executed") invalid();
    if (finalStateBinding !== null) invalid(); // never invent a successor for an unverified result
  }
  if (disposition === "selected_not_executed" && (
    dispatch !== "not_dispatched" || providerContact === "attempted"
    || errorCode !== null || retryNotBeforeUnix !== null)) invalid();
  if (disposition === "blocked_pre_dispatch" && (
    dispatch !== "not_dispatched" || providerContact === "attempted")) invalid();
  // No ordinary safe failure can conceal ambiguous *dispatched* contact or
  // publication. Unknown observations need an explicitly uncertain unit and
  // cycle-level recovery_required; never route them to stopped/backoff.
  // Never-dispatched selected units may still report unknown measurements:
  // a reservation is not proof of a provider attempt or publication.
  if (dispatch !== "not_dispatched" &&
    (providerContact === "unknown" || publication === "unknown") &&
    disposition !== "uncertain") invalid();
  if (disposition === "failed" && (
    dispatch !== "dispatched" ||
    providerContact === "unknown" ||
    publication !== "not_published_attested" ||
    RECOVERY_ONLY_ERRORS.has(errorCode)
  )) invalid();
  if (disposition === "uncertain" && (
    errorCode === null || retryNotBeforeUnix !== null
  )) invalid();

  return {
    unitId: value.unitId, disposition, dispatch, providerContact, publication,
    errorCode, retryNotBeforeUnix, httpAttempts, oauthAttempts, evidenceRefs,
    initialStateBinding, finalStateBinding,
  };
}
function freezeDeep(obj) {
  if (obj && typeof obj === "object") {
    for (const v of Object.values(obj)) freezeDeep(v);
    Object.freeze(obj);
  }
  return obj;
}

/**
 * Validate/canonicalize caller-declared outcome evidence. This function has
 * NO access to the local producer, provider transport, ownership leases or
 * durable World State. All returned "attested"/"verified" strings are only
 * checked CLAIMS, never authority or evidence of actual publication.
 */
export function validateUntrustedScheduledAcquisitionUnitOutcomes(input) {
  exact(input, INPUT_KEYS);
  if (input.version !== SCHEDULED_ACQUISITION_UNIT_OUTCOME_CONTRACT_VERSION) invalid();
  const runId = id(input.runId);
  const runtimeEpoch = id(input.runtimeEpoch);
  const installationId = id(input.installationId);
  const databaseIdentity = id(input.databaseIdentity);
  const grantRef = input.grantRef;
  if (typeof grantRef !== "string" || !GRANT_REF.test(grantRef)) invalid();
  exact(input.accounts, ACCOUNT_KEYS);
  const accounts = Object.fromEntries(ACCOUNT_KEYS.map(k => [k, id(input.accounts[k])]));
  const codeIdentity = id(input.codeIdentity);
  const configIdentity = id(input.configIdentity);
  const policyIdentity = id(input.policyIdentity);
  const candidatePlanDigest = digest(input.candidatePlanDigest);
  const effectivePlanDigest = digest(input.effectivePlanDigest);
  const initialStateBinding = binding(input.initialStateBinding);
  const finalStateBinding = maybeBinding(input.finalStateBinding);
  const cycleStatus = member(input.cycleStatus, CYCLES);
  const selectedUnits = selectedIds(input.selectedUnits);
  if (!Array.isArray(input.units) || input.units.length !== selectedUnits.length) invalid();
  const byUnit = new Map();
  for (const candidate of input.units) {
    const u = normalizedUnit(candidate);
    if (byUnit.has(u.unitId) || !selectedUnits.includes(u.unitId)) invalid();
    byUnit.set(u.unitId, u);
  }
  if (byUnit.size !== selectedUnits.length) invalid();
  const units = selectedUnits.map(u => byUnit.get(u));
  if (units.some(u => !u)) invalid();
  if (cycleStatus === "completed" && (units.some(u => u.disposition !== "completed")
    || finalStateBinding === null)) invalid();
  if (cycleStatus === "stopped" && (
    !units.some(u => u.disposition === "failed" || u.disposition === "blocked_pre_dispatch")
    || units.some(u => u.disposition === "uncertain"))) invalid();
  if (cycleStatus !== "recovery_required" && units.some(u => u.disposition === "uncertain")) invalid();
  if (cycleStatus === "recovery_required" && units.every(u => u.disposition === "completed")) invalid();

  return freezeDeep({
    version: SCHEDULED_ACQUISITION_UNIT_OUTCOME_CONTRACT_VERSION,
    trust: "untrusted", authoritative: false,
    runId, runtimeEpoch, installationId, databaseIdentity, grantRef, accounts,
    codeIdentity, configIdentity, policyIdentity, candidatePlanDigest,
    effectivePlanDigest, initialStateBinding, finalStateBinding,
    cycleStatus, selectedUnits, units,
  });
}
