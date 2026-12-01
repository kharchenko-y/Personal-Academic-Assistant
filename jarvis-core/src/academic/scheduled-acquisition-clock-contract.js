// Pure C1a clock arithmetic. These functions neither sample live clocks nor
// attest uninterrupted execution; all observations are caller-declared.
export const SCHEDULED_ACQUISITION_CLOCK_CONTRACT_VERSION =
  "scheduled-acquisition-clock-contract-v1";
export const SCHEDULED_ACQUISITION_CLOCK_STATES = Object.freeze([
  "consistent", "clock_uncertain",
]);
export const SCHEDULED_ACQUISITION_CLOCK_REASONS = Object.freeze([
  "epoch_changed", "monotonic_reversed", "wall_reversed",
  "wall_drift_exceeded", "elapsed_interval_untrusted", "continuity_unattested",
]);
const EPOCH = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const OBS_KEYS = ["runtimeEpoch", "utcNowUnix", "monotonicNowMs"];
const TRANSITION_KEYS = [
  "start", "end", "driftToleranceMs", "maxTrustedElapsedMs", "continuityAttested",
];
const DEADLINE_KEYS = ["observation", "expectedRuntimeEpoch", "deadlineMonotonicMs"];
const RETRY_KEYS = ["completionObservation", "delaySeconds"];

export class ScheduledAcquisitionClockContractError extends Error {
  constructor() {
    super("Scheduled acquisition clock observation or configuration is invalid");
    this.name = "ScheduledAcquisitionClockContractError";
    this.code = "scheduled_acquisition_clock_invalid";
  }
}
function invalid() { throw new ScheduledAcquisitionClockContractError(); }
function exact(value, keys) {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype) invalid();
  const found = Object.keys(value);
  if (found.length !== keys.length || keys.some(k => !Object.hasOwn(value, k))) invalid();
}
function epoch(value) {
  if (typeof value !== "string" || !EPOCH.test(value)) invalid();
  return value;
}
function utc(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 253402300799) invalid();
  return value;
}
function monotonic(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0
    || !Number.isSafeInteger(Math.trunc(value))) invalid();
  return value;
}
function record(value) { return Object.freeze(value); }

/** Validate only the syntax, not the trustworthiness, of an injected sample. */
export function validateScheduledAcquisitionClockObservation(observation) {
  exact(observation, OBS_KEYS);
  return record({
    runtimeEpoch: epoch(observation.runtimeEpoch),
    utcNowUnix: utc(observation.utcNowUnix),
    monotonicNowMs: monotonic(observation.monotonicNowMs),
  });
}
function uncertain(reason, elapsedMonotonicMs = null, elapsedWallMs = null, driftMs = null) {
  return record({
    version: SCHEDULED_ACQUISITION_CLOCK_CONTRACT_VERSION,
    trust: "untrusted", authoritative: false, status: "clock_uncertain", reason,
    elapsedMonotonicMs, elapsedWallMs, driftMs,
  });
}
/**
 * Same-epoch monotonic elapsed and sampled UTC wall drift must agree within
 * an explicit finite tolerance (inclusive at equality). A claimed continuity
 * flag cannot prove real Windows suspend/resume did not occur.
 *
 * UTC is integer seconds, so within-second completion is represented as
 * wall delta 0; driftToleranceMs must account for that quantization.
 */
export function assessScheduledAcquisitionClockTransition(input) {
  exact(input, TRANSITION_KEYS);
  const start = validateScheduledAcquisitionClockObservation(input.start);
  const end = validateScheduledAcquisitionClockObservation(input.end);
  const tolerance = input.driftToleranceMs;
  const limit = input.maxTrustedElapsedMs;
  if (!Number.isSafeInteger(tolerance) || tolerance < 0 || tolerance > 60_000
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 86_400_000
    || typeof input.continuityAttested !== "boolean") invalid();
  if (start.runtimeEpoch !== end.runtimeEpoch) return uncertain("epoch_changed");
  const elapsedMonotonicMs = end.monotonicNowMs - start.monotonicNowMs;
  if (elapsedMonotonicMs < 0) return uncertain("monotonic_reversed");
  if (!Number.isSafeInteger(Math.trunc(elapsedMonotonicMs))) invalid();
  const elapsedWallMs = (end.utcNowUnix - start.utcNowUnix) * 1000;
  if (!Number.isSafeInteger(elapsedWallMs)) invalid();
  if (elapsedWallMs < 0) return uncertain("wall_reversed", elapsedMonotonicMs, elapsedWallMs);
  const driftMs = elapsedWallMs - elapsedMonotonicMs;
  if (!Number.isFinite(driftMs)) invalid();
  if (Math.abs(driftMs) > tolerance) {
    return uncertain("wall_drift_exceeded", elapsedMonotonicMs, elapsedWallMs, driftMs);
  }
  if (elapsedMonotonicMs > limit) {
    return uncertain("elapsed_interval_untrusted", elapsedMonotonicMs, elapsedWallMs, driftMs);
  }
  if (!input.continuityAttested) {
    return uncertain("continuity_unattested", elapsedMonotonicMs, elapsedWallMs, driftMs);
  }
  return record({
    version: SCHEDULED_ACQUISITION_CLOCK_CONTRACT_VERSION,
    trust: "untrusted", authoritative: false, status: "consistent", reason: null,
    elapsedMonotonicMs, elapsedWallMs, driftMs,
  });
}
/**
 * Process-epoch deadline only. Equality is expired; remaining time is
 * clamped at zero, never made positive by an unrelated backward UTC jump.
 */
export function assessScheduledAcquisitionMonotonicDeadline(input) {
  exact(input, DEADLINE_KEYS);
  const at = validateScheduledAcquisitionClockObservation(input.observation);
  const expectedRuntimeEpoch = epoch(input.expectedRuntimeEpoch);
  const deadlineMonotonicMs = monotonic(input.deadlineMonotonicMs);
  if (at.runtimeEpoch !== expectedRuntimeEpoch) {
    return record({
      version: SCHEDULED_ACQUISITION_CLOCK_CONTRACT_VERSION,
      trust: "untrusted", authoritative: false, status: "clock_uncertain",
      reason: "epoch_changed", remainingMs: null, expired: null,
    });
  }
  const remainingMs = Math.max(0, deadlineMonotonicMs - at.monotonicNowMs);
  return record({
    version: SCHEDULED_ACQUISITION_CLOCK_CONTRACT_VERSION,
    trust: "untrusted", authoritative: false,
    status: remainingMs === 0 ? "expired" : "available", reason: null,
    remainingMs, expired: remainingMs === 0,
  });
}
/**
 * UTC retry proposal must be based on a separately obtained COMPLETION sample,
 * not a cached start sample. This is arithmetic, never trusted provider timing
 * or authority to extend a grant or issue an HTTP/OAuth request.
 */
export function proposeScheduledAcquisitionRetryFromCompletion(input) {
  exact(input, RETRY_KEYS);
  const completion = validateScheduledAcquisitionClockObservation(input.completionObservation);
  const delaySeconds = input.delaySeconds;
  if (!Number.isSafeInteger(delaySeconds) || delaySeconds < 0 || delaySeconds > 604_800) invalid();
  const retryNotBeforeUnix = completion.utcNowUnix + delaySeconds;
  utc(retryNotBeforeUnix);
  return record({
    version: SCHEDULED_ACQUISITION_CLOCK_CONTRACT_VERSION,
    trust: "untrusted", authoritative: false, retryNotBeforeUnix,
    completionUtcUnix: completion.utcNowUnix,
  });
}
