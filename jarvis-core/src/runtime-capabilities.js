export const CAPABILITY_RUNTIME_SCOPES = Object.freeze({
  courses: "active_courses",
  assignments: "active_assignments",
  assignment_status: "assignment_submission_states",
  quizzes: "active_quizzes",
  grades: "active_grade_items",
  activity_completion: "activity_completion_states",
  announcements: "recent_announcements",
  course_updates: "recent_course_updates",
  resource_files: "course_resources",
  pages: "course_pages",
  urls: "course_urls",
  labels: "course_labels",
  books: "course_books",
  h5p_activities: "course_h5p_activities",
  scorm_packages: "course_scorm_packages",
  feedback_forms: "course_feedback_forms",
  databases: "course_databases",
  choices: "course_choices",
});

const DETERMINISTIC_DENIAL_CODES = new Set(["nopermissions"]);

export function getRuntimeCapabilityEvidence({
  store,
  sourceType = "vu_moodle",
  sourceAccount,
  capability,
}) {
  if (!store || typeof store.getLatestRunForScope !== "function") {
    throw new TypeError("Jarvis store with source-scope run reads is required");
  }
  if (!sourceAccount) throw new TypeError("Source account is required");
  if (!capability) throw new TypeError("Capability name is required");

  const scope = CAPABILITY_RUNTIME_SCOPES[capability] || null;
  if (!scope) {
    return Object.freeze({
      capability,
      scope: null,
      status: "untracked",
      lastRun: null,
    });
  }

  const lastRun = store.getLatestRunForScope({ sourceType, sourceAccount, scope });
  if (!lastRun) {
    return Object.freeze({
      capability,
      scope,
      status: "unproven",
      lastRun: null,
    });
  }

  let status = "inconclusive";
  if (lastRun.status === "verified") status = "verified";
  else if (lastRun.status === "failed" && DETERMINISTIC_DENIAL_CODES.has(lastRun.errorCode)) status = "denied";

  return Object.freeze({
    capability,
    scope,
    status,
    lastRun: Object.freeze({
      id: lastRun.id,
      status: lastRun.status,
      startedAt: lastRun.startedAt,
      finishedAt: lastRun.finishedAt,
      errorCode: lastRun.errorCode,
    }),
  });
}

export function effectiveCapabilityStatus(advertisedStatus, runtimeEvidence) {
  if (advertisedStatus === "unavailable") return "unavailable";
  if (advertisedStatus !== "available") return "unknown";
  if (runtimeEvidence?.status === "denied") return "runtime_denied";
  if (runtimeEvidence?.status === "verified") return "runtime_verified";
  return "advertised";
}

export function buildEffectiveCapabilityView({
  store,
  snapshot,
  sourceType = "vu_moodle",
  sourceAccount,
}) {
  if (!store) throw new TypeError("Jarvis store is required");
  if (!sourceAccount) throw new TypeError("Source account is required");
  const providerCapabilities = snapshot?.capabilities;
  if (!providerCapabilities || typeof providerCapabilities !== "object" || Array.isArray(providerCapabilities)) {
    return Object.freeze({});
  }

  const result = {};
  for (const [name, providerState] of Object.entries(providerCapabilities)) {
    const runtime = getRuntimeCapabilityEvidence({
      store,
      sourceType,
      sourceAccount,
      capability: name,
    });
    const advertisedStatus = providerState?.status || "unknown";
    result[name] = Object.freeze({
      advertisedStatus,
      effectiveStatus: effectiveCapabilityStatus(advertisedStatus, runtime),
      missingFunctions: Array.isArray(providerState?.missing_functions)
        ? [...providerState.missing_functions]
        : [],
      runtimeStatus: runtime.status,
      runtimeScope: runtime.scope,
      lastRuntimeRun: runtime.lastRun,
    });
  }
  return Object.freeze(result);
}
