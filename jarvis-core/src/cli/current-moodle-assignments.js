import { assignmentTiming, deadlineKind, effectiveDeadlineUnix, summarizeAssignmentTimings } from "../academic/deadlines.js";
import { detectAssignmentDeadlineConflict } from "../academic/source-conflicts.js";
import { loadConfig } from "../config.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  const account = new URL(config.moodleBaseUrl).host;
  const identity = {
    sourceType: "vu_moodle",
    sourceAccount: account,
    scope: "active_assignments",
  };
  store = openStore(config.dbPath);
  const projection = store.getProjectionScope(identity);
  const nowUnix = Math.floor(Date.now() / 1000);
  const assignments = store.getCurrentEntities({ ...identity, entityType: "academic_assignment" })
    .map((entity) => {
      const effectiveDeadline = effectiveDeadlineUnix(entity.payload);
      return {
        id: entity.payload.id ?? entity.entityKey,
        courseId: entity.payload.courseId,
        courseName: entity.payload.courseName,
        name: entity.payload.name,
        timing: assignmentTiming(entity.payload, nowUnix),
        deadlineKind: deadlineKind(entity.payload),
        effectiveDeadline: iso(effectiveDeadline),
        sourceConflict: detectAssignmentDeadlineConflict(entity.payload),
        allowsSubmissionsFrom: iso(entity.payload.allowsSubmissionsFromUnix),
        due: iso(entity.payload.dueUnix),
        cutoff: iso(entity.payload.cutoffUnix),
        modified: iso(entity.payload.modifiedUnix),
        noSubmissions: entity.payload.noSubmissions,
        instructionsPreview: entity.payload.instructionsPreview,
        attachmentCount: Array.isArray(entity.payload.attachments) ? entity.payload.attachments.length : 0,
        lastVerifiedAt: entity.lastVerifiedAt,
        verificationStatus: entity.verificationStatus,
      };
    })
    .sort((left, right) => {
      const leftDeadline = left.effectiveDeadline ? Date.parse(left.effectiveDeadline) : Number.POSITIVE_INFINITY;
      const rightDeadline = right.effectiveDeadline ? Date.parse(right.effectiveDeadline) : Number.POSITIVE_INFINITY;
      return leftDeadline - rightDeadline
        || String(left.courseName || "").localeCompare(String(right.courseName || ""))
        || String(left.name || "").localeCompare(String(right.name || ""));
    });
  const summary = summarizeAssignmentTimings(assignments);

  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    source: { type: identity.sourceType, account, scope: identity.scope },
    projection,
    summary: {
      ...summary,
      sourceConflictCandidates: assignments.filter((assignment) => assignment.sourceConflict).length,
    },
    assignments,
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_current_assignments_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function iso(unix) {
  return unix ? new Date(unix * 1000).toISOString() : null;
}
