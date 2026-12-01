import assert from "node:assert/strict";
import test from "node:test";
import {
  SCHEDULED_ACQUISITION_CLOCK_CONTRACT_VERSION as VERSION,
  SCHEDULED_ACQUISITION_CLOCK_STATES,
  SCHEDULED_ACQUISITION_CLOCK_REASONS,
  ScheduledAcquisitionClockContractError,
  validateScheduledAcquisitionClockObservation as observe,
  assessScheduledAcquisitionClockTransition as transition,
  assessScheduledAcquisitionMonotonicDeadline as deadline,
  proposeScheduledAcquisitionRetryFromCompletion as retry,
} from "../src/academic/scheduled-acquisition-clock-contract.js";

const START = { runtimeEpoch: "epoch.1", utcNowUnix: 1_800_000_000, monotonicNowMs: 50_000 };
const obs = (o = {}) => ({ ...START, ...o });
const pair = (end, config = {}) => ({
  start: START, end: obs(end), driftToleranceMs: 1_000,
  maxTrustedElapsedMs: 60_000, continuityAttested: true, ...config,
});
const bad = (input, fn = observe) => assert.throws(() => fn(input),
  e => e instanceof ScheduledAcquisitionClockContractError
    && e.code === "scheduled_acquisition_clock_invalid"
    && !/Bearer|secret/.test(e.message));

test("versioned clock schemas and finite domains are frozen", () => {
  assert.equal(VERSION, "scheduled-acquisition-clock-contract-v1");
  assert.deepEqual(SCHEDULED_ACQUISITION_CLOCK_STATES, ["consistent", "clock_uncertain"]);
  assert.ok(SCHEDULED_ACQUISITION_CLOCK_REASONS.includes("wall_drift_exceeded"));
  assert.ok(Object.isFrozen(SCHEDULED_ACQUISITION_CLOCK_STATES));
  assert.ok(Object.isFrozen(SCHEDULED_ACQUISITION_CLOCK_REASONS));
});

test("observations are injected, closed and immutable, not sampled from ambient time", () => {
  const source = obs();
  const value = observe(source);
  assert.deepEqual(value, START);
  assert.equal(Object.isFrozen(value), true);
  assert.throws(() => { value.utcNowUnix = 99; }, TypeError);
  source.utcNowUnix = 4;
  assert.equal(value.utcNowUnix, 1_800_000_000);
});

test("identical time samples and same-second completion classify explicitly", () => {
  const equal = transition(pair({}));
  assert.equal(equal.status, "consistent");
  assert.equal(equal.elapsedMonotonicMs, 0);
  assert.equal(equal.elapsedWallMs, 0);
  assert.equal(equal.driftMs, 0);
  const sameSecond = transition(pair({ monotonicNowMs: 50_500 }, { driftToleranceMs: 500 }));
  assert.equal(sameSecond.status, "consistent");
  assert.equal(sameSecond.elapsedMonotonicMs, 500);
  assert.equal(sameSecond.elapsedWallMs, 0);
  assert.equal(sameSecond.trust, "untrusted");
  assert.equal(sameSecond.authoritative, false);
});

test("drift tolerance has inclusive exact boundary and ±1 ms rejection", () => {
  assert.equal(transition(pair({ monotonicNowMs: 50_999 },
    { driftToleranceMs: 999 })).status, "consistent");
  assert.equal(transition(pair({ monotonicNowMs: 51_000 },
    { driftToleranceMs: 999 })).reason, "wall_drift_exceeded");
  assert.equal(transition(pair({ monotonicNowMs: 50_999 },
    { driftToleranceMs: 1_000 })).status, "consistent");
  assert.equal(transition(pair({ monotonicNowMs: 51_001, utcNowUnix: START.utcNowUnix + 2 },
    { driftToleranceMs: 999 })).status, "consistent");
  assert.equal(transition(pair({ monotonicNowMs: 51_000, utcNowUnix: START.utcNowUnix + 2 },
    { driftToleranceMs: 999 })).reason, "wall_drift_exceeded");
});

test("explicit ±3600 second UTC jumps never silently rebase elapsed monotonic", () => {
  const forward = transition(pair({ utcNowUnix: START.utcNowUnix + 3600,
    monotonicNowMs: 51_000 }));
  const backward = transition(pair({ utcNowUnix: START.utcNowUnix - 3600,
    monotonicNowMs: 51_000 }));
  assert.equal(forward.status, "clock_uncertain");
  assert.equal(forward.reason, "wall_drift_exceeded");
  assert.equal(backward.status, "clock_uncertain");
  assert.equal(backward.reason, "wall_reversed");
});

test("reversed monotonic and epoch replacement are classified uncertain", () => {
  assert.equal(transition(pair({ monotonicNowMs: 49_999 })).reason, "monotonic_reversed");
  assert.equal(transition(pair({ runtimeEpoch: "epoch.2",
    utcNowUnix: START.utcNowUnix + 1 })).reason, "epoch_changed");
  assert.equal(transition(pair({ runtimeEpoch: "epoch.2",
    monotonicNowMs: 0 })).elapsedMonotonicMs, null);
});

test("large suspend-like elapsed and unproven continuity block compliance claims", () => {
  const long = transition(pair({ utcNowUnix: START.utcNowUnix + 4000,
    monotonicNowMs: START.monotonicNowMs + 4_000_000 }, {
      maxTrustedElapsedMs: 60000,
    }));
  assert.equal(long.reason, "elapsed_interval_untrusted");
  assert.equal(long.status, "clock_uncertain");
  assert.equal(transition(pair({ monotonicNowMs: 50_100 },
    { continuityAttested: false })).reason, "continuity_unattested");
  // Even continuityAttested=true is a caller statement, never a proof.
  assert.equal(transition(pair({ monotonicNowMs: 50_100 })).authoritative, false);
});

test("absolute monotonic deadline expires at exact equality, remains never negative", () => {
  const item = { observation: obs(), expectedRuntimeEpoch: "epoch.1",
    deadlineMonotonicMs: 50_000 };
  const same = deadline(item);
  assert.equal(same.status, "expired");
  assert.equal(same.remainingMs, 0);
  assert.equal(same.expired, true);
  const before = deadline({ ...item, deadlineMonotonicMs: 50_001 });
  assert.equal(before.status, "available");
  assert.equal(before.remainingMs, 1);
  const after = deadline({ ...item, deadlineMonotonicMs: 49_000 });
  assert.equal(after.remainingMs, 0);
  assert.equal(after.expired, true);
  assert.equal(Object.isFrozen(after), true);
});

test("epoch drift invalidates deadline instead of extending it", () => {
  const value = deadline({ observation: obs({ runtimeEpoch: "epoch.2", monotonicNowMs: 0 }),
    expectedRuntimeEpoch: "epoch.1", deadlineMonotonicMs: 50_000 });
  assert.equal(value.status, "clock_uncertain");
  assert.equal(value.reason, "epoch_changed");
  assert.equal(value.remainingMs, null);
  assert.equal(value.expired, null);
});

test("retry proposal uses newly supplied completion UTC, not stale start UTC", () => {
  const completion = obs({ utcNowUnix: START.utcNowUnix + 30, monotonicNowMs: 80_000 });
  const value = retry({ completionObservation: completion, delaySeconds: 120 });
  assert.equal(value.retryNotBeforeUnix, START.utcNowUnix + 150);
  assert.notEqual(value.retryNotBeforeUnix, START.utcNowUnix + 120);
  assert.equal(value.completionUtcUnix, completion.utcNowUnix);
  assert.equal(value.trust, "untrusted");
  assert.equal(value.authoritative, false);
  assert.equal(retry({ completionObservation: completion, delaySeconds: 0 }).retryNotBeforeUnix,
    completion.utcNowUnix);
});

test("malformed observation inputs, negative/infinite and secret-like epochs rejected", () => {
  for (const value of [
    null, [], new Date(), {}, { ...START, unexpected: true },
    obs({ runtimeEpoch: "Bearer secret" }), obs({ runtimeEpoch: "" }),
    obs({ runtimeEpoch: "a".repeat(161) }),
    obs({ utcNowUnix: -1 }), obs({ utcNowUnix: NaN }),
    obs({ utcNowUnix: Infinity }), obs({ utcNowUnix: 1.5 }),
    obs({ utcNowUnix: Number.MAX_SAFE_INTEGER }),
    obs({ monotonicNowMs: -1 }), obs({ monotonicNowMs: NaN }),
    obs({ monotonicNowMs: Infinity }),
    obs({ monotonicNowMs: "50_000" }),
  ]) bad(value);
});

test("invalid tolerance, elapsed limits and fields fail closed", () => {
  for (const override of [
    { driftToleranceMs: -1 }, { driftToleranceMs: Infinity },
    { driftToleranceMs: 60001 }, { driftToleranceMs: 2.1 },
    { maxTrustedElapsedMs: 0 }, { maxTrustedElapsedMs: Infinity },
    { maxTrustedElapsedMs: 86_400_001 },
    { continuityAttested: "true" },
    { secret: true },
  ]) bad({ ...pair({}), ...override }, transition);
});

test("deadline and retry reject malformed inputs without relaxing UTC/epoch separation", () => {
  for (const value of [
    { observation: START, expectedRuntimeEpoch: "", deadlineMonotonicMs: 12 },
    { observation: START, expectedRuntimeEpoch: "epoch.1", deadlineMonotonicMs: -1 },
    { observation: START, expectedRuntimeEpoch: "epoch.1", deadlineMonotonicMs: NaN },
    { observation: START, expectedRuntimeEpoch: "epoch.1", deadlineMonotonicMs: 50, extra: true },
  ]) bad(value, deadline);
  for (const value of [
    { completionObservation: START, delaySeconds: -1 },
    { completionObservation: START, delaySeconds: Infinity },
    { completionObservation: START, delaySeconds: 604801 },
    { completionObservation: START, delaySeconds: 0.5 },
    { completionObservation: START, delaySeconds: 100, providerSecret: "secret" },
  ]) bad(value, retry);
});
