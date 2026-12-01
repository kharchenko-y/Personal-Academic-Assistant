import fs from "node:fs";
import path from "node:path";
import { canonicalJson, sha256 } from "../canonical.js";

const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function writeAcademicShadowRunAudit({
  dbPath,
  record,
  outputRoot = null,
} = {}) {
  if (!dbPath || typeof dbPath !== "string") throw new TypeError("dbPath is required");
  if (!record || typeof record !== "object") throw new TypeError("shadow record is required");
  if (!record.shadowRunId || typeof record.shadowRunId !== "string" || !SAFE_ID_RE.test(record.shadowRunId)) {
    throw new ShadowAuditError("shadowRunId is invalid for an audit filename", "invalid_shadow_audit_id");
  }

  const root = outputRoot || path.join(path.dirname(dbPath), "shadow-runs");
  fs.mkdirSync(root, { recursive: true });
  const safeRecord = buildSafeAuditRecord(record);
  const auditFingerprint = sha256(canonicalJson(safeRecord));
  const payload = Object.freeze({
    version: "shadow-run-audit-v1",
    shadowRunId: record.shadowRunId,
    finishedAtUnix: record.finishedAtUnix,
    auditFingerprint,
    record: safeRecord,
  });
  const finalPath = path.join(root, `${record.shadowRunId}.json`);
  const relativePath = path.join("shadow-runs", `${record.shadowRunId}.json`).replace(/\\/g, "/");

  if (fs.existsSync(finalPath)) {
    const existing = readAudit(finalPath);
    if (existing?.auditFingerprint !== auditFingerprint) {
      throw new ShadowAuditError("Existing shadow audit file conflicts with this run record", "shadow_audit_conflict");
    }
    return Object.freeze({
      version: payload.version,
      persisted: true,
      created: false,
      relativePath,
      auditFingerprint,
    });
  }

  const tempPath = `${finalPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    fs.renameSync(tempPath, finalPath);
  } catch (error) {
    try { fs.rmSync(tempPath, { force: true }); } catch {}
    throw new ShadowAuditError("Could not persist shadow run audit", "shadow_audit_write_failed", error);
  }

  return Object.freeze({
    version: payload.version,
    persisted: true,
    created: true,
    relativePath,
    auditFingerprint,
  });
}

export class ShadowAuditError extends Error {
  constructor(message, code = "shadow_audit_error", cause) {
    super(message, { cause });
    this.name = "ShadowAuditError";
    this.code = code;
  }
}

function buildSafeAuditRecord(record) {
  return Object.freeze({
    version: record.version || null,
    shadowRunId: record.shadowRunId,
    startedAtUnix: integerOrNull(record.startedAtUnix),
    finishedAtUnix: integerOrNull(record.finishedAtUnix),
    durationSeconds: integerOrNull(record.durationSeconds),
    status: stringOrNull(record.status),
    semanticChanged: record.semanticChanged === true,
    worldStateChanged: record.worldStateChanged === true,
    before: evidenceRef(record.before),
    after: evidenceRef(record.after),
    sourceOutcomes: Object.freeze((record.sourceOutcomes || []).map((item) => Object.freeze({
      planRevision: integerOrNull(item.planRevision),
      source: stringOrNull(item.source),
      scope: stringOrNull(item.scope),
      requiredForWorkload: item.requiredForWorkload === true,
      plannedDecision: stringOrNull(item.plannedDecision),
      status: stringOrNull(item.status),
      runId: stringOrNull(item.runId),
      errorCode: stringOrNull(item.errorCode),
      stats: safeStats(item.stats),
      replannedAfter: item.replannedAfter === true,
    }))),
    changes: record.changes || null,
    evaluation: record.evaluation || null,
    delivery: record.delivery || null,
    summary: record.summary || null,
    consistencyFindings: Object.freeze((record.consistencyFindings || []).map((item) => Object.freeze({
      code: stringOrNull(item.code),
      message: stringOrNull(item.message),
      planRevision: integerOrNull(item.planRevision),
      source: stringOrNull(item.source),
    }))),
  });
}

function evidenceRef(value) {
  return Object.freeze({
    semanticFingerprint: stringOrNull(value?.semanticFingerprint),
    evidenceFingerprint: stringOrNull(value?.evidenceFingerprint),
    worldStateDigest: stringOrNull(value?.worldStateDigest),
    replayMatched: value?.replayMatched === true,
  });
}

function safeStats(value) {
  if (!value || typeof value !== "object") return null;
  return Object.freeze({
    inserted: integerOrNull(value.inserted),
    duplicates: integerOrNull(value.duplicates),
    changed: integerOrNull(value.changed),
    restored: integerOrNull(value.restored),
    removed: integerOrNull(value.removed),
  });
}

function readAudit(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new ShadowAuditError("Existing shadow audit file is unreadable", "shadow_audit_unreadable", error);
  }
}

function integerOrNull(value) {
  return Number.isInteger(value) ? value : null;
}

function stringOrNull(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}
