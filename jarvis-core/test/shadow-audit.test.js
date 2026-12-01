import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { writeAcademicShadowRunAudit, ShadowAuditError } from "../src/academic/shadow-audit.js";

function record(overrides = {}) {
  return {
    version: "shadow-run-record-v1",
    shadowRunId: "shadow-123",
    startedAtUnix: 100,
    finishedAtUnix: 110,
    durationSeconds: 10,
    status: "shadow_valid",
    semanticChanged: true,
    worldStateChanged: true,
    before: {
      semanticFingerprint: "semantic-a",
      evidenceFingerprint: "evidence-a",
      worldStateDigest: "world-a",
      replayMatched: true,
    },
    after: {
      semanticFingerprint: "semantic-b",
      evidenceFingerprint: "evidence-b",
      worldStateDigest: "world-b",
      replayMatched: true,
    },
    sourceOutcomes: [{
      planRevision: 1,
      source: "assignments",
      scope: "active_assignments",
      requiredForWorkload: true,
      plannedDecision: "refresh",
      status: "verified",
      runId: "run-1",
      errorCode: null,
      stats: { inserted: 2, duplicates: 33, changed: 1, restored: 0, removed: 0 },
      replannedAfter: true,
      providerBody: "must never be copied",
    }],
    changes: {
      version: "shadow-change-summary-v1",
      summary: { materialChanges: 2 },
      sources: [],
    },
    evaluation: { version: "shadow-evaluator-v1", hardPass: true },
    delivery: { policy: "shadow-delivery-v1", decision: "candidate", externalWriteAuthorized: false },
    summary: { verified: 1, materialChanges: 2 },
    consistencyFindings: [],
    ...overrides,
  };
}

test("writes one atomic safe audit artifact beside the database", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-shadow-audit-"));
  try {
    const dbPath = path.join(dir, "world.sqlite");
    const result = writeAcademicShadowRunAudit({ dbPath, record: record() });
    assert.equal(result.persisted, true);
    assert.equal(result.created, true);
    assert.equal(result.relativePath, "shadow-runs/shadow-123.json");

    const file = path.join(dir, result.relativePath);
    const payload = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(payload.version, "shadow-run-audit-v1");
    assert.equal(payload.shadowRunId, "shadow-123");
    assert.equal(payload.record.sourceOutcomes[0].runId, "run-1");
    assert.equal(payload.record.sourceOutcomes[0].providerBody, undefined);
    assert.equal(JSON.stringify(payload).includes("must never be copied"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writing the identical record is idempotent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-shadow-audit-"));
  try {
    const dbPath = path.join(dir, "world.sqlite");
    const first = writeAcademicShadowRunAudit({ dbPath, record: record() });
    const second = writeAcademicShadowRunAudit({ dbPath, record: record() });
    assert.equal(first.auditFingerprint, second.auditFingerprint);
    assert.equal(second.created, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("same shadow id with different content fails closed instead of overwriting audit history", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-shadow-audit-"));
  try {
    const dbPath = path.join(dir, "world.sqlite");
    writeAcademicShadowRunAudit({ dbPath, record: record() });
    assert.throws(() => writeAcademicShadowRunAudit({
      dbPath,
      record: record({ status: "evaluation_failed" }),
    }), (error) => {
      assert.equal(error instanceof ShadowAuditError, true);
      assert.equal(error.code, "shadow_audit_conflict");
      return true;
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unsafe shadow ids are rejected before touching the filesystem", () => {
  assert.throws(() => writeAcademicShadowRunAudit({
    dbPath: "./data/world.sqlite",
    record: record({ shadowRunId: "../escape" }),
  }), (error) => {
    assert.equal(error instanceof ShadowAuditError, true);
    assert.equal(error.code, "invalid_shadow_audit_id");
    return true;
  });
});
