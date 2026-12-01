const SOURCE_ORDER = Object.freeze([
  "capabilities",
  "courses",
  "assignments",
  "submissions",
  "quizzes",
  "activityCompletion",
  "announcements",
  "courseUpdates",
]);

const SOURCE_CAPABILITIES = Object.freeze({
  courses: "courses",
  assignments: "assignments",
  submissions: "assignment_status",
  quizzes: "quizzes",
  activityCompletion: "activity_completion",
  announcements: "announcements",
  courseUpdates: "course_updates",
});

const SOURCE_DEPENDENCIES = Object.freeze({
  courses: [],
  capabilities: [],
  assignments: ["courses"],
  submissions: ["assignments"],
  quizzes: ["courses"],
  activityCompletion: ["courses"],
  announcements: ["courses"],
  courseUpdates: ["courses"],
});

const REPLAN_AFTER_REFRESH = new Set(["capabilities", "courses", "assignments"]);
const BLOCKING_CAPABILITY_STATES = new Set(["unavailable", "runtime_denied", "unknown"]);

export function buildAcademicShadowRefreshPlan({
  freshness,
  effectiveCapabilities = {},
  nowUnix,
} = {}) {
  if (!freshness || typeof freshness !== "object" || !freshness.sources) {
    throw new TypeError("freshness evaluation is required");
  }
  if (!Number.isInteger(nowUnix) || nowUnix < 0) {
    throw new TypeError("nowUnix must be a non-negative integer");
  }

  const steps = SOURCE_ORDER.map((source, index) => {
    const sourceFreshness = freshness.sources[source];
    if (!sourceFreshness) throw new TypeError(`freshness source is missing: ${source}`);
    const capability = SOURCE_CAPABILITIES[source] || null;
    const effectiveCapability = capability ? effectiveCapabilities[capability] || null : null;
    const capabilityState = capability ? effectiveCapability?.effectiveStatus || "unknown" : "not_required";
    const base = {
      order: index + 1,
      source,
      scope: sourceFreshness.scope,
      class: sourceFreshness.class,
      requiredForWorkload: sourceFreshness.requiredForWorkload,
      freshness: sourceFreshness.state,
      freshnessReason: sourceFreshness.reason,
      lastVerifiedAt: sourceFreshness.lastVerifiedAt,
      expiresAtUnix: sourceFreshness.expiresAtUnix,
      capability,
      capabilityState,
      dependencies: [...(SOURCE_DEPENDENCIES[source] || [])],
      replanAfterRefresh: REPLAN_AFTER_REFRESH.has(source),
    };

    if (capability && BLOCKING_CAPABILITY_STATES.has(capabilityState)) {
      return Object.freeze({
        ...base,
        decision: "blocked",
        reason: capabilityBlockReason(capabilityState),
      });
    }

    if (sourceFreshness.state === "fresh") {
      return Object.freeze({
        ...base,
        decision: "skip",
        reason: "within_freshness_ttl",
      });
    }

    return Object.freeze({
      ...base,
      decision: "refresh",
      reason: refreshReason(sourceFreshness.state),
    });
  });

  const blockedCapabilities = [
    capabilityBlock("grades", effectiveCapabilities.grades),
    capabilityBlock("upcoming", effectiveCapabilities.upcoming),
  ].filter(Boolean);
  const refreshSteps = steps.filter((step) => step.decision === "refresh");
  const nextExpiry = steps
    .filter((step) => step.decision === "skip" && Number.isInteger(step.expiresAtUnix))
    .map((step) => step.expiresAtUnix)
    .sort((left, right) => left - right)[0] ?? null;
  const replanAfterSources = refreshSteps
    .filter((step) => step.replanAfterRefresh)
    .map((step) => step.source);

  return Object.freeze({
    generatedAtUnix: nowUnix,
    executionPolicy: "dry_run_only",
    executionAuthorized: false,
    freshnessPolicyId: freshness.policyId || null,
    workloadFreshness: freshness.state || "incomplete",
    summary: Object.freeze({
      totalSources: steps.length,
      refreshNow: refreshSteps.length,
      skippedFresh: steps.filter((step) => step.decision === "skip").length,
      blocked: steps.filter((step) => step.decision === "blocked").length,
      requiredRefreshNow: refreshSteps.filter((step) => step.requiredForWorkload).length,
      optionalRefreshNow: refreshSteps.filter((step) => !step.requiredForWorkload).length,
      nextExpiryUnix: nextExpiry,
      replanAfterSources: Object.freeze(replanAfterSources),
    }),
    steps: Object.freeze(steps),
    blockedCapabilities: Object.freeze(blockedCapabilities),
  });
}

function refreshReason(state) {
  if (state === "expired") return "freshness_ttl_exceeded";
  if (state === "stale") return "recover_failed_or_incomplete_refresh";
  if (state === "uninitialized") return "initialize_missing_projection";
  if (state === "unknown") return "revalidate_unknown_freshness";
  return "refresh_required";
}

function capabilityBlockReason(state) {
  if (state === "runtime_denied") return "source_capability_runtime_denied";
  if (state === "unavailable") return "source_capability_unavailable";
  return "source_capability_unknown";
}

function capabilityBlock(capability, state) {
  if (!state) return null;
  if (!BLOCKING_CAPABILITY_STATES.has(state.effectiveStatus)) return null;
  return Object.freeze({
    capability,
    advertisedStatus: state.advertisedStatus || "unknown",
    effectiveStatus: state.effectiveStatus,
    runtimeStatus: state.runtimeStatus || null,
    runtimeScope: state.runtimeScope || null,
    errorCode: state.lastRuntimeRun?.errorCode || null,
    missingFunctions: Array.isArray(state.missingFunctions) ? [...state.missingFunctions] : [],
  });
}
