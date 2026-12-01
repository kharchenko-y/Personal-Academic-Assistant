import { buildAcademicBrief } from "../academic/brief.js";
import { renderAcademicBriefText } from "../academic/brief-text.js";
import { deriveCourseUpdateFact } from "../academic/course-updates.js";
import { loadConfig } from "../config.js";
import { getRuntimeCapabilityEvidence } from "../runtime-capabilities.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  const account = new URL(config.moodleBaseUrl).host;
  const { horizonDays, format } = parseArgs(process.argv.slice(2));
  store = openStore(config.dbPath);

  const identities = {
    courses: identity(account, "active_courses"),
    assignments: identity(account, "active_assignments"),
    submissions: identity(account, "assignment_submission_states"),
    quizzes: identity(account, "active_quizzes"),
    capabilities: identity(account, "source_capabilities"),
    grades: identity(account, "active_grade_items"),
    activityCompletion: identity(account, "activity_completion_states"),
    announcements: identity(account, "recent_announcements"),
    courseUpdates: identity(account, "recent_course_updates"),
  };

  const projections = Object.fromEntries(
    Object.entries(identities).map(([name, sourceIdentity]) => [name, store.getProjectionScope(sourceIdentity)]),
  );
  const checkpoints = Object.fromEntries(
    Object.entries(identities).map(([name, sourceIdentity]) => [name, store.getCheckpoint(sourceIdentity)]),
  );
  const courses = store.getCurrentEntities({ ...identities.courses, entityType: "academic_course" })
    .map((entity) => entity.payload);
  const assignments = store.getCurrentEntities({ ...identities.assignments, entityType: "academic_assignment" })
    .map((entity) => entity.payload);
  const submissionStates = store.getCurrentEntities({ ...identities.submissions, entityType: "academic_submission_state" })
    .map((entity) => entity.payload);
  const quizzes = store.getCurrentEntities({ ...identities.quizzes, entityType: "academic_quiz" })
    .map((entity) => entity.payload);
  const activityCompletionStates = store.getCurrentEntities({
    ...identities.activityCompletion,
    entityType: "academic_activity_completion",
  }).map((entity) => entity.payload);
  const announcements = store.getCurrentEntities({ ...identities.announcements, entityType: "academic_announcement" })
    .map((entity) => entity.payload);
  const courseUpdates = store.getCurrentEntities({ ...identities.courseUpdates, entityType: "academic_course_update" })
    .map(deriveCourseUpdateFact);
  const courseUpdateCoverageGaps = store.getCurrentEntities({
    ...identities.courseUpdates,
    entityType: "academic_course_update_gap",
  }).map((entity) => entity.payload);
  const capabilitySnapshot = store.getCurrentEntities({ ...identities.capabilities, entityType: "source_capability_snapshot" })[0]?.payload || null;
  const runtimeCapabilities = {
    grades: getRuntimeCapabilityEvidence({
      store,
      sourceAccount: account,
      capability: "grades",
    }),
  };
  const nowUnix = Math.floor(Date.now() / 1000);

  const brief = buildAcademicBrief({
    courses,
    assignments,
    submissionStates,
    quizzes,
    activityCompletionStates,
    announcements,
    courseUpdates,
    courseUpdateCoverageGaps,
    capabilitySnapshot,
    runtimeCapabilities,
    projections,
    checkpoints,
    nowUnix,
    horizonDays,
  });

  if (format === "text") {
    process.stdout.write(renderAcademicBriefText(brief));
  } else {
    process.stdout.write(`${JSON.stringify({
      instanceId: config.instanceId,
      operationMode: config.operationMode,
      networkUsed: false,
      generatedAt: iso(brief.generatedAtUnix),
      horizonDays: brief.horizonDays,
      freshness: brief.freshness,
      freshnessPolicyId: brief.freshnessPolicyId,
      sourceFreshness: formatFreshness(brief.sourceFreshness),
      coverage: brief.coverage,
      summary: brief.summary,
      attention: brief.attention,
      activityCompletion: brief.activityCompletion,
      courseUpdates: brief.courseUpdates,
      recentAnnouncements: brief.recentAnnouncements.map(formatAnnouncement),
      nextItems: brief.nextItems.map(formatItem),
      undatedActions: brief.undatedActions.map(formatItem),
      sourceConflicts: brief.sourceConflicts,
      limitations: brief.limitations,
    }, null, 2)}\n`);
  }
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_current_brief_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function identity(account, scope) {
  return { sourceType: "vu_moodle", sourceAccount: account, scope };
}

function parseArgs(args) {
  let horizonDays = 14;
  let format = "json";
  for (const arg of args) {
    if (arg === "--text") {
      format = "text";
      continue;
    }
    if (arg === "--json") {
      format = "json";
      continue;
    }
    const parsed = Number(arg);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) {
      throw new RangeError("Academic brief horizon must be an integer between 1 and 90 days; format flags are --text or --json");
    }
    horizonDays = parsed;
  }
  return { horizonDays, format };
}

function formatFreshness(sources = {}) {
  return Object.fromEntries(Object.entries(sources).map(([name, source]) => [name, {
    ...source,
    expiresAt: iso(source.expiresAtUnix),
  }]));
}

function formatAnnouncement(item) {
  return {
    ...item,
    createdAt: iso(item.createdUnix),
    modifiedAt: iso(item.modifiedUnix),
  };
}

function formatItem(item) {
  const common = {
    kind: item.kind,
    id: item.id,
    courseId: item.courseId,
    courseName: item.courseName,
    name: item.name,
    timing: item.timing,
    timestamp: iso(item.timestampUnix),
  };
  if (item.kind === "quiz") {
    return {
      ...common,
      opens: iso(item.opensUnix),
      closes: iso(item.closesUnix),
      timeLimitSeconds: item.timeLimitSeconds,
      attemptsAllowed: item.attemptsAllowed,
    };
  }
  return {
    ...common,
    actionState: item.actionState,
    completionState: item.completionState,
    providerStatus: item.providerStatus,
    deadlineKind: item.deadlineKind,
    effectiveDeadline: iso(item.effectiveDeadlineUnix),
    opens: iso(item.opensUnix),
    sourceConflict: item.sourceConflict,
  };
}

function iso(unix) {
  return Number.isInteger(unix) && unix > 0 ? new Date(unix * 1000).toISOString() : null;
}
