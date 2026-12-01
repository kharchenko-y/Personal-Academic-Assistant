import assert from "node:assert/strict";
import test from "node:test";

import {
  createScheduledAcquisitionGrant,
  evaluateScheduledAcquisitionGrant,
  scheduledAcquisitionUnitDescriptor,
  SCHEDULED_ACQUISITION_POLICY_VERSION,
  SCHEDULED_ACQUISITION_UNIT_ORDER,
  validateScheduledAcquisitionGrant,
} from "../src/academic/scheduled-acquisition-grant.js";

const NOW = 1_800_000_000;

function makeGrant(overrides = {}) {
  const admittedUnits = overrides.admittedUnits || [...SCHEDULED_ACQUISITION_UNIT_ORDER];
  const descriptors = admittedUnits.map((unitId) => scheduledAcquisitionUnitDescriptor(unitId));
  const allowedDependencyIds = [...new Set(descriptors.flatMap((entry) => entry.dependencies))];
  const unitBudgets = Object.fromEntries(admittedUnits.map((unitId) => [unitId, {
    attemptLimit: 8,
    httpAttemptLimit: 3,
    oauthAttemptLimit: 1,
    runtimeMsLimit: 10_000,
  }]));
  return createScheduledAcquisitionGrant({
    installationId: "install.local",
    databaseIdentity: "db.production",
    accounts: {
      moodle: "emokymai.vu.lt",
      calendar: "calendar.primary",
      gmail: "gmail.0123456789abcdef01234567",
    },
    admittedUnits,
    allowedOperationIds: [...new Set(descriptors.map((entry) => entry.operationId))],
    allowedQueryIds: [...new Set(descriptors.map((entry) => entry.queryId))],
    allowedDependencyIds,
    codeIdentity: "code.sha.synthetic",
    configIdentity: "config.synthetic.v1",
    policyIdentity: SCHEDULED_ACQUISITION_POLICY_VERSION,
    refreshMode: "on_nonfresh",
    activeFromUnix: NOW - 60,
    expiresAtUnix: NOW + 86_400,
    paused: false,
    revoked: false,
    unitBudgets,
    rollingBudget: {
      windowSeconds: 86_400,
      attemptLimit: 100,
      httpAttemptLimit: 300,
      oauthAttemptLimit: 100,
      runtimeMsLimit: 1_000_000,
    },
    journalPolicy: {
      maxBytes: 1_048_576,
      maxRuns: 128,
      maxNoopReceipts: 32,
    },
    ...overrides,
  });
}

function evaluate(grant, overrides = {}) {
  return evaluateScheduledAcquisitionGrant({
    grant,
    nowUnix: NOW,
    installationId: "install.local",
    databaseIdentity: "db.production",
    accounts: grant.accounts,
    codeIdentity: "code.sha.synthetic",
    configIdentity: "config.synthetic.v1",
    policyIdentity: SCHEDULED_ACQUISITION_POLICY_VERSION,
    ...overrides,
  });
}

test("recurring grant is closed, content-bound and contains no boolean approval shortcut", () => {
  const grant = makeGrant();
  assert.match(grant.grantRef, /^sgrant\.[a-f0-9]{32}$/);
  assert.equal(grant.refreshMode, "on_nonfresh");
  assert.equal("approved" in grant, false);
  assert.deepEqual(validateScheduledAcquisitionGrant(grant), grant);

  assert.throws(
    () => createScheduledAcquisitionGrant({ ...grant, grantRef: undefined, version: undefined, approved: true }),
    (error) => error.code === "scheduled_acquisition_grant_invalid",
  );
});

test("unknown authority-bearing fields and widened refresh mode fail closed", () => {
  const grant = makeGrant();
  const { version, grantRef, ...core } = grant;
  assert.throws(
    () => createScheduledAcquisitionGrant({ ...core, providerWriteAuthorized: true }),
    (error) => error.code === "scheduled_acquisition_grant_invalid",
  );
  assert.throws(
    () => createScheduledAcquisitionGrant({ ...core, refreshMode: "pre_expiry" }),
    (error) => error.code === "scheduled_acquisition_grant_invalid",
  );
});

test("tampering any bound grant content invalidates its stable reference", () => {
  const grant = makeGrant();
  const tampered = structuredClone(grant);
  tampered.expiresAtUnix += 1;
  assert.throws(
    () => validateScheduledAcquisitionGrant(tampered),
    (error) => error.code === "scheduled_acquisition_grant_mismatch",
  );
});

test("grant missing operation/query/dependency authority fails structurally", () => {
  const unitId = "moodle:announcements";
  const descriptor = scheduledAcquisitionUnitDescriptor(unitId);
  const base = {
    admittedUnits: [unitId],
    allowedOperationIds: [descriptor.operationId],
    allowedQueryIds: [descriptor.queryId],
    allowedDependencyIds: descriptor.dependencies,
  };
  assert.doesNotThrow(() => makeGrant(base));
  assert.throws(() => makeGrant({ ...base, allowedDependencyIds: [] }));
  assert.throws(() => makeGrant({ ...base, allowedOperationIds: [] }));
  assert.throws(() => makeGrant({ ...base, allowedQueryIds: [] }));
});

test("active grant evaluates active only inside exact time and identity bindings", () => {
  const grant = makeGrant();
  assert.equal(evaluate(grant).status, "active");
  assert.equal(evaluate(grant, { nowUnix: grant.activeFromUnix - 1 }).status, "not_yet_active");
  assert.equal(evaluate(grant, { nowUnix: grant.expiresAtUnix }).status, "expired");
  assert.equal(evaluate(grant, { databaseIdentity: "db.other" }).status, "identity_mismatch");
  assert.equal(evaluate(grant, { configIdentity: "config.other" }).status, "identity_mismatch");
});

test("paused and revoked grants remain distinct authority blocks", () => {
  const paused = makeGrant({ paused: true });
  const revoked = makeGrant({ revoked: true });
  assert.equal(evaluate(paused).status, "paused");
  assert.equal(evaluate(revoked).status, "revoked");
});

test("account and policy mismatches block recurring authority without credentials", () => {
  const grant = makeGrant();
  assert.equal(evaluate(grant, {
    accounts: { ...grant.accounts, gmail: "gmail.ffffffffffffffffffffffff" },
  }).status, "identity_mismatch");
  assert.equal(evaluate(grant, { policyIdentity: "scheduled-acquisition-policy-v2" }).status, "identity_mismatch");
});

test("unit request budgets remain finite and journal retention is bounded", () => {
  const grant = makeGrant();
  for (const budget of Object.values(grant.unitBudgets)) {
    assert.ok(budget.attemptLimit > 0);
    assert.ok(budget.httpAttemptLimit >= 0);
    assert.ok(budget.oauthAttemptLimit >= 0);
    assert.ok(budget.runtimeMsLimit > 0);
  }
  assert.ok(grant.rollingBudget.windowSeconds > 0);
  assert.ok(grant.journalPolicy.maxRuns <= 4_096);
  assert.ok(grant.journalPolicy.maxNoopReceipts <= 1_024);
});
