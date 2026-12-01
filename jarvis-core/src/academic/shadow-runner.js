const TERMINAL_OUTCOMES = new Set(["verified", "failed", "blocked", "skipped"]);
const STAT_FIELDS = Object.freeze(["inserted", "duplicates", "changed", "restored", "removed"]);

export async function runAcademicShadowRefresh({
  initialPlan,
  executeSource,
  replan,
  maxPlanRevisions = 8,
} = {}) {
  validatePlan(initialPlan);
  if (typeof executeSource !== "function") throw new TypeError("executeSource callback is required");
  if (typeof replan !== "function") throw new TypeError("replan callback is required");
  if (!Number.isInteger(maxPlanRevisions) || maxPlanRevisions < 1 || maxPlanRevisions > 32) {
    throw new RangeError("maxPlanRevisions must be between 1 and 32");
  }

  let plan = initialPlan;
  let planRevision = 1;
  const processed = new Set();
  const outcomes = [];
  const outcomeBySource = new Map();
  const planFingerprints = [planFingerprint(plan)];

  while (true) {
    let replanned = false;
    const steps = [...plan.steps].sort((left, right) => left.order - right.order);

    for (const step of steps) {
      if (processed.has(step.source)) continue;

      const blockedDependency = firstUnsatisfiedDependency(step.dependencies || [], outcomeBySource);
      if (blockedDependency) {
        const outcome = freezeOutcome({
          step,
          planRevision,
          status: "blocked",
          errorCode: `dependency_${blockedDependency.status}:${blockedDependency.source}`,
          replannedAfter: false,
        });
        recordOutcome(outcome, processed, outcomes, outcomeBySource);
        continue;
      }

      if (step.decision === "skip") {
        recordOutcome(freezeOutcome({ step, planRevision, status: "skipped" }), processed, outcomes, outcomeBySource);
        continue;
      }

      if (step.decision === "blocked") {
        recordOutcome(freezeOutcome({
          step,
          planRevision,
          status: "blocked",
          errorCode: step.reason || "source_blocked",
        }), processed, outcomes, outcomeBySource);
        continue;
      }

      if (step.decision !== "refresh") {
        throw new ShadowRunnerError(`Unsupported plan decision for ${step.source}: ${step.decision}`, "invalid_shadow_plan_decision");
      }

      const execution = await executeSource(Object.freeze({
        planRevision,
        step,
      }));
      const normalized = normalizeExecution(execution, step.source);
      const shouldReplan = normalized.status === "verified" && step.replanAfterRefresh === true;
      const outcome = freezeOutcome({
        step,
        planRevision,
        status: normalized.status,
        runId: normalized.runId,
        errorCode: normalized.errorCode,
        stats: normalized.stats,
        replannedAfter: shouldReplan,
      });
      recordOutcome(outcome, processed, outcomes, outcomeBySource);

      if (shouldReplan) {
        if (planRevision >= maxPlanRevisions) {
          throw new ShadowRunnerError("Shadow refresh exceeded maximum plan revisions", "shadow_replan_limit_exceeded");
        }
        const nextPlan = await replan(Object.freeze({
          previousPlan: plan,
          planRevision: planRevision + 1,
          afterSource: step.source,
          processedSources: Object.freeze([...processed]),
          outcomes: Object.freeze([...outcomes]),
        }));
        validatePlan(nextPlan);
        const fingerprint = planFingerprint(nextPlan);
        planFingerprints.push(fingerprint);
        plan = nextPlan;
        planRevision += 1;
        replanned = true;
        break;
      }
    }

    if (!replanned) break;
  }

  return Object.freeze({
    version: "shadow-runner-v1",
    finalPlanRevision: planRevision,
    planFingerprints: Object.freeze(planFingerprints),
    processedSources: Object.freeze([...processed]),
    outcomes: Object.freeze(outcomes),
    summary: Object.freeze({
      total: outcomes.length,
      verified: outcomes.filter((item) => item.status === "verified").length,
      failed: outcomes.filter((item) => item.status === "failed").length,
      blocked: outcomes.filter((item) => item.status === "blocked").length,
      skipped: outcomes.filter((item) => item.status === "skipped").length,
      replans: planRevision - 1,
    }),
  });
}

export class ShadowRunnerError extends Error {
  constructor(message, code = "shadow_runner_error") {
    super(message);
    this.name = "ShadowRunnerError";
    this.code = code;
  }
}

function validatePlan(plan) {
  if (!plan || typeof plan !== "object" || !Array.isArray(plan.steps)) {
    throw new ShadowRunnerError("Shadow refresh plan is invalid", "invalid_shadow_refresh_plan");
  }
  const sources = new Map();
  for (const [index, step] of plan.steps.entries()) {
    if (!step || typeof step !== "object" || !step.source || typeof step.source !== "string") {
      throw new ShadowRunnerError(`Shadow plan step ${index} has no source`, "invalid_shadow_refresh_plan");
    }
    if (!Number.isInteger(step.order) || step.order < 1) {
      throw new ShadowRunnerError(`Shadow plan step ${step.source} has invalid order`, "invalid_shadow_refresh_plan");
    }
    if (sources.has(step.source)) {
      throw new ShadowRunnerError(`Shadow plan contains duplicate source ${step.source}`, "invalid_shadow_refresh_plan");
    }
    sources.set(step.source, step.order);
  }
  for (const step of plan.steps) {
    for (const dependency of step.dependencies || []) {
      const dependencyOrder = sources.get(dependency);
      if (!Number.isInteger(dependencyOrder) || dependencyOrder >= step.order) {
        throw new ShadowRunnerError(
          `Shadow plan dependency ${dependency} must exist before ${step.source}`,
          "invalid_shadow_refresh_plan",
        );
      }
    }
  }
}

function firstUnsatisfiedDependency(dependencies, outcomeBySource) {
  for (const source of dependencies) {
    const outcome = outcomeBySource.get(source);
    if (!outcome) continue;
    if (outcome.status === "failed" || outcome.status === "blocked") return outcome;
  }
  return null;
}

function normalizeExecution(result, source) {
  if (!result || typeof result !== "object" || !TERMINAL_OUTCOMES.has(result.status)) {
    throw new ShadowRunnerError(`Executor returned an invalid outcome for ${source}`, "invalid_shadow_source_outcome");
  }
  if (!["verified", "failed"].includes(result.status)) {
    throw new ShadowRunnerError(`Executor may only return verified or failed for ${source}`, "invalid_shadow_source_outcome");
  }
  if (result.status === "verified" && (!result.runId || typeof result.runId !== "string")) {
    throw new ShadowRunnerError(`Verified source ${source} requires runId`, "invalid_shadow_source_outcome");
  }
  if (result.status === "failed" && (!result.errorCode || typeof result.errorCode !== "string")) {
    throw new ShadowRunnerError(`Failed source ${source} requires errorCode`, "invalid_shadow_source_outcome");
  }
  return {
    status: result.status,
    runId: result.runId || null,
    errorCode: result.errorCode || null,
    stats: result.status === "verified" ? normalizeStats(result.stats, source) : null,
  };
}

function normalizeStats(stats, source) {
  if (!stats || typeof stats !== "object") {
    throw new ShadowRunnerError(`Verified source ${source} requires ingestion stats`, "invalid_shadow_source_outcome");
  }
  const normalized = {};
  for (const field of STAT_FIELDS) {
    if (!Number.isInteger(stats[field]) || stats[field] < 0) {
      throw new ShadowRunnerError(`Verified source ${source} has invalid stat ${field}`, "invalid_shadow_source_outcome");
    }
    normalized[field] = stats[field];
  }
  return Object.freeze(normalized);
}

function freezeOutcome({ step, planRevision, status, runId = null, errorCode = null, stats = null, replannedAfter = false }) {
  return Object.freeze({
    planRevision,
    source: step.source,
    scope: step.scope || null,
    requiredForWorkload: step.requiredForWorkload === true,
    plannedDecision: step.decision,
    status,
    runId,
    errorCode,
    stats,
    replannedAfter,
  });
}

function recordOutcome(outcome, processed, outcomes, outcomeBySource) {
  processed.add(outcome.source);
  outcomes.push(outcome);
  outcomeBySource.set(outcome.source, outcome);
}

function planFingerprint(plan) {
  return JSON.stringify([...plan.steps]
    .sort((left, right) => left.order - right.order)
    .map((step) => [step.source, step.decision, step.reason || null, step.capabilityState || null]));
}
