export function renderAcademicMorningShadowText(model, {
  locale = "en-GB",
  timeZone = "Europe/Vilnius",
} = {}) {
  if (!model || typeof model !== "object") throw new TypeError("morning shadow model is required");

  const lines = [];
  lines.push(`Jarvis Morning Shadow - ${formatDateOnly(model.generatedAtUnix, locale, timeZone)}`);
  lines.push(`Academic: ${displayText(model.academicHealth || model.health, "unknown")} | Freshness: ${displayText(model.freshness, "unknown")}${model.freshnessPolicyId ? ` (${displayText(model.freshnessPolicyId)})` : ""}`);
  lines.push(calendarHealthLine(model));
  lines.push(`Manual: ${displayText(model.manualHealth || "not_connected")}`);
  lines.push(`Work: ${model.summary.actionRequired} action-required | overdue ${model.summary.overdue} | due <24h ${model.summary.dueWithin24Hours} | undated ${model.summary.undatedActions}`);
  renderDeadlineReviewSummary(lines, model.deadlineReview);
  const deadlineReviewTimeZone = "Europe/Vilnius";

  if (model.schedule) renderSchedule(lines, "Schedule:", model.schedule, locale, timeZone, false);
  if (model.referenceSchedule) renderSchedule(lines, "Calendar reference:", model.referenceSchedule, locale, timeZone, true);
  renderManualCommitments(lines, model.manualCommitments, locale, timeZone);
  renderCrossSourceAcademic(lines, model.crossSourceAcademic, locale, timeZone);

  lines.push("");
  lines.push("Next actions:");
  if ((model.nextActions || []).length === 0) {
    lines.push("  None visible in the current academic horizon.");
  } else {
    const reviewByIdentity = deadlineReviewByIdentity(model.deadlineReview);
    model.nextActions.forEach((item, index) => lines.push(`  ${index + 1}. ${actionLine(item, locale, timeZone, reviewByIdentity, deadlineReviewTimeZone)}`));
  }

  if ((model.urgentItems || []).length > 0) {
    lines.push("");
    lines.push("Urgent:");
    const reviewByIdentity = deadlineReviewByIdentity(model.deadlineReview);
    for (const item of model.urgentItems) lines.push(`  ! ${actionLine(item, locale, timeZone, reviewByIdentity, deadlineReviewTimeZone)}`);
  }

  if ((model.announcements || []).length > 0) {
    lines.push("");
    lines.push("Recent announcements:");
    for (const item of model.announcements) {
      const whenUnix = Number.isInteger(item.modifiedUnix) ? item.modifiedUnix : item.createdUnix;
      const when = Number.isInteger(whenUnix) ? formatDateTime(whenUnix, locale, timeZone) : "unknown time";
      lines.push(`  - ${when} | ${displayText(item.courseName, "Unknown course")}: ${displayText(item.title, "Untitled")}`);
    }
  }

  const completion = model.signals?.activityCompletion;
  const updates = model.signals?.courseUpdates;
  if (completion || updates) {
    lines.push("");
    lines.push("Signals:");
    if (completion) {
      lines.push(`  - Moodle completion: ${completion.incomplete}/${completion.totalTracked} tracked incomplete; passed ${completion.passed}, failed ${completion.failed}.`);
    }
    if (updates) {
      lines.push(`  - Course updates: ${updates.total} rolling facts across ${updates.coursesWithUpdates} courses; ${updates.within24Hours} exact-timed within 24h, ${updates.untimedSignals} interval-bounded, ${updates.coverageGaps} coverage gaps.`);
    }
  }

  if ((model.sourceConflicts || []).length > 0) {
    lines.push("");
    lines.push("Source conflicts:");
    for (const item of model.sourceConflicts) {
      const conflict = item?.conflict;
      const hinted = conflict?.titleHint
        ? `${Number.isInteger(conflict.titleHint.day) ? conflict.titleHint.day : "?"}/${Number.isInteger(conflict.titleHint.month) ? conflict.titleHint.month : "?"}`
        : "title date";
      const structured = Number.isInteger(conflict?.structured?.unix)
        ? formatDateTime(conflict.structured.unix, locale, deadlineReviewTimeZone)
        : "unknown structured deadline";
      lines.push(
        `  ! ${displayText(item.courseName, "Unknown course")}: ${displayText(item.name, "Untitled")} | title suggests ${hinted} | structured ${displayText(conflict?.structured?.field, "deadline")} ${structured} | review required; winner not selected`,
      );
    }
  }

  if ((model.limitations || []).length > 0) {
    lines.push("");
    lines.push("Coverage limitations:");
    for (const limitation of model.limitations) {
      const fallback = `${displayText(limitation.source, "source")}:${displayText(limitation.code, "unknown")}`;
      lines.push(`  - ${displayText(limitation.message, fallback)}`);
    }
  }

  lines.push("");
  lines.push("Shadow mode: no external writes or automation replacement authorized.");
  return `${lines.join("\n")}\n`;
}

function calendarHealthLine(model) {
  if (!model.calendarFreshness) return "Calendar: not_connected";
  const policy = model.calendarFreshness.policyId ? ` (${displayText(model.calendarFreshness.policyId)})` : "";
  return `Calendar: ${displayText(model.calendarHealth || "limited")} | Freshness: ${displayText(model.calendarFreshness.state, "unknown")}${policy}`;
}

function renderManualCommitments(lines, manual, locale, timeZone) {
  if (!manual) return;
  if ((manual.required || []).length > 0) {
    lines.push("");
    lines.push("Confirmed commitments:");
    for (const item of manual.required) lines.push(`  - ${manualCommitmentLine(item, locale, timeZone)}`);
    if (manual.totalRequired > manual.required.length) lines.push(`  ... ${manual.totalRequired - manual.required.length} more required commitments not shown.`);
  }
  if ((manual.optional || []).length > 0) {
    lines.push("");
    lines.push("Optional commitments:");
    for (const item of manual.optional) lines.push(`  - ${manualCommitmentLine(item, locale, timeZone)}`);
    if (manual.totalOptional > manual.optional.length) lines.push(`  ... ${manual.totalOptional - manual.optional.length} more optional commitments not shown.`);
  }
  if ((manual.unknownObligation || []).length > 0) {
    lines.push("");
    lines.push("Unclassified commitments:");
    for (const item of manual.unknownObligation) lines.push(`  - ${manualCommitmentLine(item, locale, timeZone)}`);
    if (manual.totalUnknownObligation > manual.unknownObligation.length) lines.push(`  ... ${manual.totalUnknownObligation - manual.unknownObligation.length} more unclassified commitments not shown.`);
  }
}

function renderCrossSourceAcademic(lines, view, locale, timeZone) {
  if (!view || (view.conflicts || []).length === 0) return;
  lines.push("");
  lines.push("Cross-source academic conflicts:");
  for (const item of view.conflicts) {
    const severity = displayText(item.severity, "review").toUpperCase();
    const target = item.courseName
      ? `${displayText(item.courseName)}: ${displayText(item.title, "Untitled")}`
      : displayText(item.title, "Untitled");
    const sources = `${displayText(item.factSourceType, "known")} ↔ ${displayText(item.candidateSourceType, "candidate")}`;
    const change = crossSourceChangeText(item, locale, timeZone);
    lines.push(`  ! [${severity}] ${target} | ${sources} | ${change} | review required`);
  }
  if (view.totalConflicts > view.conflicts.length) {
    lines.push(`  ... ${view.totalConflicts - view.conflicts.length} more cross-source conflicts not shown.`);
  }
}

function crossSourceChangeText(item, locale, timeZone) {
  if (item.changeType === "cancellation") return "cancellation reported";
  if (item.field === "startsUnix" || item.field === "deadlineUnix") {
    const known = Number.isInteger(item.knownValue) ? formatDateTime(item.knownValue, locale, timeZone) : "unknown";
    const candidate = Number.isInteger(item.candidateValue) ? formatDateTime(item.candidateValue, locale, timeZone) : "unknown";
    return `${displayText(item.changeType, "change")}: ${known} → ${candidate} (${displayText(item.direction, "changed")})`;
  }
  if (item.field === "location") {
    return `location: ${displayText(item.knownValue, "unknown")} → ${displayText(item.candidateValue, "unknown")}`;
  }
  return displayText(item.changeType, "conflicting change");
}

function renderSchedule(lines, heading, schedule, locale, timeZone, referenceOnly) {
  lines.push("");
  lines.push(heading);
  if ((schedule.timed || []).length === 0) {
    lines.push(referenceOnly ? "  No timed reference occurrences in the current view." : "  No timed calendar occurrences in the current view.");
  } else {
    for (const item of schedule.timed) lines.push(`  - ${calendarTimedLine(item, locale, timeZone, referenceOnly)}`);
    if (schedule.totalTimed > schedule.timed.length) lines.push(`  ... ${schedule.totalTimed - schedule.timed.length} more timed occurrences not shown.`);
  }

  if ((schedule.allDay || []).length > 0) {
    lines.push(referenceOnly ? "Reference all-day:" : "All-day:");
    for (const item of schedule.allDay) lines.push(`  - ${calendarAllDayLine(item, referenceOnly)}`);
    if (schedule.totalAllDay > schedule.allDay.length) lines.push(`  ... ${schedule.totalAllDay - schedule.allDay.length} more all-day occurrences not shown.`);
  }

  if (!referenceOnly && (schedule.conflicts || []).length > 0) {
    lines.push("Calendar conflicts:");
    for (const conflict of schedule.conflicts) {
      lines.push(`  ! ${formatDateTime(conflict.overlapStartUnix, locale, timeZone)}-${formatTimeOnly(conflict.overlapEndUnix, locale, timeZone)} | ${displayText(conflict.left?.summary, "Untitled")} ↔ ${displayText(conflict.right?.summary, "Untitled")}`);
    }
    if (schedule.totalConflicts > schedule.conflicts.length) lines.push(`  ... ${schedule.totalConflicts - schedule.conflicts.length} more calendar conflicts not shown.`);
  }
}

function actionLine(item, locale, timeZone, reviewByIdentity = new Map(), reviewTimeZone = "Europe/Vilnius") {
  const label = item.kind === "quiz" ? "QUIZ" : "ASSIGNMENT";
  const ordinaryWhen = Number.isInteger(item.timestampUnix) ? formatDateTime(item.timestampUnix, locale, timeZone) : "UNDATED";
  if (item.kind !== "assignment") {
    return `${ordinaryWhen} | ${label} | ${displayText(item.courseName, "Unknown course")}: ${displayText(item.name, "Untitled")}`;
  }

  const review = reviewByIdentity.get(reviewIdentity(item.courseId, item.id));
  if (!review) {
    return `${ordinaryWhen} | ${label} | ${displayText(item.courseName, "Unknown course")}: ${displayText(item.name, "Untitled")}`;
  }

  const when = Number.isInteger(item.timestampUnix)
    ? formatDateTime(item.timestampUnix, locale, reviewTimeZone)
    : "UNDATED";
  const rawTiming = displayText(item.timing, "unknown");
  if (review.planningApplicability === "base_conflict_under_extension") {
    return `BASE DEADLINE CONFLICT — REVIEW REQUIRED | effective extension ${when} | base deadline evidence disputed | raw timing ${rawTiming} | ${label} | ${displayText(item.courseName, "Unknown course")}: ${displayText(item.name, "Untitled")}`;
  }
  if (review.planningApplicability === "applicable_current_effective_deadline") {
    const kind = item.deadlineKind === "cutoff" ? "cutoff" : "due";
    return `DEADLINE CONFLICT — REVIEW REQUIRED | structured/effective ${kind} ${when} | raw timing ${rawTiming} | ${label} | ${displayText(item.courseName, "Unknown course")}: ${displayText(item.name, "Untitled")}`;
  }
  return `DEADLINE WARNING — REVIEW REQUIRED | effective deadline ${when} | raw timing ${rawTiming} | ${label} | ${displayText(item.courseName, "Unknown course")}: ${displayText(item.name, "Untitled")}`;
}

function renderDeadlineReviewSummary(lines, review) {
  if (!review || review.version !== "academic-deadline-review-v1") return;
  const raw = review.rawTemporalActionRequired || {};
  const applicable = review.planningApplicableReview || {};
  const remainder = review.remainderNotPlanningApplicable || {};
  lines.push(
    `Deadline review: raw overdue ${raw.overdue ?? 0}; applicable deadline reviews ${applicable.overdue ?? 0}; remainder ${remainder.overdue ?? 0}; `
    + `raw due <24h ${raw.dueWithin24Hours ?? 0}; applicable reviews ${applicable.dueWithin24Hours ?? 0}; remainder ${remainder.dueWithin24Hours ?? 0}. `
    + "Remainder may still contain unresolved warning evidence.",
  );
}

function deadlineReviewByIdentity(review) {
  const map = new Map();
  if (!review || review.version !== "academic-deadline-review-v1" || !Array.isArray(review.decisions)) return map;
  for (const record of review.decisions) map.set(reviewIdentity(record.courseId, record.assignmentId), record);
  return map;
}

function reviewIdentity(courseId, assignmentId) {
  return `${String(courseId)}::${String(assignmentId)}`;
}

function manualCommitmentLine(item, locale, timeZone) {
  const when = item.allDay
    ? (item.startDate || "UNDATED")
    : Number.isInteger(item.startsUnix)
      ? formatDateTime(item.startsUnix, locale, timeZone)
      : "UNDATED";
  const end = !item.allDay && Number.isInteger(item.endsUnix) && item.endsUnix > item.startsUnix
    ? `-${formatTimeOnly(item.endsUnix, locale, timeZone)}`
    : "";
  const kind = item.kind ? displayText(item.kind).toUpperCase() : "COMMITMENT";
  const course = item.courseName ? ` | ${displayText(item.courseName)}` : "";
  const location = item.location ? ` | ${displayText(item.location)}` : "";
  return `${when}${end} | ${kind} | ${displayText(item.title, "Untitled")}${course}${location}`;
}

function calendarTimedLine(item, locale, timeZone, referenceOnly = false) {
  const start = Number.isInteger(item.startsUnix) ? formatDateTime(item.startsUnix, locale, timeZone) : "unknown start";
  const pointInTime = item.pointInTime === true
    || (Number.isInteger(item.startsUnix) && Number.isInteger(item.endsUnix) && item.startsUnix === item.endsUnix);
  const timePart = pointInTime
    ? `${start} | POINT`
    : `${start}-${Number.isInteger(item.endsUnix) ? formatTimeOnly(item.endsUnix, locale, timeZone) : "unknown end"}`;
  const location = item.location ? ` | ${displayText(item.location)}` : "";
  const attendance = !referenceOnly && item.selfResponseStatus ? ` | ${displayText(item.selfResponseStatus)}` : "";
  const calendar = referenceOnly && item.calendarName ? ` | [${displayText(item.calendarName)}]` : "";
  return `${timePart} | ${displayText(item.summary, "Untitled")}${location}${calendar}${attendance}`;
}

function calendarAllDayLine(item, referenceOnly = false) {
  const range = item.endDateExclusive && item.endDateExclusive !== nextDate(item.startDate)
    ? `${item.startDate}..${item.endDateExclusive} (end exclusive)`
    : item.startDate || "unknown date";
  const calendar = referenceOnly && item.calendarName ? ` | [${displayText(item.calendarName)}]` : "";
  return `${range} | ${displayText(item.summary, "Untitled")}${calendar}`;
}

function displayText(value, fallback = "") {
  if (value === undefined || value === null || value === "") return fallback;
  const text = String(value)
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text || fallback;
}

function nextDate(value) {
  if (typeof value !== "string") return null;
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime())) return null;
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

function formatDateOnly(unix, locale, timeZone) {
  if (!Number.isInteger(unix)) return "unknown date";
  return new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium" }).format(new Date(unix * 1000));
}

function formatDateTime(unix, locale, timeZone) {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(unix * 1000));
}

function formatTimeOnly(unix, locale, timeZone) {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(unix * 1000));
}
