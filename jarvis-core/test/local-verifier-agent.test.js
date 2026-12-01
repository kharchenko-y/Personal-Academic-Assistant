import test from "node:test";
import assert from "node:assert/strict";

import {
  LOCAL_VERIFIER_REQUEST_VERSION,
  getLocalVerifierOperationManifest,
  validateLocalVerifierRequest,
} from "../../scripts/agent/local-verifier-contract.mjs";
import {
  LocalVerifierOperationError,
  executeLocalVerifierRequest,
  normalizeWorldStateGateReport,
} from "../../scripts/agent/local-verifier-executor.mjs";

const issuedAt = "2026-09-04T17:00:00.000Z";
const expiresAt = "2026-09-04T17:04:00.000Z";
const nowMs = Date.parse("2026-09-04T17:01:00.000Z");

function request(overrides = {}) {
  return {
    version: LOCAL_VERIFIER_REQUEST_VERSION,
    requestId: "req-20260904-0001",
    operation: "verify_world_state",
    issuedAt,
    expiresAt,
    arguments: {},
    ...overrides,
  };
}

function worldStateReport(overrides = {}) {
  return {
    status: "verified",
    operationMode: "halt",
    allowNetwork: "false",
    externalWriteAuthorized: false,
    providerSecretsPresent: [],
    semanticMutation: false,
    commit: "a".repeat(40),
    platform: "win32",
    databaseFileName: "smoke-fallback.sqlite",
    database: {
      integrity: "ok",
      schemaVersion: 3,
      runs: 30,
      events: 343,
      checkpoints: 15,
      currentEntities: 298,
      projectionScopes: 15,
      scopeCommits: 22,
      staleProjectionScopes: 0,
      activeLocks: 0,
    },
    replay: {
      matched: true,
      digest: "b".repeat(64),
      schemaVersion: 3,
      networkUsed: false,
    },
    ...overrides,
  };
}

test("Level-3 manifest exposes only the bounded World State operation", () => {
  assert.deepEqual(getLocalVerifierOperationManifest(), {
    verify_world_state: {
      name: "verify_world_state",
      providerAccess: false,
      externalWriteAuthorized: false,
      networkAllowed: false,
      arguments: [],
    },
  });
});

test("Level-3 request contract accepts a canonical short-lived request", () => {
  const normalized = validateLocalVerifierRequest(request(), { nowMs });
  assert.equal(normalized.requestId, "req-20260904-0001");
  assert.equal(normalized.operation, "verify_world_state");
  assert.equal(normalized.issuedAt, issuedAt);
  assert.equal(normalized.expiresAt, expiresAt);
  assert.deepEqual(normalized.arguments, {});
  assert.equal(Object.isFrozen(normalized), true);
});

test("Level-3 request contract rejects authority expansion and malformed shapes", () => {
  assert.throws(
    () => validateLocalVerifierRequest({ ...request(), executable: "cmd.exe" }, { nowMs }),
    (error) => error?.code === "unexpected_request_shape",
  );
  assert.throws(
    () => validateLocalVerifierRequest(request({ operation: "run_shell" }), { nowMs }),
    (error) => error?.code === "operation_not_allowlisted",
  );
  assert.throws(
    () => validateLocalVerifierRequest(request({ arguments: { path: "C:\\private\\other.sqlite" } }), { nowMs }),
    (error) => error?.code === "unexpected_request_shape",
  );
});

test("Level-3 request contract rejects expired, future, and long-lived requests", () => {
  assert.throws(
    () => validateLocalVerifierRequest(request(), { nowMs: Date.parse("2026-09-04T17:05:00.000Z") }),
    (error) => error?.code === "request_expired",
  );
  assert.throws(
    () => validateLocalVerifierRequest(request(), { nowMs: Date.parse("2026-09-04T16:58:00.000Z") }),
    (error) => error?.code === "request_not_yet_valid",
  );
  assert.throws(
    () => validateLocalVerifierRequest(request({ expiresAt: "2026-09-04T17:06:00.000Z" }), { nowMs }),
    (error) => error?.code === "request_ttl_too_long",
  );
});

test("Level-3 World State evidence is minimized and safety-checked", () => {
  const evidence = normalizeWorldStateGateReport(worldStateReport());
  assert.deepEqual(evidence, {
    gate: "local_world_state_verify",
    commit: "a".repeat(40),
    platform: "win32",
    databaseFileName: "smoke-fallback.sqlite",
    database: {
      integrity: "ok",
      schemaVersion: 3,
      runs: 30,
      events: 343,
      checkpoints: 15,
      currentEntities: 298,
      projectionScopes: 15,
      scopeCommits: 22,
      staleProjectionScopes: 0,
      activeLocks: 0,
    },
    replay: {
      matched: true,
      digest: "b".repeat(64),
      schemaVersion: 3,
      networkUsed: false,
    },
    semanticMutation: false,
  });
  assert.equal(Object.isFrozen(evidence), true);
  assert.equal(Object.isFrozen(evidence.database), true);
});

test("Level-3 World State evidence rejects mutation, credentials, and unsafe replay", () => {
  assert.throws(
    () => normalizeWorldStateGateReport(worldStateReport({ semanticMutation: true })),
    (error) => error?.code === "operation_safety_boundary_failed",
  );
  assert.throws(
    () => normalizeWorldStateGateReport(worldStateReport({ providerSecretsPresent: ["GMAIL_ACCESS_TOKEN"] })),
    (error) => error?.code === "operation_safety_boundary_failed",
  );
  assert.throws(
    () => normalizeWorldStateGateReport(worldStateReport({ replay: { matched: false, digest: "b".repeat(64), schemaVersion: 3, networkUsed: false } })),
    (error) => error?.code === "operation_replay_failed",
  );
});

test("Level-3 executor returns bounded evidence without network/write authority", () => {
  const evidence = normalizeWorldStateGateReport(worldStateReport());
  const times = [Date.parse("2026-09-04T17:01:01.000Z"), Date.parse("2026-09-04T17:01:02.000Z")];
  const response = executeLocalVerifierRequest(request(), {
    nowMs,
    clock: () => times.shift(),
    runWorldState: () => evidence,
  });

  assert.equal(response.status, "verified");
  assert.equal(response.requestId, "req-20260904-0001");
  assert.equal(response.operation, "verify_world_state");
  assert.equal(response.externalWriteAuthorized, false);
  assert.equal(response.networkUsed, false);
  assert.equal(response.errorCode, null);
  assert.deepEqual(response.evidence, evidence);
  assert.equal(Object.isFrozen(response.evidence), true);
});

test("Level-3 executor converts operation failures to bounded fail-closed responses", () => {
  const times = [Date.parse("2026-09-04T17:01:01.000Z"), Date.parse("2026-09-04T17:01:02.000Z")];
  const response = executeLocalVerifierRequest(request(), {
    nowMs,
    clock: () => times.shift(),
    runWorldState: () => {
      throw new LocalVerifierOperationError("secret present", "provider_secret_present");
    },
  });

  assert.equal(response.status, "failed");
  assert.equal(response.evidence, null);
  assert.equal(response.errorCode, "provider_secret_present");
  assert.equal(response.externalWriteAuthorized, false);
  assert.equal(response.networkUsed, false);
});
