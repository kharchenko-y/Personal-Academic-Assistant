const STAT_FIELDS = Object.freeze(["inserted", "duplicates", "changed", "restored", "removed"]);

export function buildAcademicShadowChangeSummary(sourceOutcomes = []) {
  if (!Array.isArray(sourceOutcomes)) throw new TypeError("sourceOutcomes must be an array");

  const sources = sourceOutcomes.map((outcome, index) => summarizeOutcome(outcome, index));
  const verified = sources.filter((item) => item.status === "verified");
  const aggregate = verified.reduce((totals, item) => ({
    newEntities: totals.newEntities + item.newEntities,
    changedEntities: totals.changedEntities + item.changedEntities,
    restoredEntities: totals.restoredEntities + item.restoredEntities,
    removedEntities: totals.removedEntities + item.removedEntities,
    unchangedOrDuplicate: totals.unchangedOrDuplicate + item.unchangedOrDuplicate,
    materialChanges: totals.materialChanges + item.materialChanges,
  }), {
    newEntities: 0,
    changedEntities: 0,
    restoredEntities: 0,
    removedEntities: 0,
    unchangedOrDuplicate: 0,
    materialChanges: 0,
  });

  return Object.freeze({
    version: "shadow-change-summary-v1",
    summary: Object.freeze({
      verifiedSources: verified.length,
      sourcesWithMaterialChanges: verified.filter((item) => item.materialChanges > 0).length,
      ...aggregate,
    }),
    sources: Object.freeze(sources),
  });
}

export class ShadowChangeSummaryError extends Error {
  constructor(message, code = "shadow_change_summary_error") {
    super(message);
    this.name = "ShadowChangeSummaryError";
    this.code = code;
  }
}

function summarizeOutcome(outcome, index) {
  if (!outcome || typeof outcome !== "object") {
    throw new TypeError(`source outcome ${index} is invalid`);
  }
  if (!outcome.source || typeof outcome.source !== "string") {
    throw new TypeError(`source outcome ${index} requires source`);
  }

  if (outcome.status !== "verified") {
    return Object.freeze({
      source: outcome.source,
      scope: outcome.scope || null,
      status: outcome.status || "unknown",
      runId: outcome.runId || null,
      newEntities: 0,
      changedEntities: 0,
      restoredEntities: 0,
      removedEntities: 0,
      unchangedOrDuplicate: 0,
      materialChanges: 0,
      hadMaterialChange: false,
      statsAvailable: false,
    });
  }

  const stats = validateStats(outcome.stats, outcome.source);
  if (stats.inserted < stats.changed + stats.restored) {
    throw new ShadowChangeSummaryError(
      `Source ${outcome.source} has impossible ingestion counters`,
      "invalid_shadow_ingestion_stats",
    );
  }

  const newEntities = stats.inserted - stats.changed - stats.restored;
  const materialChanges = newEntities + stats.changed + stats.restored + stats.removed;
  return Object.freeze({
    source: outcome.source,
    scope: outcome.scope || null,
    status: outcome.status,
    runId: outcome.runId || null,
    newEntities,
    changedEntities: stats.changed,
    restoredEntities: stats.restored,
    removedEntities: stats.removed,
    unchangedOrDuplicate: stats.duplicates,
    materialChanges,
    hadMaterialChange: materialChanges > 0,
    statsAvailable: true,
  });
}

function validateStats(stats, source) {
  if (!stats || typeof stats !== "object") {
    throw new ShadowChangeSummaryError(
      `Verified source ${source} has no ingestion stats`,
      "missing_shadow_ingestion_stats",
    );
  }
  const normalized = {};
  for (const field of STAT_FIELDS) {
    const value = stats[field];
    if (!Number.isInteger(value) || value < 0) {
      throw new ShadowChangeSummaryError(
        `Verified source ${source} has invalid ingestion stat ${field}`,
        "invalid_shadow_ingestion_stats",
      );
    }
    normalized[field] = value;
  }
  return normalized;
}
