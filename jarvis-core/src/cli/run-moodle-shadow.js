import { randomUUID } from "node:crypto";
import { writeAcademicShadowRunAudit } from "../academic/shadow-audit.js";
import { decideAcademicShadowDelivery } from "../academic/shadow-delivery.js";
import { evaluateAcademicShadowBrief } from "../academic/shadow-evaluation.js";
import { createMoodleShadowSourceExecutor } from "../academic/moodle-shadow-executor.js";
import { buildAcademicShadowRunRecord } from "../academic/shadow-run-record.js";
import { runAcademicShadowRefresh } from "../academic/shadow-runner.js";
import { captureAcademicShadowSnapshot } from "../academic/shadow-snapshot.js";
import { ConfigurationError, loadConfig } from "../config.js";

try {
  const config = loadConfig();
  const { applyReadOnly, horizonDays } = parseArgs(process.argv.slice(2));
  if (!applyReadOnly) {
    throw new ConfigurationError("Shadow runner requires explicit --apply-read-only");
  }
  if (config.operationMode !== "read_only" || config.allowNetwork !== true) {
    throw new ConfigurationError("Shadow runner requires JARVIS_OPERATION_MODE=read_only and JARVIS_ALLOW_NETWORK=true");
  }
  if (!process.env.VU_MOODLE_TOKEN) {
    throw new ConfigurationError("Shadow runner requires VU_MOODLE_TOKEN in the process environment");
  }

  const account = new URL(config.moodleBaseUrl).host;
  const shadowRunId = randomUUID();
  const startedAtUnix = nowUnix();
  const before = captureAcademicShadowSnapshot({
    dbPath: config.dbPath,
    account,
    nowUnix: startedAtUnix,
    horizonDays,
  });
  if (before.evidence.replayMatched !== true) {
    throw new ConfigurationError("Shadow runner refuses to execute from a replay-inconsistent World State");
  }

  const executeSource = createMoodleShadowSourceExecutor({ env: process.env });
  const execution = await runAcademicShadowRefresh({
    initialPlan: before.model.shadowPlan,
    executeSource,
    replan: async () => {
      const snapshot = captureAcademicShadowSnapshot({
        dbPath: config.dbPath,
        account,
        nowUnix: nowUnix(),
        horizonDays,
      });
      if (snapshot.evidence.replayMatched !== true) {
        throw new ConfigurationError("Shadow replan refuses a replay-inconsistent World State");
      }
      return snapshot.model.shadowPlan;
    },
  });

  const finishedAtUnix = nowUnix();
  const after = captureAcademicShadowSnapshot({
    dbPath: config.dbPath,
    account,
    nowUnix: finishedAtUnix,
    horizonDays,
  });
  const evaluation = evaluateAcademicShadowBrief({ brief: after.model.brief });
  const deliveryDecision = decideAcademicShadowDelivery({
    currentEvidence: after.evidence,
    evaluation,
    previousDeliveredEvidence: null,
  });
  const record = buildAcademicShadowRunRecord({
    shadowRunId,
    startedAtUnix,
    finishedAtUnix,
    beforeEvidence: before.evidence,
    afterEvidence: after.evidence,
    sourceOutcomes: execution.outcomes,
    evaluation,
    deliveryDecision,
    externalWriteCount: 0,
  });
  const localAudit = writeAcademicShadowRunAudit({
    dbPath: config.dbPath,
    record,
  });

  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: execution.summary.verified + execution.summary.failed > 0,
    externalWriteAuthorized: false,
    localAudit,
    version: record.version,
    shadowRunId: record.shadowRunId,
    status: record.status,
    startedAt: iso(record.startedAtUnix),
    finishedAt: iso(record.finishedAtUnix),
    durationSeconds: record.durationSeconds,
    before: {
      freshness: before.model.brief.freshness,
      semanticFingerprint: before.evidence.semanticFingerprint,
      evidenceFingerprint: before.evidence.evidenceFingerprint,
      worldStateDigest: before.evidence.worldStateDigest,
      replayMatched: before.evidence.replayMatched,
      planSummary: before.model.shadowPlan.summary,
    },
    execution: {
      version: execution.version,
      finalPlanRevision: execution.finalPlanRevision,
      summary: execution.summary,
      outcomes: execution.outcomes,
    },
    changes: record.changes,
    after: {
      freshness: after.model.brief.freshness,
      semanticFingerprint: after.evidence.semanticFingerprint,
      evidenceFingerprint: after.evidence.evidenceFingerprint,
      worldStateDigest: after.evidence.worldStateDigest,
      replayMatched: after.evidence.replayMatched,
      actionRequired: after.model.brief.summary?.actionRequired ?? null,
      limitations: after.model.brief.limitations,
    },
    evaluation: {
      version: evaluation.version,
      hardPass: evaluation.hardPass,
      hardFailureCount: evaluation.hardFailureCount,
      warningCount: evaluation.warningCount,
      hardFailures: evaluation.hardFailures,
      warnings: evaluation.warnings,
    },
    delivery: record.delivery,
    semanticChanged: record.semanticChanged,
    worldStateChanged: record.worldStateChanged,
    consistencyFindings: record.consistencyFindings,
  }, null, 2)}\n`);

  if (record.status !== "shadow_valid") process.exitCode = 2;
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_shadow_run_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
}

function parseArgs(args) {
  let applyReadOnly = false;
  let horizonDays = 14;
  for (const arg of args) {
    if (arg === "--apply-read-only") {
      applyReadOnly = true;
      continue;
    }
    const parsed = Number(arg);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) {
      throw new RangeError("Shadow runner horizon must be an integer between 1 and 90 days; execution flag is --apply-read-only");
    }
    horizonDays = parsed;
  }
  return { applyReadOnly, horizonDays };
}

function nowUnix() {
  return Math.floor(Date.now() / 1000);
}

function iso(unix) {
  return Number.isInteger(unix) && unix >= 0 ? new Date(unix * 1000).toISOString() : null;
}
