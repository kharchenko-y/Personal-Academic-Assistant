import { assignmentTiming, deadlineKind, effectiveDeadlineUnix } from "./deadlines.js";

export function buildAcademicWorkState({ assignments, submissionStates, nowUnix }) {
  const states = new Map(
    (submissionStates || []).map((state) => [String(state.assignmentId), state]),
  );
  const items = (assignments || []).map((assignment) => {
    const submission = states.get(String(assignment.id)) || null;
    const actionState = deriveActionState(assignment, submission);
    const effectiveDeadline = effectiveDeadlineUnix(assignment, submission);
    return {
      assignmentId: assignment.id,
      courseId: assignment.courseId,
      courseName: assignment.courseName,
      name: assignment.name,
      actionState,
      completionState: submission?.completionState || null,
      providerStatus: submission?.providerStatus || null,
      timing: assignmentTiming(assignment, nowUnix, submission),
      deadlineKind: deadlineKind(assignment, submission),
      effectiveDeadlineUnix: effectiveDeadline,
      dueUnix: assignment.dueUnix || null,
      cutoffUnix: assignment.cutoffUnix || null,
      extensionDueUnix: submission?.extensionDueUnix || null,
      allowsSubmissionsFromUnix: assignment.allowsSubmissionsFromUnix || null,
      canEdit: submission?.canEdit ?? null,
      canSubmit: submission?.canSubmit ?? null,
      graded: submission?.graded ?? null,
      gradeDisplay: submission?.gradeDisplay ?? null,
      noSubmissions: Boolean(assignment.noSubmissions),
    };
  });

  const outstanding = items
    .filter((item) => item.actionState !== "student_complete")
    .sort(compareWorkItems);

  return {
    summary: {
      totalAssignments: items.length,
      actionRequired: items.filter((item) => item.actionState === "action_required").length,
      studentComplete: items.filter((item) => item.actionState === "student_complete").length,
      manualCheck: items.filter((item) => item.actionState === "manual_check").length,
      unknown: items.filter((item) => item.actionState === "unknown").length,
      overdueActionRequired: items.filter((item) => item.actionState === "action_required" && item.timing === "overdue_open").length,
      dueWithin24HoursActionRequired: items.filter((item) => item.actionState === "action_required" && item.timing === "due_within_24h").length,
    },
    outstanding,
  };
}

export function deriveActionState(assignment, submission) {
  if (assignment?.noSubmissions === true) return "manual_check";
  if (!submission) return "unknown";
  if (submission.completionState === "graded" || submission.completionState === "submitted") {
    return "student_complete";
  }
  if (["not_submitted", "draft", "reopened"].includes(submission.completionState)) {
    return "action_required";
  }
  return "unknown";
}

function compareWorkItems(left, right) {
  const actionOrder = { action_required: 0, manual_check: 1, unknown: 2 };
  const timingOrder = { overdue_open: 0, due_within_24h: 1, upcoming: 2, not_open_yet: 3, no_due_date: 4 };
  return (actionOrder[left.actionState] ?? 9) - (actionOrder[right.actionState] ?? 9)
    || (timingOrder[left.timing] ?? 9) - (timingOrder[right.timing] ?? 9)
    || deadlineValue(left) - deadlineValue(right)
    || String(left.courseName || "").localeCompare(String(right.courseName || ""))
    || String(left.name || "").localeCompare(String(right.name || ""));
}

function deadlineValue(item) {
  return Number.isInteger(item.effectiveDeadlineUnix) ? item.effectiveDeadlineUnix : Number.MAX_SAFE_INTEGER;
}
