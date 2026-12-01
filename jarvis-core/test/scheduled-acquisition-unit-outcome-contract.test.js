import assert from "node:assert/strict";
import test from "node:test";
import {
  SCHEDULED_ACQUISITION_UNIT_OUTCOME_CONTRACT_VERSION as VERSION,
  SCHEDULED_ACQUISITION_UNIT_DISPOSITIONS,
  SCHEDULED_ACQUISITION_UNIT_DISPATCH_STATES,
  SCHEDULED_ACQUISITION_UNIT_CONTACT_STATES,
  SCHEDULED_ACQUISITION_UNIT_PUBLICATION_STATES,
  SCHEDULED_ACQUISITION_CYCLE_STATES,
  SCHEDULED_ACQUISITION_UNIT_ERROR_CODES,
  ScheduledAcquisitionUnitOutcomeContractError,
  validateUntrustedScheduledAcquisitionUnitOutcomes as validate,
} from "../src/academic/scheduled-acquisition-unit-outcome-contract.js";
import { SCHEDULED_ACQUISITION_UNIT_ORDER } from "../src/academic/scheduled-acquisition-grant.js";

const A = Object.freeze({ replayDigest: "a".repeat(64), durableFingerprint: "b".repeat(64) });
const B = Object.freeze({ replayDigest: "c".repeat(64), durableFingerprint: "d".repeat(64) });
const REF = "sha256:" + "e".repeat(64);
const REF2 = "sha256:" + "f".repeat(64);
function completed(unitId = "calendar:grouped", override = {}) {
  return {
    unitId, disposition: "completed", dispatch: "dispatched",
    providerContact: "attempted", publication: "verified_published",
    errorCode: null, retryNotBeforeUnix: null, httpAttempts: 1, oauthAttempts: 0,
    evidenceRefs: [REF], initialStateBinding: A, finalStateBinding: B, ...override,
  };
}
function notExecuted(unitId = "gmail:health_receipts", override = {}) {
  return {
    unitId, disposition: "selected_not_executed", dispatch: "not_dispatched",
    providerContact: "unknown", publication: "unknown",
    errorCode: null, retryNotBeforeUnix: null, httpAttempts: null, oauthAttempts: null,
    evidenceRefs: [], initialStateBinding: A, finalStateBinding: null, ...override,
  };
}
function failure(unitId = "calendar:grouped", override = {}) {
  return {
    ...notExecuted(unitId), disposition: "failed", dispatch: "dispatched",
    providerContact: "attempted", publication: "not_published_attested",
    errorCode: "authentication_required", retryNotBeforeUnix: 1_800_000_120,
    httpAttempts: 1, oauthAttempts: 0, ...override,
  };
}
function run(units = [completed()], options = {}) {
  return {
    version: VERSION, runId: "acq2c.synthetic.run", runtimeEpoch: "epoch.synthetic",
    installationId: "installation.synthetic", databaseIdentity: "database.synthetic",
    grantRef: "sgrant." + "1".repeat(32),
    accounts: { moodle: "synthetic.moodle", calendar: "synthetic.calendar", gmail: "synthetic.gmail" },
    codeIdentity: "code.synthetic", configIdentity: "config.synthetic",
    policyIdentity: "scheduled-acquisition-policy-v1",
    candidatePlanDigest: "2".repeat(64), effectivePlanDigest: "3".repeat(64),
    initialStateBinding: A, finalStateBinding: B,
    cycleStatus: "completed",
    selectedUnits: units.map(u => u.unitId), units,
    ...options,
  };
}
const bad = (input) => assert.throws(() => validate(input),
  error => error instanceof ScheduledAcquisitionUnitOutcomeContractError &&
    error.code === "scheduled_acquisition_unit_outcome_invalid" &&
    !/secret|Bearer|@/.test(error.message));

test("exports closed finite versioned dimensions", () => {
  assert.equal(VERSION, "scheduled-acquisition-unit-outcome-contract-v1");
  for (const domain of [
    SCHEDULED_ACQUISITION_UNIT_DISPOSITIONS, SCHEDULED_ACQUISITION_UNIT_DISPATCH_STATES,
    SCHEDULED_ACQUISITION_UNIT_CONTACT_STATES, SCHEDULED_ACQUISITION_UNIT_PUBLICATION_STATES,
    SCHEDULED_ACQUISITION_CYCLE_STATES, SCHEDULED_ACQUISITION_UNIT_ERROR_CODES,
  ]) {
    assert.equal(Object.isFrozen(domain), true);
    assert.equal(new Set(domain).size, domain.length);
  }
});

test("all-success is deeply immutable, canonical, and never a trusted proof", () => {
  const source = run([completed("calendar:grouped"), completed("moodle:courses"),
    completed("moodle:capabilities")]);
  source.units[0].evidenceRefs = [REF2, REF];
  const value = validate(source);
  assert.deepEqual(value.selectedUnits,
    SCHEDULED_ACQUISITION_UNIT_ORDER.filter(id => source.selectedUnits.includes(id)));
  assert.deepEqual(value.units.map(u => u.unitId), value.selectedUnits);
  assert.deepEqual(value.units[2].evidenceRefs, [REF, REF2]);
  assert.equal(value.trust, "untrusted");
  assert.equal(value.authoritative, false);
  assert.equal(Object.hasOwn(value, "successorProof"), false);
  for (const nested of [value, value.accounts, value.units, value.units[0],
    value.units[0].evidenceRefs, value.units[0].initialStateBinding, value.initialStateBinding,
    value.finalStateBinding, value.selectedUnits]) assert.equal(Object.isFrozen(nested), true);
  assert.throws(() => value.units[0].evidenceRefs.push(REF2), TypeError);
  assert.throws(() => { value.accounts.moodle = "foreign"; }, TypeError);
  source.accounts.moodle = "changed.outside";
  assert.equal(value.accounts.moodle, "synthetic.moodle");
});

test("success -> authentication failure -> selected never executed stays distinct", () => {
  const units = [notExecuted("calendar:grouped"), failure("moodle:courses"),
    completed("moodle:capabilities")];
  const value = validate(run(units, { cycleStatus: "stopped", finalStateBinding: B }));
  assert.deepEqual(value.units.map(u => u.disposition),
    ["completed", "failed", "selected_not_executed"]);
  assert.equal(value.units[0].publication, "verified_published");
  assert.equal(value.units[1].errorCode, "authentication_required");
  assert.equal(value.units[2].errorCode, null);
  assert.equal(value.units[2].httpAttempts, null);
  assert.equal(value.cycleStatus, "stopped");
});

test("partial Moodle and grouped Calendar are independent units without fabricated sibling scopes", () => {
  const value = validate(run([completed("moodle:submissions"), completed("calendar:grouped")]));
  assert.deepEqual(value.selectedUnits, ["moodle:submissions", "calendar:grouped"]);
  assert.equal(value.units.length, 2);
  assert.equal(value.selectedUnits.includes("moodle:courses"), false);
  assert.equal(value.units[1].unitId, "calendar:grouped");
  // Pure validation is not dependency authorization or a claim that both
  // grouped Calendar component scopes were independently refreshed.
  assert.equal(value.authoritative, false);
});

test("per-unit initial state may evolve across a partial published successor", () => {
  const units = [completed("moodle:capabilities"), failure("moodle:courses", {
    initialStateBinding: B, providerContact: "zero_attested",
    httpAttempts: 0, oauthAttempts: 0, errorCode: "transient_failure",
  }), notExecuted("calendar:grouped", { initialStateBinding: B })];
  const result = validate(run(units, {
    cycleStatus: "stopped", finalStateBinding: null,
  }));
  assert.deepEqual(result.units[1].initialStateBinding, B);
  assert.deepEqual(result.units[2].initialStateBinding, B);
  assert.deepEqual(result.initialStateBinding, A);
  assert.equal(result.authoritative, false);
  // Only a future trusted producer can authenticate the A -> B chain.
});

test("failed before HTTP with explicitly claimed zero still remains untrusted", () => {
  const f = failure("calendar:grouped", {
    providerContact: "zero_attested", httpAttempts: 0, oauthAttempts: 0,
    errorCode: "transient_failure",
  });
  const out = validate(run([f], { cycleStatus: "stopped", finalStateBinding: null }));
  assert.equal(out.units[0].providerContact, "zero_attested");
  assert.equal(out.units[0].httpAttempts, 0);
  assert.equal(out.trust, "untrusted");
  bad(run([{ ...f, httpAttempts: null }], { cycleStatus: "stopped" }));
  bad(run([{ ...f, httpAttempts: 1 }], { cycleStatus: "stopped" }));
});

test("P2: unknown contact preserves independently nullable HTTP/OAuth counters", () => {
  // A partial known-zero observation never becomes a fabricated second zero.
  // The still-unknown contact/publication on a dispatched unit requires recovery.
  for (const [httpAttempts, oauthAttempts] of [
    [0, null], [null, 0], [null, null], [0, 0],
  ]) {
    const unit = failure("calendar:grouped", {
      disposition: "uncertain", providerContact: "unknown", publication: "unknown",
      errorCode: "provider_contact_uncertain", retryNotBeforeUnix: null,
      httpAttempts, oauthAttempts,
    });
    const value = validate(run([unit], {
      cycleStatus: "recovery_required", finalStateBinding: null,
    }));
    assert.equal(value.units[0].httpAttempts, httpAttempts);
    assert.equal(value.units[0].oauthAttempts, oauthAttempts);
    assert.equal(value.units[0].disposition, "uncertain");
    assert.equal(value.trust, "untrusted");
    assert.equal(value.authoritative, false);
    assert.equal(Object.hasOwn(value, "reservedBudget"), false);
  }
});

test("P2: never-dispatched unit retains independent zero/null measurements without inventing an attempt", () => {
  for (const [httpAttempts, oauthAttempts] of [[0, null], [null, 0]]) {
    const later = notExecuted("gmail:health_receipts", { httpAttempts, oauthAttempts });
    const result = validate(run([failure("calendar:grouped"), later], {
      cycleStatus: "stopped", finalStateBinding: null,
    }));
    assert.equal(result.units[1].disposition, "selected_not_executed");
    assert.equal(result.units[1].dispatch, "not_dispatched");
    assert.equal(result.units[1].providerContact, "unknown");
    assert.equal(result.units[1].httpAttempts, httpAttempts);
    assert.equal(result.units[1].oauthAttempts, oauthAttempts);
    assert.equal(result.units[1].errorCode, null);
  }
});

test("P2: a positive independently reported HTTP or OAuth count rejects unknown contact", () => {
  for (const [httpAttempts, oauthAttempts] of [
    [1, null], [null, 1], [1, 0], [0, 1],
  ]) {
    const uncertain = failure("calendar:grouped", {
      disposition: "uncertain", providerContact: "unknown",
      publication: "unknown", errorCode: "provider_contact_uncertain",
      retryNotBeforeUnix: null, httpAttempts, oauthAttempts,
    });
    // Even a recovery-required cycle cannot override contradictory counters.
    bad(run([uncertain], { cycleStatus: "recovery_required", finalStateBinding: null }));
    bad(run([notExecuted("gmail:health_receipts", {
      httpAttempts, oauthAttempts,
    })], { cycleStatus: "recovery_required", finalStateBinding: null }));
  }
});

test("P1: a safely failed response must explicitly claim non-publication and known contact", () => {
  const safe = failure("calendar:grouped", {
    errorCode: "transient_failure", publication: "not_published_attested",
  });
  const value = validate(run([safe], { cycleStatus: "stopped", finalStateBinding: null }));
  assert.equal(value.units[0].disposition, "failed");
  assert.equal(value.units[0].publication, "not_published_attested");
  assert.equal(value.authoritative, false); // caller claim is never a proof

  // A provider response cannot be promoted into verified publication.
  bad(run([completed("calendar:grouped", { publication: "unknown" })]));
  bad(run([completed("calendar:grouped", { evidenceRefs: [] })]));
  bad(run([completed("calendar:grouped", { finalStateBinding: A })]));
});

test("P1: unknown dispatched contact or publication cannot be laundered into safe stopped", () => {
  for (const overrides of [
    { publication: "unknown", errorCode: "publication_uncertain" },
    { providerContact: "unknown", httpAttempts: null, oauthAttempts: null,
      errorCode: "provider_contact_uncertain" },
    { dispatch: "unknown", providerContact: "unknown", httpAttempts: null,
      oauthAttempts: null, errorCode: "provider_contact_uncertain" },
    { publication: "not_published_attested", errorCode: "publication_uncertain" },
    { publication: "not_published_attested", errorCode: "provider_contact_uncertain" },
    { publication: "not_published_attested", errorCode: "recovery_required" },
    { publication: "not_published_attested", errorCode: "clock_uncertain" },
  ]) {
    const purportedSafe = failure("calendar:grouped", overrides);
    bad(run([purportedSafe], { cycleStatus: "stopped", finalStateBinding: null }));
    bad(run([purportedSafe], { cycleStatus: "recovery_required", finalStateBinding: null }));
  }
});

test("P1: ambiguous dispatched contact or publication is uncertain and requires cycle recovery", () => {
  for (const overrides of [
    { publication: "unknown", errorCode: "publication_uncertain" },
    { providerContact: "unknown", httpAttempts: null, oauthAttempts: null,
      publication: "not_published_attested", errorCode: "provider_contact_uncertain" },
    { dispatch: "unknown", providerContact: "unknown", httpAttempts: null,
      oauthAttempts: null, publication: "unknown", errorCode: "provider_contact_uncertain" },
  ]) {
    const unresolved = failure("calendar:grouped", {
      disposition: "uncertain", retryNotBeforeUnix: null, ...overrides,
    });
    const value = validate(run([unresolved], {
      cycleStatus: "recovery_required", finalStateBinding: null,
    }));
    assert.equal(value.units[0].disposition, "uncertain");
    assert.equal(value.units[0].retryNotBeforeUnix, null);
    assert.equal(value.cycleStatus, "recovery_required");
    assert.equal(value.authoritative, false);
    bad(run([unresolved], { cycleStatus: "stopped", finalStateBinding: null }));
    // No automatic retry-after is accepted while recovery state is unresolved.
    bad(run([{ ...unresolved, retryNotBeforeUnix: 1_800_000_500 }], {
      cycleStatus: "recovery_required", finalStateBinding: null,
    }));
  }
});

test("P1: a prior completed unit survives later ambiguous publication without unsafe stop", () => {
  const units = [
    completed("moodle:capabilities"),
    failure("calendar:grouped", {
      disposition: "uncertain", publication: "unknown", errorCode: "publication_uncertain",
      retryNotBeforeUnix: null,
    }),
    notExecuted("gmail:health_receipts"),
  ];
  const value = validate(run(units, { cycleStatus: "recovery_required", finalStateBinding: null }));
  assert.deepEqual(value.units.map(u => u.disposition),
    ["completed", "uncertain", "selected_not_executed"]);
  assert.equal(value.units[0].publication, "verified_published");
  assert.equal(value.units[2].errorCode, null);
  bad(run(units, { cycleStatus: "stopped", finalStateBinding: null }));
});

test("publication before journal confirmation may remain uncertain while earlier unit succeeds", () => {
  const units = [completed("moodle:capabilities"), notExecuted("gmail:health_receipts"),
    failure("calendar:grouped", {
      disposition: "uncertain", publication: "unknown",
      errorCode: "publication_uncertain", providerContact: "unknown",
      retryNotBeforeUnix: null, httpAttempts: null, oauthAttempts: null,
    })];
  const out = validate(run(units, { cycleStatus: "recovery_required", finalStateBinding: null }));
  assert.deepEqual(out.units.map(u => u.disposition),
    ["completed", "uncertain", "selected_not_executed"]);
  bad(run(units, { cycleStatus: "stopped" }));
  bad(run(units, { cycleStatus: "completed" }));
});

test("blocked before dispatch does not rewrite other completed units", () => {
  const blocked = notExecuted("gmail:health_receipts", {
    disposition: "blocked_pre_dispatch", errorCode: "grant_revoked",
    providerContact: "zero_attested", httpAttempts: 0, oauthAttempts: 0,
    publication: "not_published_attested",
  });
  const out = validate(run([completed("calendar:grouped"), blocked], {
    cycleStatus: "stopped", finalStateBinding: null,
  }));
  assert.equal(out.units[0].disposition, "completed");
  assert.equal(out.units[1].dispatch, "not_dispatched");
});

test("missing, duplicated, foreign, reordered selected/outcome units are refused", () => {
  bad(run([completed("foreign:unit")]));
  const original = run([completed("calendar:grouped"), completed("moodle:courses")]);
  bad({ ...original, selectedUnits: ["calendar:grouped", "calendar:grouped"] });
  bad({ ...original, selectedUnits: ["calendar:grouped"] });
  bad({ ...original, selectedUnits: ["moodle:courses", "gmail:health_receipts"] });
  bad({ ...original, units: [original.units[0], original.units[0]] });
  bad({ ...original, selectedUnits: [] });
  bad({ ...original, units: [] });
});

test("closed shape and identity / digest / binding validation fail closed", () => {
  const base = run();
  for (const obj of [null, [], new Date(), "", 5, { ...base, version: "v2" },
    { ...base, unapprovedProof: true },
    { ...base, runId: "Bearer private-token" },
    { ...base, runtimeEpoch: "" },
    { ...base, grantRef: "sgrant.foreign" },
    { ...base, installationId: "x".repeat(161) },
    { ...base, effectivePlanDigest: "not-a-digest" },
    { ...base, accounts: { ...base.accounts, password: "secret" } },
    { ...base, accounts: { ...base.accounts, gmail: "a@b" } },
    { ...base, initialStateBinding: { ...A, injected: true } },
    { ...base, units: [{ ...base.units[0], unexpected: "secret" }] },
    { ...base, units: [{ ...base.units[0], initialStateBinding: { ...A, replayDigest: "invalid" } }] },
  ]) bad(obj);
});

test("attempt/contact/publication independent contradictions are rejected", () => {
  const overrides = [
    { dispatch: "not_dispatched", httpAttempts: 1 },
    { dispatch: "not_dispatched", providerContact: "attempted" },
    { dispatch: "unknown", publication: "verified_published" },
    { providerContact: "zero_attested", httpAttempts: 0, oauthAttempts: 0 },
    { providerContact: "attempted", httpAttempts: 0, oauthAttempts: 0 },
    { publication: "not_published_attested" },
    { finalStateBinding: null },
    { errorCode: "authentication_required" },
    { retryNotBeforeUnix: 1 },
  ];
  for (const o of overrides) bad(run([completed("calendar:grouped", o)]));
  bad(run([notExecuted("calendar:grouped", {
    providerContact: "attempted", httpAttempts: 1,
  })], { cycleStatus: "stopped" }));
  bad(run([failure("calendar:grouped", {
    dispatch: "not_dispatched", providerContact: "zero_attested",
    httpAttempts: 0, oauthAttempts: 0,
  })], { cycleStatus: "stopped" }));
});

test("closed error code, bounded retry/counters/evidence and zero capacity", () => {
  const failures = [
    { errorCode: "Bearer secret" }, { errorCode: "unauthorized_new_reason" },
    { retryNotBeforeUnix: -1 }, { retryNotBeforeUnix: Number.MAX_SAFE_INTEGER + 1 },
    { httpAttempts: -1 }, { oauthAttempts: Infinity }, { httpAttempts: NaN },
    { httpAttempts: 1_000_001 }, { evidenceRefs: Array(17).fill(REF) },
    { evidenceRefs: [REF, REF] }, { evidenceRefs: ["https://example.org/private"] },
    { evidenceRefs: ["sha256:" + "Z".repeat(64)] },
  ];
  for (const o of failures) bad(run([failure("calendar:grouped", o)], {
    cycleStatus: "stopped",
  }));
});
