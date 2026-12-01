import { evaluateAcademicFreshness, freshnessLimitations } from "../freshness.js";
import { summarizeCourseUpdates } from "./course-updates.js";
import { buildAcademicWorkState } from "./work-state.js";
import { quizTiming } from "./quizzes.js";
import { detectAssignmentDeadlineConflict } from "./source-conflicts.js";
import { buildAcademicDeadlineReview } from "./deadline-conflict-review.js";

export function buildAcademicBrief({
  courses = [],
  assignments = [],
  submissionStates = [],
  quizzes = [],
  activityCompletionStates = [],
  announcements = [],
  courseUpdates = [],
  courseUpdateCoverageGaps = [],
  capabilitySnapshot = null,
  runtimeCapabilities = {},
  projections = {},
  checkpoints = {},
  nowUnix,
  horizonDays = 14,
  maxItems = 12,
}) {
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 90) {
    throw new RangeError("horizonDays must be between 1 and 90");
  }
  if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > 100) {
    throw new RangeError("maxItems must be between 1 and 100");
  }

  const work = buildAcademicWorkState({ assignments, submissionStates, nowUnix });
  const assignmentById = new Map(assignments.map((assignment) => [String(assignment.id), assignment]));
  const conflicts = assignments
    .map((assignment) => ({ assignment, conflict: detectAssignmentDeadlineConflict(assignment) }))
    .filter(({ conflict }) => conflict)
    .map(({ assignment, conflict }) => ({
      assignmentId: assignment.id,
      courseId: assignment.courseId,
      courseName: assignment.courseName,
      name: assignment.name,
      conflict,
    }));

  const deadlineReview = buildAcademicDeadlineReview({
    assignments,
    workState: work,
    sourceConflicts: conflicts,
    generatedAtUnix: nowUnix,
  });

  const horizonEnd = nowUnix + horizonDays * 86_400;
  const assignmentItems = work.outstanding.map((item) => ({
    kind: "assignment",
    id: item.assignmentId,
    courseId: item.courseId,
    courseName: item.courseName,
    name: item.name,
    actionState: item.actionState,
    timing: item.timing,
    timestampUnix: item.effectiveDeadlineUnix || null,
    opensUnix: item.allowsSubmissionsFromUnix || null,
    effectiveDeadlineUnix: item.effectiveDeadlineUnix,
    deadlineKind: item.deadlineKind,
    completionState: item.completionState,
    providerStatus: item.providerStatus,
    sourceConflict: detectAssignmentDeadlineConflict(assignmentById.get(String(item.assignmentId))),
  }));

  const quizItems = quizzes
    .map((quiz) => ({
      kind: "quiz",
      id: quiz.id,
      courseId: quiz.courseId,
      courseName: quiz.courseName,
      name: quiz.name,
      timing: quizTiming(quiz, nowUnix),
      timestampUnix: quiz.closesUnix || quiz.opensUnix || null,
      opensUnix: quiz.opensUnix || null,
      closesUnix: quiz.closesUnix || null,
      timeLimitSeconds: quiz.timeLimitSeconds ?? null,
      attemptsAllowed: quiz.attemptsAllowed ?? null,
    }))
    .filter((quiz) => quiz.timing !== "closed_since_refresh");

  const datedAssignmentItems = assignmentItems.filter((item) => Number.isInteger(item.effectiveDeadlineUnix));
  const allUndatedActions = assignmentItems
    .filter((item) => item.effectiveDeadlineUnix === null)
    .sort(compareUndatedActions);
  const undatedActions = allUndatedActions.slice(0, maxItems);
  const nextItems = [...datedAssignmentItems, ...quizItems]
    .filter((item) => item.timestampUnix !== null && item.timestampUnix <= horizonEnd)
    .sort(compareBriefItems)
    .slice(0, maxItems);

  const allAnnouncements = [...announcements].sort(compareAnnouncements);
  const recentAnnouncements = allAnnouncements.slice(0, maxItems);
  const announcementsWithin24Hours = allAnnouncements.filter((item) => announcementTimestamp(item) >= nowUnix - 86_400).length;
  const announcementsWithin7Days = allAnnouncements.filter((item) => announcementTimestamp(item) >= nowUnix - 7 * 86_400).length;
  const courseUpdateSignal = summarizeCourseUpdates({
    updates: courseUpdates,
    coverageGaps: courseUpdateCoverageGaps,
    nowUnix,
  });

  const coverage = {
    courses: projectionStatus(projections.courses),
    assignments: projectionStatus(projections.assignments),
    submissions: projectionStatus(projections.submissions),
    quizzes: projectionStatus(projections.quizzes),
    capabilities: projectionStatus(projections.capabilities),
    calendar: capabilityStatus(capabilitySnapshot, "upcoming"),
  };
  if (Object.hasOwn(projections, "grades") || runtimeCapabilities.grades) {
    coverage.grades = runtimeCapabilities.grades?.status === "denied"
      ? "runtime_denied"
      : projectionStatus(projections.grades);
  }
  if (Object.hasOwn(projections, "activityCompletion")) {
    coverage.activityCompletion = projectionStatus(projections.activityCompletion);
  }
  if (Object.hasOwn(projections, "announcements")) {
    coverage.announcements = projectionStatus(projections.announcements);
  }
  if (Object.hasOwn(projections, "courseUpdates")) {
    coverage.courseUpdates = projectionStatus(projections.courseUpdates);
  }

  const dataFreshness = evaluateAcademicFreshness({ projections, checkpoints, nowUnix });
  const completion = summarizeCompletion(activityCompletionStates);
  const limitations = [];
  if (coverage.calendar === "unavailable") {
    limitations.push({
      source: "moodle_calendar",
      code: "capability_unavailable",
      message: "Moodle calendar upcoming events are unavailable to the current token; absence from this brief does not prove that no calendar-only event exists.",
    });
  } else if (coverage.calendar === "unknown") {
    limitations.push({
      source: "moodle_calendar",
      code: "capability_unknown",
      message: "Moodle calendar capability is unknown; calendar-only events are not represented with verified coverage.",
    });
  }
  if (coverage.grades === "runtime_denied") {
    limitations.push({
      source: "grades",
      code: "runtime_capability_denied",
      message: "Moodle advertises the gradebook function, but the latest real grade read was denied by the provider; grades are not represented in this brief.",
    });
  }
  for (const [source, status] of Object.entries(coverage)) {
    if (source === "calendar" || status === "runtime_denied") continue;
    if (status === "stale" || status === "uninitialized") {
      limitations.push({
        source,
        code: status === "stale" ? "projection_stale" : "projection_uninitialized",
        message: `${source} projection is ${status}.`,
      });
    }
  }
  limitations.push(...freshnessLimitations(dataFreshness));

  return {
    generatedAtUnix: nowUnix,
    horizonDays,
    freshness: dataFreshness.state,
    freshnessPolicyId: dataFreshness.policyId,
    sourceFreshness: dataFreshness.sources,
    coverage,
    summary: {
      activeCourses: courses.length,
      totalAssignments: work.summary.totalAssignments,
      actionRequired: work.summary.actionRequired,
      studentComplete: work.summary.studentComplete,
      manualCheck: work.summary.manualCheck,
      unknownWork: work.summary.unknown,
      overdueActionRequired: work.summary.overdueActionRequired,
      dueWithin24HoursActionRequired: work.summary.dueWithin24HoursActionRequired,
      undatedActionRequired: allUndatedActions.filter((item) => item.actionState === "action_required").length,
      activeQuizzes: quizItems.length,
      quizzesClosingWithin24Hours: quizItems.filter((quiz) => quiz.timing === "closing_within_24h").length,
      recentAnnouncements: allAnnouncements.length,
      announcementsWithin24Hours,
      announcementsWithin7Days,
      recentCourseUpdates: courseUpdateSignal.total,
      providerTimedCourseUpdates: courseUpdateSignal.providerTimed,
      untimedCourseUpdateSignals: courseUpdateSignal.untimedSignals,
      providerTimedCourseUpdatesWithin24Hours: courseUpdateSignal.within24Hours,
      providerTimedCourseUpdatesWithin7Days: courseUpdateSignal.within7Days,
      courseUpdateCoverageGaps: courseUpdateSignal.coverageGaps,
      sourceConflictCandidates: conflicts.length,
    },
    attention: {
      overdueAssignments: assignmentItems.filter((item) => item.actionState === "action_required" && item.timing === "overdue_open").length,
      assignmentsDueWithin24Hours: assignmentItems.filter((item) => item.actionState === "action_required" && item.timing === "due_within_24h").length,
      undatedActions: allUndatedActions.length,
      quizzesClosingWithin24Hours: quizItems.filter((item) => item.timing === "closing_within_24h").length,
      announcementsWithin24Hours,
      sourceConflicts: conflicts.length,
    },
    activityCompletion: completion,
    courseUpdates: courseUpdateSignal,
    recentAnnouncements,
    nextItems,
    undatedActions,
    sourceConflicts: conflicts,
    deadlineReview,
    limitations,
  };
}

function summarizeCompletion(states) {
  const summary = {
    totalTracked: states.length,
    incomplete: 0,
    complete: 0,
    passed: 0,
    failed: 0,
    unknown: 0,
    automatic: 0,
    manual: 0,
  };
  for (const state of states) {
    if (state?.state === "incomplete") summary.incomplete += 1;
    else if (state?.state === "complete") summary.complete += 1;
    else if (state?.state === "complete_pass") summary.passed += 1;
    else if (state?.state === "complete_fail") summary.failed += 1;
    else summary.unknown += 1;

    if (state?.tracking === "automatic") summary.automatic += 1;
    if (state?.tracking === "manual") summary.manual += 1;
  }
  return summary;
}

function projectionStatus(projection) {
  const status = projection?.status;
  return ["verified", "stale", "uninitialized"].includes(status) ? status : "uninitialized";
}

function capabilityStatus(snapshot, capability) {
  const status = snapshot?.capabilities?.[capability]?.status;
  return ["available", "unavailable", "unknown"].includes(status) ? status : "unknown";
}

function compareBriefItems(left, right) {
  const urgency = {
    overdue_open: 0,
    due_within_24h: 1,
    closing_within_24h: 1,
    open: 2,
    upcoming: 3,
    not_open_yet: 4,
    open_no_close: 5,
  };
  return (urgency[left.timing] ?? 9) - (urgency[right.timing] ?? 9)
    || timestampValue(left) - timestampValue(right)
    || String(left.courseName || "").localeCompare(String(right.courseName || ""))
    || String(left.name || "").localeCompare(String(right.name || ""));
}

function compareUndatedActions(left, right) {
  const stateOrder = { action_required: 0, manual_check: 1, unknown: 2 };
  const timingOrder = { no_due_date: 0, not_open_yet: 1 };
  return (stateOrder[left.actionState] ?? 9) - (stateOrder[right.actionState] ?? 9)
    || (timingOrder[left.timing] ?? 9) - (timingOrder[right.timing] ?? 9)
    || String(left.courseName || "").localeCompare(String(right.courseName || ""))
    || String(left.name || "").localeCompare(String(right.name || ""));
}

function compareAnnouncements(left, right) {
  return announcementTimestamp(right) - announcementTimestamp(left)
    || String(left.courseName || "").localeCompare(String(right.courseName || ""))
    || String(left.title || "").localeCompare(String(right.title || ""));
}

function announcementTimestamp(item) {
  return Number.isInteger(item?.modifiedUnix) ? item.modifiedUnix
    : Number.isInteger(item?.createdUnix) ? item.createdUnix
      : 0;
}

function timestampValue(item) {
  return Number.isInteger(item.timestampUnix) ? item.timestampUnix : Number.MAX_SAFE_INTEGER;
}
