import { buildAcademicShadowChangeSummary } from "./shadow-change-summary.js";

const SCOPE_TO_SOURCE = Object.freeze({
  source_capabilities: "capabilities",
  active_courses: "courses",
  active_assignments: "assignments",
  assignment_submission_states: "submissions",
  active_quizzes: "quizzes",
  activity_completion_states: "activityCompletion",
  recent_announcements: "announcements",
  recent_course_updates: "courseUpdates",
  active_grade_items: "grades",
});
const STAT_FIELDS = Object.freeze(["inserted", "duplicates", "changed", "restored", "removed"]);

export function inspectAcademicShadowSourceRuns({ store, runIds = [] } = {}) {
  if (!store || typeof store.getRun !== "function") throw new TypeError("store with getRun is required");
  if (!Array.isArray(runIds) || runIds.length === 0) throw new TypeError("at least one run id is required");
  const unique = new Set();
  const runs = runIds.map((runId, index) => {
    if (!runId || typeof runId !== "string") throw new TypeError(`run id ${index} is invalid`);
    if (unique.has(runId)) throw new ShadowRunInspectionError(`Duplicate run id: ${runId}`, "duplicate_shadow_source_run_id");
    unique.add(runId);
    const row = store.getRun(runId);
    if (!row) throw new ShadowRunInspectionError(`Run not found: ${runId}`, "shadow_source_run_not_found");
    const stats = parseStats(row.stats_json, runId, row.status === "verified");
    const source = SCOPE_TO_SOURCE[row.scope] || row.scope || "unknown";
    return Object.freeze({
      runId: row.id,
      source,
      scope: row.scope || null,
      sourceType: row.source_type || null,
      operationMode: row.operation_mode || null,
      status: row.status || "unknown",
      startedAt: row.started_at || null,
      finishedAt: row.finished_at || null,
      errorCode: row.error_code || null,
      stats,
    });
  });

  const outcomes = runs.map((run) => Object.freeze({
    source: run.source,
    scope: run.scope,
    plannedDecision: "refresh",
    status: normalizeOutcomeStatus(run.status),
    runId: run.status === "verified" || run.status === "failed" ? run.runId : null,
    errorCode: run.status === "failed" ? run.errorCode || "unknown_failure" : null,
    stats: run.status === "verified" ? run.stats : null,
  }));
  const changes = buildAcademicShadowChangeSummary(outcomes);

  return Object.freeze({
    version: "shadow-run-inspector-v1",
    runCount: runs.length,
    runs: Object.freeze(runs),
    changes,
  });
}

export class ShadowRunInspectionError extends Error {
  constructor(message, code = "shadow_run_inspection_error", cause) {
    super(message, { cause });
    this.name = "ShadowRunInspectionError";
    this.code = code;
  }
}

function parseStats(value, runId, required) {
  let parsed;
  try {
    parsed = typeof value === "string" ? JSON.parse(value || "{}") : value || {};
  } catch (error) {
    throw new ShadowRunInspectionError(`Run ${runId} has unreadable stats`, "invalid_shadow_source_run_stats", error);
  }
  const normalized = {};
  for (const field of STAT_FIELDS) {
    const item = parsed[field];
    if (!Number.isInteger(item) || item < 0) {
      if (!required) return null;
      throw new ShadowRunInspectionError(
        `Verified run ${runId} has invalid stat ${field}`,
        "invalid_shadow_source_run_stats",
      );
    }
    normalized[field] = item;
  }
  return Object.freeze(normalized);
}

function normalizeOutcomeStatus(status) {
  if (status === "verified") return "verified";
  if (status === "failed") return "failed";
  if (status === "blocked") return "blocked";
  return "skipped";
}
