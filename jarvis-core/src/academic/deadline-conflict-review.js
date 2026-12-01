const REVIEW_VERSION = "academic-deadline-review-v1";
const REVIEW_POLICY_ID = "academic-deadline-review-policy-v1";
const ACADEMIC_TIME_ZONE = "Europe/Vilnius";
const REVIEW_ITEM_CAP = 24;
const MAX_DECISIONS = 512;

const APPLICABILITY = Object.freeze([
  "applicable_current_effective_deadline",
  "base_conflict_under_extension",
  "not_applicable_field_mismatch",
  "not_applicable_timestamp_mismatch",
  "not_applicable_invalid_hint",
  "not_applicable_ambiguous_hint",
  "not_applicable_within_calendar_tolerance",
  "not_applicable_invalid_current_deadline",
  "not_applicable_conflict_contract",
]);
const APPLICABILITY_SET = new Set(APPLICABILITY);
const MONTHS = Object.freeze({
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
});
const MONTH_PATTERN = Object.keys(MONTHS).join("|");
const SUPPORTED_HINT = new RegExp(
  String.raw`\buntil\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s+of)?\s+(${MONTH_PATTERN})(?:\s+(\d{4}))?`,
  "ig",
);
const CONTROL_OR_BIDI = /[\p{Cc}\p{Bidi_Control}]/u;
const QUOTES = /["'“”‘’«»]/u;
const TRAILING_ALLOWED = /^[\s.,;:!?)]*$/u;

export const ACADEMIC_DEADLINE_REVIEW_VERSION = REVIEW_VERSION;
export const ACADEMIC_DEADLINE_REVIEW_POLICY_ID = REVIEW_POLICY_ID;
export const ACADEMIC_DEADLINE_REVIEW_TIME_ZONE = ACADEMIC_TIME_ZONE;
export const ACADEMIC_DEADLINE_REVIEW_LIMITS = Object.freeze({
  maxRetainedItems: REVIEW_ITEM_CAP,
  maxDecisions: MAX_DECISIONS,
});
export const ACADEMIC_DEADLINE_REVIEW_APPLICABILITY = APPLICABILITY;

export class AcademicDeadlineReviewError extends Error {
  constructor(code) {
    super(code);
    this.name = "AcademicDeadlineReviewError";
    this.code = code;
  }
}

export function buildAcademicDeadlineReview({
  assignments = [],
  workState,
  sourceConflicts = [],
  generatedAtUnix,
} = {}) {
  if (!Array.isArray(assignments) || !plain(workState) || !Array.isArray(workState.outstanding)
    || !Array.isArray(sourceConflicts) || !positiveOrZeroSafeInteger(generatedAtUnix)) {
    fail("invalid_deadline_review_input");
  }
  if (workState.outstanding.length > MAX_DECISIONS || assignments.length > MAX_DECISIONS) {
    fail("deadline_review_resource_limit");
  }

  const assignmentByIdentity = uniqueMap(assignments, assignmentIdentity, "duplicate_assignment_identity");
  const conflictByIdentity = uniqueMap(sourceConflicts, conflictIdentity, "duplicate_conflict_identity");
  const outstandingByIdentity = uniqueMap(workState.outstanding, workIdentity, "duplicate_work_identity");

  const decisions = [];
  for (const [identity, workItem] of outstandingByIdentity) {
    const conflictRecord = conflictByIdentity.get(identity);
    if (!conflictRecord) continue;
    const assignment = assignmentByIdentity.get(identity);
    if (!assignment || !sameSnapshotIdentity(assignment, conflictRecord, workItem)) {
      fail("deadline_review_snapshot_mismatch");
    }
    decisions.push(buildDecision({ assignment, workItem, conflictRecord }));
  }

  for (const identity of conflictByIdentity.keys()) {
    if (!assignmentByIdentity.has(identity)) fail("deadline_review_snapshot_mismatch");
  }

  decisions.sort(compareReviewDecisions);
  if (decisions.length > MAX_DECISIONS) fail("deadline_review_resource_limit");

  const retainedItems = decisions.slice(0, REVIEW_ITEM_CAP).map(publicReviewRecord);
  const total = decisions.length;
  const retained = retainedItems.length;
  const omitted = total - retained;

  const rawTemporalActionRequired = temporalCounts(workState.outstanding, () => true);
  const applicableIds = new Set(
    decisions
      .filter((record) => record.planningApplicability === "applicable_current_effective_deadline")
      .map((record) => record.identity),
  );
  const planningApplicableReview = temporalCounts(
    workState.outstanding,
    (item) => applicableIds.has(workIdentity(item)),
  );
  const remainderNotPlanningApplicable = {
    overdue: rawTemporalActionRequired.overdue - planningApplicableReview.overdue,
    dueWithin24Hours: rawTemporalActionRequired.dueWithin24Hours - planningApplicableReview.dueWithin24Hours,
  };

  if (remainderNotPlanningApplicable.overdue < 0 || remainderNotPlanningApplicable.dueWithin24Hours < 0) {
    fail("deadline_review_arithmetic_invalid");
  }

  return deepFreeze({
    version: REVIEW_VERSION,
    policyId: REVIEW_POLICY_ID,
    generatedAtUnix,
    scope: "existing_detector_evidence_among_outstanding_assignments_current_local_snapshot",
    academicTimeZone: ACADEMIC_TIME_ZONE,
    maxRetainedItems: REVIEW_ITEM_CAP,
    absenceClaimAllowed: false,
    total,
    retained,
    omitted,
    truncated: omitted > 0,
    rawTemporalActionRequired,
    planningApplicableReview,
    remainderNotPlanningApplicable,
    decisions,
    items: retainedItems,
  });
}

export function planningApplicabilityFor({
  assignment,
  workItem,
  conflict,
} = {}) {
  if (!plain(assignment) || !plain(workItem) || !plain(conflict)) {
    return "not_applicable_conflict_contract";
  }

  const contract = validateConflictContract(conflict);
  if (!contract.valid) return "not_applicable_conflict_contract";

  if (!validUnix(workItem.effectiveDeadlineUnix)) {
    return "not_applicable_invalid_current_deadline";
  }

  if (workItem.deadlineKind === "extension") {
    return "base_conflict_under_extension";
  }

  if (!["due", "cutoff"].includes(workItem.deadlineKind)
    || workItem.deadlineKind !== conflict.structured.field) {
    return "not_applicable_field_mismatch";
  }

  if (workItem.effectiveDeadlineUnix !== conflict.structured.unix) {
    return "not_applicable_timestamp_mismatch";
  }

  const hint = strictTitleHint(assignment.name, workItem.effectiveDeadlineUnix);
  if (hint.state === "invalid") return "not_applicable_invalid_hint";
  if (hint.state === "ambiguous") return "not_applicable_ambiguous_hint";
  if (hint.distanceDays <= 1) return "not_applicable_within_calendar_tolerance";
  return "applicable_current_effective_deadline";
}

function buildDecision({ assignment, workItem, conflictRecord }) {
  const conflict = conflictRecord.conflict;
  const identity = workIdentity(workItem);
  const planningApplicability = planningApplicabilityFor({ assignment, workItem, conflict });
  if (!APPLICABILITY_SET.has(planningApplicability)) fail("deadline_review_applicability_invalid");
  return Object.freeze({
    identity,
    assignmentId: workItem.assignmentId,
    courseId: workItem.courseId,
    courseName: textOrNull(workItem.courseName),
    name: textOrNull(workItem.name),
    actionState: textOrNull(workItem.actionState),
    rawTiming: textOrNull(workItem.timing),
    effectiveDeadlineUnix: integerOrNull(workItem.effectiveDeadlineUnix),
    deadlineKind: textOrNull(workItem.deadlineKind),
    sourceConflictKind: textOrNull(conflict?.kind),
    detectionConfidence: textOrNull(conflict?.confidence),
    planningApplicability,
    reviewRequired: true,
    winnerSelected: false,
    urgencyAdjustmentAuthorized: false,
  });
}

function validateConflictContract(conflict) {
  if (!plain(conflict)
    || conflict.kind !== "title_structured_deadline_conflict"
    || conflict.confidence !== "high"
    || conflict.providerFactPreserved !== true
    || !plain(conflict.structured)
    || !["due", "cutoff"].includes(conflict.structured.field)
    || !validUnix(conflict.structured.unix)
    || !plain(conflict.titleHint)
    || !Number.isInteger(conflict.titleHint.day)
    || !Number.isInteger(conflict.titleHint.month)) {
    return { valid: false };
  }
  return { valid: true };
}

function strictTitleHint(nameValue, structuredUnix) {
  const name = String(nameValue ?? "");
  if (CONTROL_OR_BIDI.test(name)) return { state: "ambiguous" };

  SUPPORTED_HINT.lastIndex = 0;
  const matches = [];
  let match;
  while ((match = SUPPORTED_HINT.exec(name)) !== null) {
    matches.push({
      index: match.index,
      end: SUPPORTED_HINT.lastIndex,
      day: Number(match[1]),
      month: MONTHS[String(match[2]).toLowerCase()],
      year: match[3] === undefined ? null : Number(match[3]),
    });
    if (matches.length > 1) return { state: "ambiguous" };
  }

  if (matches.length !== 1) return { state: "invalid" };
  const hint = matches[0];

  const tail = name.slice(hint.end);
  if (!TRAILING_ALLOWED.test(tail)) return { state: "ambiguous" };

  const nearStart = Math.max(0, hint.index - 8);
  const nearEnd = Math.min(name.length, hint.end + 8);
  if (QUOTES.test(name.slice(nearStart, nearEnd))) return { state: "ambiguous" };

  const structuredDate = localCivilDate(structuredUnix, ACADEMIC_TIME_ZONE);
  if (!structuredDate) return { state: "invalid" };

  if (hint.year !== null) {
    if (!validCivilDate(hint.year, hint.month, hint.day)) return { state: "invalid" };
    return {
      state: "valid",
      distanceDays: Math.abs(civilOrdinal(hint.year, hint.month, hint.day)
        - civilOrdinal(structuredDate.year, structuredDate.month, structuredDate.day)),
    };
  }

  if (hint.month === 2 && hint.day === 29) return { state: "ambiguous" };

  const distances = [];
  for (const year of [structuredDate.year - 1, structuredDate.year, structuredDate.year + 1]) {
    if (!validCivilDate(year, hint.month, hint.day)) continue;
    distances.push(Math.abs(civilOrdinal(year, hint.month, hint.day)
      - civilOrdinal(structuredDate.year, structuredDate.month, structuredDate.day)));
  }
  if (distances.length === 0) return { state: "invalid" };
  return { state: "valid", distanceDays: Math.min(...distances) };
}

function localCivilDate(unix, timeZone) {
  if (!validUnix(unix)) return null;
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(unix * 1000));
    const record = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
    const year = Number(record.year);
    const month = Number(record.month);
    const day = Number(record.day);
    return validCivilDate(year, month, day) ? { year, month, day } : null;
  } catch {
    return null;
  }
}

function validCivilDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)
    || year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() + 1 === month && date.getUTCDate() === day;
}

function civilOrdinal(year, month, day) {
  return Math.trunc(Date.UTC(year, month - 1, day) / 86_400_000);
}

function temporalCounts(items, include) {
  let overdue = 0;
  let dueWithin24Hours = 0;
  for (const item of items) {
    if (item?.actionState !== "action_required" || !include(item)) continue;
    if (item.timing === "overdue_open") overdue += 1;
    if (item.timing === "due_within_24h") dueWithin24Hours += 1;
  }
  return Object.freeze({ overdue, dueWithin24Hours });
}

function publicReviewRecord(record) {
  return Object.freeze({
    assignmentId: record.assignmentId,
    courseId: record.courseId,
    courseName: record.courseName,
    name: record.name,
    actionState: record.actionState,
    rawTiming: record.rawTiming,
    effectiveDeadlineUnix: record.effectiveDeadlineUnix,
    deadlineKind: record.deadlineKind,
    sourceConflictKind: record.sourceConflictKind,
    detectionConfidence: record.detectionConfidence,
    planningApplicability: record.planningApplicability,
    reviewRequired: true,
    winnerSelected: false,
    urgencyAdjustmentAuthorized: false,
  });
}

function compareReviewDecisions(left, right) {
  const applicabilityOrder = left.planningApplicability === "applicable_current_effective_deadline" ? 0 : 1;
  const rightApplicabilityOrder = right.planningApplicability === "applicable_current_effective_deadline" ? 0 : 1;
  const actionOrder = { action_required: 0, manual_check: 1, unknown: 2 };
  const timingOrder = { overdue_open: 0, due_within_24h: 1, upcoming: 2, not_open_yet: 3, no_due_date: 4 };
  return applicabilityOrder - rightApplicabilityOrder
    || (actionOrder[left.actionState] ?? 9) - (actionOrder[right.actionState] ?? 9)
    || (timingOrder[left.rawTiming] ?? 9) - (timingOrder[right.rawTiming] ?? 9)
    || deadlineValue(left) - deadlineValue(right)
    || String(left.courseName ?? "").localeCompare(String(right.courseName ?? ""))
    || String(left.name ?? "").localeCompare(String(right.name ?? ""))
    || String(left.courseId ?? "").localeCompare(String(right.courseId ?? ""))
    || String(left.assignmentId ?? "").localeCompare(String(right.assignmentId ?? ""));
}

function deadlineValue(record) {
  return validUnix(record.effectiveDeadlineUnix) ? record.effectiveDeadlineUnix : Number.MAX_SAFE_INTEGER;
}

function uniqueMap(items, identityFn, duplicateCode) {
  const map = new Map();
  for (const item of items) {
    const identity = identityFn(item);
    if (identity === null) fail("deadline_review_snapshot_mismatch");
    if (map.has(identity)) fail(duplicateCode);
    map.set(identity, item);
  }
  return map;
}

function sameSnapshotIdentity(assignment, conflictRecord, workItem) {
  return String(assignment.id) === String(workItem.assignmentId)
    && String(assignment.courseId) === String(workItem.courseId)
    && String(conflictRecord.assignmentId) === String(workItem.assignmentId)
    && String(conflictRecord.courseId) === String(workItem.courseId)
    && String(assignment.name ?? "") === String(conflictRecord.name ?? "");
}

function assignmentIdentity(item) {
  return stableIdentity(item?.courseId, item?.id);
}
function conflictIdentity(item) {
  return stableIdentity(item?.courseId, item?.assignmentId);
}
function workIdentity(item) {
  return stableIdentity(item?.courseId, item?.assignmentId);
}
function stableIdentity(courseId, assignmentId) {
  if ((typeof courseId !== "string" && typeof courseId !== "number")
    || (typeof assignmentId !== "string" && typeof assignmentId !== "number")) return null;
  return `${String(courseId)}::${String(assignmentId)}`;
}

function validUnix(value) {
  if (!Number.isSafeInteger(value) || value <= 0) return false;
  const milliseconds = value * 1000;
  return Number.isSafeInteger(milliseconds) && Number.isFinite(new Date(milliseconds).getTime());
}

function positiveOrZeroSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}
function integerOrNull(value) {
  return Number.isSafeInteger(value) ? value : null;
}
function textOrNull(value) {
  return value === undefined || value === null ? null : String(value);
}
function plain(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function fail(code) {
  throw new AcademicDeadlineReviewError(code);
}
function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}
