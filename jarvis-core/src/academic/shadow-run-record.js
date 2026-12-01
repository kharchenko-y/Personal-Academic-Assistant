import { buildAcademicShadowChangeSummary } from "./shadow-change-summary.js";

const OUTCOME_STATUSES = new Set(["verified", "failed", "blocked", "skipped"]);
const PLANNED_DECISIONS = new Set(["refresh", "blocked", "skip"]);

export function buildAcademicShadowRunRecord({
  shadowRunId,
  startedAtUnix,
  finishedAtUnix,
  beforeEvidence,
  afterEvidence,
  sourceOutcomes = [],
  evaluation,
  deliveryDecision,
  externalWriteCount = 0,
} = {}) {
  if (!shadowRunId || typeof shadowRunId !== "string") throw new TypeError("shadowRunId is required");
  if (!Number.isInteger(startedAtUnix) || startedAtUnix < 0) throw new TypeError("startedAtUnix must be a non-negative integer");
  if (!Number.isInteger(finishedAtUnix) || finishedAtUnix < startedAtUnix) throw new TypeError("finishedAtUnix must be >= startedAtUnix");
  if (!beforeEvidence || typeof beforeEvidence !== "object") throw new TypeError("beforeEvidence is required");
  if (!afterEvidence || typeof afterEvidence !== "object") throw new TypeError("afterEvidence is required");
  if (!evaluation || typeof evaluation !== "object") throw new TypeError("evaluation is required");
  if (!deliveryDecision || typeof deliveryDecision !== "object") throw new TypeError("deliveryDecision is required");
  if (!Number.isInteger(externalWriteCount) || externalWriteCount < 0) throw new TypeError("externalWriteCount must be a non-negative integer");

  const normalizedOutcomes = sourceOutcomes.map(normalizeOutcome);
  const consistencyFindings = normalizedOutcomes.flatMap(checkOutcomeConsistency);
  const requiredFailures = normalizedOutcomes.filter((item) => item.requiredForWorkload && item.status === "failed");
  const deliveryWriteAuthorized = deliveryDecision.externalWriteAuthorized === true;
  const changes = buildAcademicShadowChangeSummary(normalizedOutcomes);
  const summary = Object.freeze({
    totalOutcomes: normalizedOutcomes.length,
    verified: normalizedOutcomes.filter((item) => item.status === "verified").length,
    failed: normalizedOutcomes.filter((item) => item.status === "failed").length,
    blocked: normalizedOutcomes.filter((item) => item.status === "blocked").length,
    skipped: normalizedOutcomes.filter((item) => item.status === "skipped").length,
    requiredFailures: requiredFailures.length,
    consistencyFindings: consistencyFindings.length,
    externalWriteCount,
    deliveryWriteAuthorized,
    materialChanges: changes.summary.materialChanges,
    sourcesWithMaterialChanges: changes.summary.sourcesWithMaterialChanges,
  });

  const status = deriveStatus({
    externalWriteCount,
    deliveryWriteAuthorized,
    afterEvidence,
    evaluation,
    requiredFailures,
    consistencyFindings,
  });

  return Object.freeze({
    version: "shadow-run-record-v1",
    shadowRunId,
    startedAtUnix,
    finishedAtUnix,
    durationSeconds: finishedAtUnix - startedAtUnix,
    status,
    semanticChanged: beforeEvidence.semanticFingerprint !== afterEvidence.semanticFingerprint,
    worldStateChanged: beforeEvidence.worldStateDigest !== afterEvidence.worldStateDigest,
    before: evidenceRef(beforeEvidence),
    after: evidenceRef(afterEvidence),
    sourceOutcomes: Object.freeze(normalizedOutcomes),
    changes,
    evaluation: Object.freeze({
      version: evaluation.version || null,
      hardPass: evaluation.hardPass === true,
      hardFailureCount: Number(evaluation.hardFailureCount || 0),
      warningCount: Number(evaluation.warningCount || 0),
      hardFailureCodes: Object.freeze((evaluation.hardFailures || []).map((item) => item.code)),
    }),
    delivery: Object.freeze({
      policy: deliveryDecision.policy || null,
      decision: deliveryDecision.decision || null,
      reason: deliveryDecision.reason || null,
      externalWriteAuthorized: deliveryWriteAuthorized,
    }),
    summary,
    consistencyFindings: Object.freeze(consistencyFindings),
  });
}

function normalizeOutcome(item, index) {
  if (!item || typeof item !== "object") throw new TypeError(`source outcome ${index} is invalid`);
  if (!item.source || typeof item.source !== "string") throw new TypeError(`source outcome ${index} requires source`);
  if (!PLANNED_DECISIONS.has(item.plannedDecision)) throw new TypeError(`source outcome ${index} has invalid plannedDecision`);
  if (!OUTCOME_STATUSES.has(item.status)) throw new TypeError(`source outcome ${index} has invalid status`);
  return Object.freeze({
    planRevision: Number.isInteger(item.planRevision) && item.planRevision >= 1 ? item.planRevision : 1,
    source: item.source,
    scope: item.scope || null,
    requiredForWorkload: item.requiredForWorkload === true,
    plannedDecision: item.plannedDecision,
    status: item.status,
    runId: item.runId || null,
    errorCode: item.errorCode || null,
    stats: item.stats && typeof item.stats === "object" ? Object.freeze({ ...item.stats }) : null,
    replannedAfter: item.replannedAfter === true,
  });
}

function checkOutcomeConsistency(item) {
  const findings = [];
  if (item.plannedDecision === "skip" && item.status !== "skipped") {
    findings.push(finding(item, "skip_plan_executed", "A planned skip must remain skipped."));
  }
  if (item.plannedDecision === "blocked" && item.status !== "blocked") {
    findings.push(finding(item, "blocked_plan_executed", "A blocked source must not execute."));
  }
  if (item.plannedDecision === "refresh" && !["verified", "failed", "blocked"].includes(item.status)) {
    findings.push(finding(item, "refresh_plan_not_executed", "A refresh plan outcome must be verified, failed, or dependency-blocked."));
  }
  if (item.plannedDecision === "refresh" && item.status === "blocked" && !isDependencyBlock(item.errorCode)) {
    findings.push(finding(item, "refresh_blocked_without_dependency_reason", "A planned refresh may be blocked only by a failed or blocked dependency."));
  }
  if (item.status === "verified" && !item.runId) {
    findings.push(finding(item, "verified_without_run_id", "A verified source outcome requires a provider/Core run ID."));
  }
  if (item.status === "failed" && !item.errorCode) {
    findings.push(finding(item, "failed_without_error_code", "A failed source outcome requires an error code."));
  }
  if (["skipped", "blocked"].includes(item.status) && item.runId) {
    findings.push(finding(item, "nonexecuted_outcome_has_run_id", "Skipped or blocked outcomes must not carry an execution run ID."));
  }
  if (item.status !== "verified" && item.stats !== null) {
    findings.push(finding(item, "nonverified_outcome_has_stats", "Only verified source outcomes may carry ingestion stats."));
  }
  return findings;
}

function deriveStatus({ externalWriteCount, deliveryWriteAuthorized, afterEvidence, evaluation, requiredFailures, consistencyFindings }) {
  if (externalWriteCount > 0 || deliveryWriteAuthorized) return "policy_violation";
  if (afterEvidence.replayMatched !== true) return "invalid_world_state";
  if (consistencyFindings.length > 0) return "invalid_transcript";
  if (requiredFailures.length > 0) return "required_source_failed";
  if (evaluation.hardPass !== true || Number(evaluation.hardFailureCount || 0) > 0) return "evaluation_failed";
  return "shadow_valid";
}

function isDependencyBlock(errorCode) {
  return typeof errorCode === "string"
    && (errorCode.startsWith("dependency_failed:") || errorCode.startsWith("dependency_blocked:"));
}

function evidenceRef(evidence) {
  return Object.freeze({
    semanticFingerprint: evidence.semanticFingerprint || null,
    evidenceFingerprint: evidence.evidenceFingerprint || null,
    worldStateDigest: evidence.worldStateDigest || null,
    replayMatched: evidence.replayMatched === true,
  });
}

function finding(item, code, message) {
  return Object.freeze({
    code,
    message,
    planRevision: item.planRevision,
    source: item.source,
  });
}
