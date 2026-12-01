import { durationLabel } from "../freshness.js";

export function renderAcademicBriefText(brief, { locale = "en-GB" } = {}) {
  if (!brief || typeof brief !== "object") throw new TypeError("brief is required");
  const lines = [];
  lines.push(`Jarvis Academic Brief - next ${brief.horizonDays} days`);
  lines.push(`Freshness: ${brief.freshness}${brief.freshnessPolicyId ? ` (policy ${brief.freshnessPolicyId})` : ""}`);
  if (brief.sourceFreshness) lines.push(`Source freshness: ${sourceFreshnessText(brief.sourceFreshness)}`);
  lines.push(`Coverage: ${coverageText(brief.coverage)}`);
  lines.push("");
  lines.push(`Courses: ${brief.summary.activeCourses} | Assignments: ${brief.summary.totalAssignments} | Action required: ${brief.summary.actionRequired} | Complete: ${brief.summary.studentComplete} | Active quizzes: ${brief.summary.activeQuizzes}`);
  lines.push(`Attention: overdue ${brief.attention.overdueAssignments}, due within 24h ${brief.attention.assignmentsDueWithin24Hours}, undated ${brief.attention.undatedActions}, quiz closing within 24h ${brief.attention.quizzesClosingWithin24Hours}, announcements within 24h ${brief.attention.announcementsWithin24Hours ?? 0}, source conflicts ${brief.attention.sourceConflicts}`);
  renderDeadlineReviewSummary(lines, brief.deadlineReview);

  if (brief.activityCompletion && brief.coverage?.activityCompletion) {
    const c = brief.activityCompletion;
    lines.push(`Moodle completion signal: tracked ${c.totalTracked}, incomplete ${c.incomplete}, complete ${c.complete}, passed ${c.passed}, failed ${c.failed}, unknown ${c.unknown} (manual ${c.manual}, automatic ${c.automatic}).`);
  }
  if (brief.coverage?.announcements) {
    lines.push(`Moodle announcements signal: recent ${brief.summary.recentAnnouncements ?? 0}, within 24h ${brief.summary.announcementsWithin24Hours ?? 0}, within 7d ${brief.summary.announcementsWithin7Days ?? 0}.`);
  }
  if (brief.courseUpdates && brief.coverage?.courseUpdates) {
    const u = brief.courseUpdates;
    lines.push(`Moodle course-update signal: rolling ${u.total} facts across ${u.coursesWithUpdates} courses; exact-timed ${u.providerTimed} (${u.within24Hours} within 24h, ${u.within7Days} within 7d), interval-bounded untimed ${u.untimedSignals}; coverage gaps ${u.coverageGaps} across ${u.coursesWithCoverageGaps} courses.`);
    if (Array.isArray(u.updateKinds) && u.updateKinds.length > 0) {
      lines.push(`Course-update kinds: ${u.updateKinds.slice(0, 6).map((item) => `${item.name}=${item.total}`).join(", ")}.`);
    }
  }

  lines.push("");
  lines.push("Next dated items:");
  if (brief.nextItems.length === 0) {
    lines.push("  None in this horizon.");
  } else {
    const reviewByIdentity = deadlineReviewByIdentity(brief.deadlineReview);
    for (const item of brief.nextItems) lines.push(`  ${datedItemLine(item, locale, reviewByIdentity)}`);
  }

  lines.push("");
  lines.push("Undated actions:");
  if (brief.undatedActions.length === 0) {
    lines.push("  None.");
  } else {
    for (const item of brief.undatedActions) {
      lines.push(`  - ${item.courseName}: ${item.name}${futureOpenText(item, brief.generatedAtUnix, locale)}`);
    }
  }

  if (Array.isArray(brief.recentAnnouncements) && brief.recentAnnouncements.length > 0) {
    lines.push("");
    lines.push("Recent announcements:");
    for (const item of brief.recentAnnouncements) {
      const whenUnix = Number.isInteger(item.modifiedUnix) ? item.modifiedUnix : item.createdUnix;
      const when = Number.isInteger(whenUnix) ? formatUnix(whenUnix, locale) : "unknown time";
      lines.push(`  - ${when} | ${item.courseName}: ${item.title}`);
      if (item.messagePreview) lines.push(`    ${item.messagePreview}`);
    }
  }

  if (brief.sourceConflicts.length > 0) {
    lines.push("");
    lines.push("Source conflicts:");
    for (const item of brief.sourceConflicts) {
      const conflict = item.conflict;
      const hinted = conflict?.titleHint ? `${conflict.titleHint.day}/${conflict.titleHint.month}` : "title date";
      const timeZone = brief.deadlineReview?.academicTimeZone || "Europe/Vilnius";
      const structured = conflict?.structured?.iso ? formatIso(conflict.structured.iso, locale, timeZone) : "structured deadline";
      lines.push(`  ! ${item.courseName}: ${item.name} - title suggests ${hinted}, Moodle ${conflict?.structured?.field || "deadline"} is ${structured}. Provider fact preserved; winner not selected.`);
    }
  }

  if (brief.limitations.length > 0) {
    lines.push("");
    lines.push("Limitations:");
    for (const limitation of brief.limitations) lines.push(`  - ${limitation.message}`);
  }

  return `${lines.join("\n")}\n`;
}

function coverageText(coverage = {}) {
  return Object.entries(coverage).map(([name, status]) => `${name}=${status}`).join(", ");
}

function sourceFreshnessText(sources = {}) {
  return Object.entries(sources).map(([name, source]) => {
    const age = Number.isInteger(source.ageSeconds) ? `${ageLabel(source.ageSeconds)}/${durationLabel(source.maxAgeSeconds)}` : durationLabel(source.maxAgeSeconds);
    return `${name}=${source.state} (${age})`;
  }).join(", ");
}

function ageLabel(seconds) {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) {
    const hours = Math.floor(seconds / 3_600);
    const minutes = Math.floor((seconds % 3_600) / 60);
    return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
  }
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  return hours > 0 ? `${days}d${hours}h` : `${days}d`;
}

function datedItemLine(item, locale, reviewByIdentity = new Map()) {
  const when = item.timestampUnix ? formatUnix(item.timestampUnix, locale) : "no timestamp";
  const label = item.kind === "quiz" ? "QUIZ" : "ASSIGNMENT";
  if (item.kind !== "assignment") return `- ${when} | ${label} | ${item.courseName}: ${item.name}`;

  const review = reviewByIdentity.get(reviewIdentity(item.courseId, item.id));
  if (!review) return `- ${when} | ${label} | ${item.courseName}: ${item.name}`;

  const timeZone = "Europe/Vilnius";
  const reviewWhen = Number.isInteger(item.timestampUnix)
    ? formatUnix(item.timestampUnix, locale, timeZone)
    : "no timestamp";
  const rawTiming = item.timing || "unknown";
  if (review.planningApplicability === "base_conflict_under_extension") {
    return `- BASE DEADLINE CONFLICT — REVIEW REQUIRED | effective extension ${reviewWhen} | base deadline evidence disputed | raw timing ${rawTiming} | ${label} | ${item.courseName}: ${item.name}`;
  }
  if (review.planningApplicability === "applicable_current_effective_deadline") {
    const kind = item.deadlineKind === "cutoff" ? "cutoff" : "due";
    return `- DEADLINE CONFLICT — REVIEW REQUIRED | structured/effective ${kind} ${reviewWhen} | raw timing ${rawTiming} | ${label} | ${item.courseName}: ${item.name}`;
  }
  return `- DEADLINE WARNING — REVIEW REQUIRED | effective deadline ${reviewWhen} | raw timing ${rawTiming} | ${label} | ${item.courseName}: ${item.name}`;
}

function futureOpenText(item, generatedAtUnix, locale) {
  if (!Number.isInteger(item.opensUnix) || !Number.isInteger(generatedAtUnix)) return "";
  return item.opensUnix > generatedAtUnix ? ` (opens ${formatUnix(item.opensUnix, locale)})` : "";
}

function formatUnix(unix, locale, timeZone = undefined) {
  return formatDate(new Date(unix * 1000), locale, timeZone);
}

function formatIso(iso, locale, timeZone = undefined) {
  return formatDate(new Date(iso), locale, timeZone);
}

function formatDate(date, locale, timeZone = undefined) {
  if (!Number.isFinite(date.getTime())) return "invalid date";
  return new Intl.DateTimeFormat(locale, {
    ...(timeZone ? { timeZone } : {}),
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function renderDeadlineReviewSummary(lines, review) {
  if (!review || review.version !== "academic-deadline-review-v1") return;
  const raw = review.rawTemporalActionRequired || {};
  const applicable = review.planningApplicableReview || {};
  const remainder = review.remainderNotPlanningApplicable || {};
  lines.push(
    `Deadline review: raw overdue ${raw.overdue ?? 0}; applicable deadline reviews ${applicable.overdue ?? 0}; remainder ${remainder.overdue ?? 0}; `
    + `raw due within 24h ${raw.dueWithin24Hours ?? 0}; applicable reviews ${applicable.dueWithin24Hours ?? 0}; remainder ${remainder.dueWithin24Hours ?? 0}. `
    + "Remainder is not a conflict-free or date-confirmed claim.",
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
