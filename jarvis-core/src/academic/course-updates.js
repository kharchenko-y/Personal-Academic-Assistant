export function deriveCourseUpdateFact(entity) {
  if (!entity || typeof entity !== "object") throw new TypeError("Course-update entity is required");
  const payload = entity.payload && typeof entity.payload === "object" ? entity.payload : entity;
  const evidence = entity.evidence && typeof entity.evidence === "object" ? entity.evidence : {};
  const changedAtUnix = integerOrNull(payload.changedAtUnix);
  const observedSinceUnix = nonNegativeIntegerOrNull(evidence.querySinceUnix);
  const observedUntilUnix = nonNegativeIntegerOrNull(evidence.checkedAtUnix);

  return Object.freeze({
    ...payload,
    changedAtUnix,
    timingPrecision: changedAtUnix === null ? "query_interval" : "provider_timestamp",
    observedSinceUnix,
    observedUntilUnix,
  });
}

export function summarizeCourseUpdates({ updates = [], coverageGaps = [], nowUnix }) {
  if (!Array.isArray(updates)) throw new TypeError("Course updates must be an array");
  if (!Array.isArray(coverageGaps)) throw new TypeError("Course-update coverage gaps must be an array");
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");

  const providerTimed = updates.filter((item) => Number.isInteger(item?.changedAtUnix) && item.changedAtUnix >= 0);
  const untimed = updates.filter((item) => !Number.isInteger(item?.changedAtUnix) || item.changedAtUnix < 0);
  const courseIds = new Set(updates.map((item) => item?.courseId).filter((value) => value !== null && value !== undefined));
  const gapCourseIds = new Set(coverageGaps.map((item) => item?.courseId).filter((value) => value !== null && value !== undefined));

  const within24Hours = providerTimed.filter((item) => inPastWindow(item.changedAtUnix, nowUnix, 86_400)).length;
  const within7Days = providerTimed.filter((item) => inPastWindow(item.changedAtUnix, nowUnix, 7 * 86_400)).length;

  return Object.freeze({
    total: updates.length,
    coursesWithUpdates: courseIds.size,
    providerTimed: providerTimed.length,
    untimedSignals: untimed.length,
    within24Hours,
    within7Days,
    coverageGaps: coverageGaps.length,
    coursesWithCoverageGaps: gapCourseIds.size,
    updateKinds: Object.freeze(groupByKind(updates)),
  });
}

function groupByKind(updates) {
  const groups = new Map();
  for (const item of updates) {
    const name = typeof item?.name === "string" && item.name.trim() ? item.name.trim() : "unknown";
    const current = groups.get(name) || {
      name,
      total: 0,
      providerTimed: 0,
      untimedSignals: 0,
      courseIds: new Set(),
    };
    current.total += 1;
    if (Number.isInteger(item?.changedAtUnix) && item.changedAtUnix >= 0) current.providerTimed += 1;
    else current.untimedSignals += 1;
    if (item?.courseId !== null && item?.courseId !== undefined) current.courseIds.add(item.courseId);
    groups.set(name, current);
  }
  return [...groups.values()]
    .map((group) => Object.freeze({
      name: group.name,
      total: group.total,
      providerTimed: group.providerTimed,
      untimedSignals: group.untimedSignals,
      courses: group.courseIds.size,
    }))
    .sort((left, right) => right.total - left.total || left.name.localeCompare(right.name));
}

function inPastWindow(timestamp, nowUnix, windowSeconds) {
  return timestamp <= nowUnix && timestamp >= nowUnix - windowSeconds;
}

function integerOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

function nonNegativeIntegerOrNull(value) {
  const number = integerOrNull(value);
  return number !== null && number >= 0 ? number : null;
}
