import { buildAcademicWorkState } from "../academic/work-state.js";
import { loadConfig } from "../config.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  const account = new URL(config.moodleBaseUrl).host;
  const assignmentsIdentity = { sourceType: "vu_moodle", sourceAccount: account, scope: "active_assignments" };
  const submissionsIdentity = { sourceType: "vu_moodle", sourceAccount: account, scope: "assignment_submission_states" };
  store = openStore(config.dbPath);

  const assignmentsProjection = store.getProjectionScope(assignmentsIdentity);
  const submissionsProjection = store.getProjectionScope(submissionsIdentity);
  const assignments = store.getCurrentEntities({ ...assignmentsIdentity, entityType: "academic_assignment" })
    .map((entity) => entity.payload);
  const submissionStates = store.getCurrentEntities({ ...submissionsIdentity, entityType: "academic_submission_state" })
    .map((entity) => entity.payload);
  const work = buildAcademicWorkState({
    assignments,
    submissionStates,
    nowUnix: Math.floor(Date.now() / 1000),
  });

  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    freshness: combinedFreshness(assignmentsProjection.status, submissionsProjection.status),
    projections: {
      assignments: assignmentsProjection,
      submissions: submissionsProjection,
    },
    summary: work.summary,
    outstanding: work.outstanding.map(formatItem),
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_current_work_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function combinedFreshness(assignments, submissions) {
  if (assignments === "stale" || submissions === "stale") return "stale";
  if (assignments === "verified" && submissions === "verified") return "verified";
  return "incomplete";
}

function formatItem(item) {
  return {
    assignmentId: item.assignmentId,
    courseId: item.courseId,
    courseName: item.courseName,
    name: item.name,
    actionState: item.actionState,
    completionState: item.completionState,
    providerStatus: item.providerStatus,
    timing: item.timing,
    deadlineKind: item.deadlineKind,
    effectiveDeadline: iso(item.effectiveDeadlineUnix),
    due: iso(item.dueUnix),
    cutoff: iso(item.cutoffUnix),
    extensionDue: iso(item.extensionDueUnix),
    opens: iso(item.allowsSubmissionsFromUnix),
    canEdit: item.canEdit,
    canSubmit: item.canSubmit,
    graded: item.graded,
    gradeDisplay: item.gradeDisplay,
    noSubmissions: item.noSubmissions,
  };
}

function iso(unix) {
  return unix ? new Date(unix * 1000).toISOString() : null;
}
