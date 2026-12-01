import {
  calendarOccurrenceTiming,
  isBlockingCalendarOccurrence,
} from "./calendar-occurrences.js";

export function buildCalendarSchedule({
  occurrences = [],
  nowUnix,
  horizonSeconds = 14 * 86_400,
} = {}) {
  if (!Array.isArray(occurrences)) throw new TypeError("occurrences must be an array");
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");
  if (!Number.isInteger(horizonSeconds) || horizonSeconds < 0 || horizonSeconds > 90 * 86_400) {
    throw new RangeError("horizonSeconds must be between 0 and 90 days");
  }

  const horizonEndUnix = nowUnix + horizonSeconds;
  const timed = [];
  const allDay = [];
  const cancelled = [];
  const ended = [];
  const unknown = [];

  for (const occurrence of occurrences) {
    const timing = calendarOccurrenceTiming(occurrence, nowUnix);
    const item = Object.freeze({
      ...occurrence,
      timing,
      blocking: isBlockingCalendarOccurrence(occurrence),
    });

    if (timing === "cancelled") {
      cancelled.push(item);
      continue;
    }
    if (timing === "ended" || timing === "all_day_ended") {
      ended.push(item);
      continue;
    }
    if (timing === "unknown") {
      unknown.push(item);
      continue;
    }
    if (timing === "all_day_current" || timing === "all_day_upcoming") {
      allDay.push(item);
      continue;
    }
    if (Number.isInteger(item.startsUnix) && item.startsUnix <= horizonEndUnix) timed.push(item);
  }

  timed.sort(compareTimed);
  allDay.sort(compareAllDay);
  cancelled.sort(compareProviderKey);
  ended.sort(compareEnded);
  unknown.sort(compareProviderKey);

  const conflicts = detectTimedCalendarConflicts(timed);
  return Object.freeze({
    generatedAtUnix: nowUnix,
    horizonSeconds,
    summary: Object.freeze({
      totalInput: occurrences.length,
      timedVisible: timed.length,
      allDayVisible: allDay.length,
      allDayCurrent: allDay.filter((item) => item.timing === "all_day_current").length,
      allDayUpcoming: allDay.filter((item) => item.timing === "all_day_upcoming").length,
      cancelled: cancelled.length,
      ended: ended.length,
      unknown: unknown.length,
      blockingTimedVisible: timed.filter((item) => item.blocking).length,
      timedConflicts: conflicts.length,
    }),
    timed: Object.freeze(timed),
    allDay: Object.freeze(allDay),
    cancelled: Object.freeze(cancelled),
    ended: Object.freeze(ended),
    unknown: Object.freeze(unknown),
    conflicts: Object.freeze(conflicts),
  });
}

export function detectTimedCalendarConflicts(occurrences = []) {
  if (!Array.isArray(occurrences)) throw new TypeError("occurrences must be an array");
  const blocking = occurrences
    .filter((item) => item && item.allDay !== true && isBlockingCalendarOccurrence(item)
      && Number.isInteger(item.startsUnix) && Number.isInteger(item.endsUnix))
    .sort(compareTimed);
  const conflicts = [];

  for (let leftIndex = 0; leftIndex < blocking.length; leftIndex += 1) {
    const left = blocking[leftIndex];
    for (let rightIndex = leftIndex + 1; rightIndex < blocking.length; rightIndex += 1) {
      const right = blocking[rightIndex];
      if (right.startsUnix >= left.endsUnix) break;
      const overlapStartUnix = Math.max(left.startsUnix, right.startsUnix);
      const overlapEndUnix = Math.min(left.endsUnix, right.endsUnix);
      if (overlapEndUnix <= overlapStartUnix) continue;
      conflicts.push(Object.freeze({
        key: conflictKey(left, right),
        leftProviderKey: left.providerKey || null,
        rightProviderKey: right.providerKey || null,
        overlapStartUnix,
        overlapEndUnix,
        overlapSeconds: overlapEndUnix - overlapStartUnix,
        left: compactOccurrence(left),
        right: compactOccurrence(right),
      }));
    }
  }

  return conflicts.sort((left, right) => left.overlapStartUnix - right.overlapStartUnix
    || left.key.localeCompare(right.key));
}

function compactOccurrence(item) {
  return Object.freeze({
    providerKey: item.providerKey || null,
    calendarId: item.calendarId || null,
    eventId: item.eventId || null,
    summary: item.summary || null,
    location: item.location || null,
    status: item.status || null,
    selfResponseStatus: item.selfResponseStatus || null,
    startsUnix: item.startsUnix,
    endsUnix: item.endsUnix,
  });
}

function conflictKey(left, right) {
  const keys = [String(left.providerKey || left.eventId || "left"), String(right.providerKey || right.eventId || "right")].sort();
  return `${keys[0]}::${keys[1]}`;
}

function compareTimed(left, right) {
  return (left.startsUnix ?? Number.MAX_SAFE_INTEGER) - (right.startsUnix ?? Number.MAX_SAFE_INTEGER)
    || (left.endsUnix ?? Number.MAX_SAFE_INTEGER) - (right.endsUnix ?? Number.MAX_SAFE_INTEGER)
    || compareProviderKey(left, right);
}

function compareAllDay(left, right) {
  return String(left.startDate || "").localeCompare(String(right.startDate || ""))
    || String(left.endDateExclusive || "").localeCompare(String(right.endDateExclusive || ""))
    || compareProviderKey(left, right);
}

function compareEnded(left, right) {
  if (left.allDay && right.allDay) return compareAllDay(left, right);
  if (!left.allDay && !right.allDay) return compareTimed(left, right);
  return left.allDay ? 1 : -1;
}

function compareProviderKey(left, right) {
  return String(left?.providerKey || left?.eventId || "").localeCompare(String(right?.providerKey || right?.eventId || ""));
}
