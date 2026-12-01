import { buildAcademicBrief } from "./brief.js";
import { deriveCourseUpdateFact } from "./course-updates.js";
import { buildAcademicShadowRefreshPlan } from "./shadow-refresh-plan.js";
import { ACADEMIC_FRESHNESS_POLICY, evaluateAcademicFreshness } from "../freshness.js";
import { buildEffectiveCapabilityView, getRuntimeCapabilityEvidence } from "../runtime-capabilities.js";

export function buildLocalAcademicReadModel({
  store,
  account,
  nowUnix,
  horizonDays = 14,
} = {}) {
  if (!store) throw new TypeError("store is required");
  if (!account) throw new TypeError("account is required");
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");

  const identities = Object.fromEntries(
    Object.entries(ACADEMIC_FRESHNESS_POLICY.sources).map(([name, entry]) => [name, identity(account, entry.scope)]),
  );
  identities.grades = identity(account, "active_grade_items");

  const projections = Object.fromEntries(
    Object.entries(identities).map(([name, sourceIdentity]) => [name, store.getProjectionScope(sourceIdentity)]),
  );
  const checkpoints = Object.fromEntries(
    Object.entries(identities)
      .filter(([name]) => name !== "grades")
      .map(([name, sourceIdentity]) => [name, store.getCheckpoint(sourceIdentity)]),
  );

  const courses = payloads(store, identities.courses, "academic_course");
  const assignments = payloads(store, identities.assignments, "academic_assignment");
  const submissionStates = payloads(store, identities.submissions, "academic_submission_state");
  const quizzes = payloads(store, identities.quizzes, "academic_quiz");
  const activityCompletionStates = payloads(store, identities.activityCompletion, "academic_activity_completion");
  const announcements = payloads(store, identities.announcements, "academic_announcement");
  const courseUpdates = store.getCurrentEntities({
    ...identities.courseUpdates,
    entityType: "academic_course_update",
  }).map(deriveCourseUpdateFact);
  const courseUpdateCoverageGaps = payloads(store, identities.courseUpdates, "academic_course_update_gap");
  const capabilitySnapshot = payloads(store, identities.capabilities, "source_capability_snapshot")[0] || null;

  const effectiveCapabilities = buildEffectiveCapabilityView({
    store,
    snapshot: capabilitySnapshot,
    sourceType: identities.capabilities.sourceType,
    sourceAccount: identities.capabilities.sourceAccount,
  });
  const runtimeCapabilities = {
    grades: getRuntimeCapabilityEvidence({
      store,
      sourceType: identities.grades.sourceType,
      sourceAccount: identities.grades.sourceAccount,
      capability: "grades",
    }),
  };
  const freshness = evaluateAcademicFreshness({ projections, checkpoints, nowUnix });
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
  const shadowPlan = buildAcademicShadowRefreshPlan({
    freshness,
    effectiveCapabilities,
    nowUnix,
  });

  return Object.freeze({
    identities: Object.freeze(identities),
    projections: Object.freeze(projections),
    checkpoints: Object.freeze(checkpoints),
    capabilitySnapshot,
    effectiveCapabilities,
    freshness,
    brief,
    shadowPlan,
  });
}

function payloads(store, sourceIdentity, entityType) {
  return store.getCurrentEntities({ ...sourceIdentity, entityType }).map((entity) => entity.payload);
}

function identity(account, scope) {
  return { sourceType: "vu_moodle", sourceAccount: account, scope };
}
