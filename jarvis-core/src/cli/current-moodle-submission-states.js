import { loadConfig } from "../config.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  const account = new URL(config.moodleBaseUrl).host;
  const identity = {
    sourceType: "vu_moodle",
    sourceAccount: account,
    scope: "assignment_submission_states",
  };
  store = openStore(config.dbPath);
  const projection = store.getProjectionScope(identity);
  const states = store.getCurrentEntities({ ...identity, entityType: "academic_submission_state" })
    .map((entity) => ({
      assignmentId: entity.payload.assignmentId ?? entity.entityKey,
      courseId: entity.payload.courseId,
      courseName: entity.payload.courseName,
      assignmentName: entity.payload.assignmentName,
      providerStatus: entity.payload.providerStatus,
      completionState: entity.payload.completionState,
      attemptNumber: entity.payload.attemptNumber,
      modified: iso(entity.payload.modifiedUnix),
      graded: entity.payload.graded,
      gradingStatus: entity.payload.gradingStatus,
      extensionDue: iso(entity.payload.extensionDueUnix),
      gradeDisplay: entity.payload.gradeDisplay,
      canEdit: entity.payload.canEdit,
      canSubmit: entity.payload.canSubmit,
      warningCodes: entity.payload.warningCodes,
      lastVerifiedAt: entity.lastVerifiedAt,
      verificationStatus: entity.verificationStatus,
    }))
    .sort((left, right) => String(left.courseName || "").localeCompare(String(right.courseName || ""))
      || String(left.assignmentName || "").localeCompare(String(right.assignmentName || "")));

  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    source: { type: identity.sourceType, account, scope: identity.scope },
    projection,
    summary: summarize(states),
    states,
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_current_submission_states_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function summarize(states) {
  const count = (name) => states.filter((item) => item.completionState === name).length;
  return {
    total: states.length,
    notSubmitted: count("not_submitted"),
    draft: count("draft"),
    reopened: count("reopened"),
    submitted: count("submitted"),
    graded: count("graded"),
    unknown: count("unknown"),
  };
}

function iso(unix) {
  return unix ? new Date(unix * 1000).toISOString() : null;
}
