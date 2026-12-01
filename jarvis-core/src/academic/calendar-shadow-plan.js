const SOURCE_ORDER = Object.freeze(["calendarRegistry", "calendarOccurrences"]);
const SOURCE_DEPENDENCIES = Object.freeze({
  calendarRegistry: [],
  calendarOccurrences: ["calendarRegistry"],
});

export function buildCalendarShadowRefreshPlan({ freshness, nowUnix } = {}) {
  if (!freshness || typeof freshness !== "object" || !freshness.sources) {
    throw new TypeError("calendar freshness evaluation is required");
  }
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");

  const mapping = Object.freeze({
    calendarRegistry: freshness.sources.registry,
    calendarOccurrences: freshness.sources.occurrences,
  });
  const steps = SOURCE_ORDER.map((source, index) => {
    const sourceFreshness = mapping[source];
    if (!sourceFreshness) throw new TypeError(`calendar freshness source is missing for ${source}`);
    return Object.freeze({
      order: index + 1,
      source,
      scope: sourceFreshness.scope,
      class: sourceFreshness.class,
      requiredForWorkload: false,
      freshness: sourceFreshness.state,
      freshnessReason: sourceFreshness.reason,
      lastVerifiedAt: sourceFreshness.lastVerifiedAt,
      expiresAtUnix: sourceFreshness.expiresAtUnix,
      dependencies: [...SOURCE_DEPENDENCIES[source]],
      replanAfterRefresh: source === "calendarRegistry",
      decision: sourceFreshness.state === "fresh" ? "skip" : "refresh",
      reason: sourceFreshness.state === "fresh" ? "within_freshness_ttl" : refreshReason(sourceFreshness.state),
    });
  });

  const refreshSteps = steps.filter((step) => step.decision === "refresh");
  return Object.freeze({
    version: "calendar-shadow-plan-v1",
    generatedAtUnix: nowUnix,
    executionPolicy: "dry_run_only",
    executionAuthorized: false,
    freshnessPolicyId: freshness.policyId || null,
    scheduleFreshness: freshness.state || "incomplete",
    summary: Object.freeze({
      totalSources: steps.length,
      refreshNow: refreshSteps.length,
      skippedFresh: steps.length - refreshSteps.length,
      nextExpiryUnix: steps
        .filter((step) => step.decision === "skip" && Number.isInteger(step.expiresAtUnix))
        .map((step) => step.expiresAtUnix)
        .sort((left, right) => left - right)[0] ?? null,
      replanAfterSources: Object.freeze(refreshSteps.filter((step) => step.replanAfterRefresh).map((step) => step.source)),
    }),
    steps: Object.freeze(steps),
  });
}

function refreshReason(state) {
  if (state === "expired") return "freshness_ttl_exceeded";
  if (state === "stale") return "recover_failed_or_incomplete_refresh";
  if (state === "uninitialized") return "initialize_missing_projection";
  if (state === "unknown") return "revalidate_unknown_freshness";
  return "refresh_required";
}
