import { sha256 } from "../canonical.js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const OFFSET_DATETIME_RE = /(?:Z|[+-]\d{2}:\d{2})$/i;
const EVENT_STATUSES = new Set(["confirmed", "tentative", "cancelled"]);
const DEFAULT_ACADEMIC_TIME_ZONE = "Europe/Vilnius";

export function normalizeGoogleCalendarOccurrence(event, {
  calendarId,
  calendarName = null,
  calendarTimeZone = null,
} = {}) {
  if (!event || typeof event !== "object") throw new CalendarOccurrenceError("Calendar event payload is invalid", "invalid_calendar_event_shape");
  if (!calendarId || typeof calendarId !== "string") throw new TypeError("calendarId is required");
  if (!event.id || typeof event.id !== "string") throw new CalendarOccurrenceError("Calendar event id is missing", "invalid_calendar_event_shape");
  if (calendarTimeZone !== null && !isValidTimeZone(calendarTimeZone)) {
    throw new CalendarOccurrenceError("Calendar timezone is invalid", "invalid_calendar_timezone");
  }

  const status = EVENT_STATUSES.has(event.status) ? event.status : "unknown";
  const originalStart = normalizeOriginalStart(event.originalStartTime);
  if (event.recurringEventId && !originalStart.identity) {
    throw new CalendarOccurrenceError("Recurring calendar occurrence requires originalStartTime", "invalid_calendar_recurring_identity");
  }
  const timing = status === "cancelled" && (!event.start || !event.end)
    ? normalizeCancelledTiming(originalStart)
    : normalizeTiming(event.start, event.end);
  const selfAttendee = Array.isArray(event.attendees)
    ? event.attendees.find((attendee) => attendee?.self === true)
    : null;
  const updatedUnix = parseOptionalDateTime(event.updated, "updated");
  const providerKey = originalStart.identity
    ? `${calendarId}:${event.id}:${originalStart.identity}`
    : `${calendarId}:${event.id}:single`;

  return Object.freeze({
    providerKey,
    calendarId,
    calendarName: stringOrNull(calendarName),
    calendarTimeZone: stringOrNull(calendarTimeZone),
    eventId: event.id,
    recurringEventId: stringOrNull(event.recurringEventId),
    originalStartDateTime: originalStart.dateTime,
    originalStartDate: originalStart.date,
    summary: stringOrNull(event.summary),
    location: stringOrNull(event.location),
    status,
    eventType: stringOrNull(event.eventType),
    transparency: event.transparency === "transparent" ? "transparent" : event.transparency === "opaque" ? "opaque" : null,
    visibility: stringOrNull(event.visibility),
    htmlLink: safeHttpUrl(event.htmlLink),
    allDay: timing.allDay,
    pointInTime: timing.allDay === false && Number.isInteger(timing.startsUnix) && timing.startsUnix === timing.endsUnix,
    startsUnix: timing.startsUnix,
    endsUnix: timing.endsUnix,
    startDate: timing.startDate,
    endDateExclusive: timing.endDateExclusive,
    startDateTime: timing.startDateTime,
    endDateTime: timing.endDateTime,
    startTimeZone: timing.startTimeZone,
    endTimeZone: timing.endTimeZone,
    selfResponseStatus: stringOrNull(selfAttendee?.responseStatus),
    organizerSelf: event.organizer?.self === true ? true : event.organizer ? false : null,
    sourceUpdatedUnix: updatedUnix,
    descriptionHash: typeof event.description === "string" && normalizeText(event.description).length > 0
      ? sha256(normalizeText(event.description))
      : null,
  });
}

export function calendarOccurrenceTiming(occurrence, nowUnix, {
  defaultTimeZone = DEFAULT_ACADEMIC_TIME_ZONE,
} = {}) {
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");
  if (occurrence?.status === "cancelled") return "cancelled";
  if (occurrence?.allDay) {
    if (!isValidDateOnly(occurrence.startDate) || !isValidDateOnly(occurrence.endDateExclusive)) return "unknown";
    const timeZone = occurrence.calendarTimeZone || defaultTimeZone;
    if (!isValidTimeZone(timeZone)) return "unknown";
    const currentDate = dateOnlyInTimeZone(nowUnix, timeZone);
    if (occurrence.endDateExclusive <= currentDate) return "all_day_ended";
    if (occurrence.startDate <= currentDate) return "all_day_current";
    return "all_day_upcoming";
  }
  if (!Number.isInteger(occurrence?.startsUnix) || !Number.isInteger(occurrence?.endsUnix)) return "unknown";
  if (occurrence.endsUnix <= nowUnix) return "ended";
  if (occurrence.startsUnix <= nowUnix) return "ongoing";
  if (occurrence.startsUnix <= nowUnix + 86_400) return "starts_within_24h";
  return "upcoming";
}

export function isBlockingCalendarOccurrence(occurrence) {
  if (!occurrence || occurrence.status === "cancelled") return false;
  if (occurrence.calendarBlocksTime === false) return false;
  if (occurrence.selfResponseStatus === "declined") return false;
  if (occurrence.allDay !== true && Number.isInteger(occurrence.startsUnix) && Number.isInteger(occurrence.endsUnix)
    && occurrence.endsUnix <= occurrence.startsUnix) return false;
  return occurrence.transparency !== "transparent";
}

export class CalendarOccurrenceError extends Error {
  constructor(message, code = "calendar_occurrence_error") {
    super(message);
    this.name = "CalendarOccurrenceError";
    this.code = code;
  }
}

function normalizeTiming(start, end) {
  if (!start || typeof start !== "object" || !end || typeof end !== "object") {
    throw new CalendarOccurrenceError("Calendar start/end is missing", "invalid_calendar_event_shape");
  }

  if (typeof start.date === "string" || typeof end.date === "string") {
    if (!isValidDateOnly(start.date) || !isValidDateOnly(end.date)) {
      throw new CalendarOccurrenceError("All-day calendar dates are malformed", "invalid_calendar_all_day_date");
    }
    if (end.date <= start.date) {
      throw new CalendarOccurrenceError("All-day calendar end date must be exclusive and after start date", "invalid_calendar_all_day_range");
    }
    return {
      allDay: true,
      startsUnix: null,
      endsUnix: null,
      startDate: start.date,
      endDateExclusive: end.date,
      startDateTime: null,
      endDateTime: null,
      startTimeZone: stringOrNull(start.timeZone),
      endTimeZone: stringOrNull(end.timeZone),
    };
  }

  if (typeof start.dateTime !== "string" || typeof end.dateTime !== "string") {
    throw new CalendarOccurrenceError("Timed calendar event requires dateTime start/end", "invalid_calendar_event_shape");
  }
  const startsUnix = parseRequiredDateTime(start.dateTime, "start.dateTime");
  const endsUnix = parseRequiredDateTime(end.dateTime, "end.dateTime");
  if (endsUnix < startsUnix) {
    throw new CalendarOccurrenceError("Timed calendar event end must not be before start", "invalid_calendar_time_range");
  }
  return {
    allDay: false,
    startsUnix,
    endsUnix,
    startDate: null,
    endDateExclusive: null,
    startDateTime: start.dateTime,
    endDateTime: end.dateTime,
    startTimeZone: stringOrNull(start.timeZone),
    endTimeZone: stringOrNull(end.timeZone),
  };
}

function normalizeCancelledTiming(originalStart) {
  if (originalStart.dateTime) {
    const startsUnix = parseRequiredDateTime(originalStart.dateTime, "originalStartTime.dateTime");
    return {
      allDay: false,
      startsUnix,
      endsUnix: null,
      startDate: null,
      endDateExclusive: null,
      startDateTime: originalStart.dateTime,
      endDateTime: null,
      startTimeZone: null,
      endTimeZone: null,
    };
  }
  if (originalStart.date) {
    return {
      allDay: true,
      startsUnix: null,
      endsUnix: null,
      startDate: originalStart.date,
      endDateExclusive: null,
      startDateTime: null,
      endDateTime: null,
      startTimeZone: null,
      endTimeZone: null,
    };
  }
  return {
    allDay: false,
    startsUnix: null,
    endsUnix: null,
    startDate: null,
    endDateExclusive: null,
    startDateTime: null,
    endDateTime: null,
    startTimeZone: null,
    endTimeZone: null,
  };
}

function normalizeOriginalStart(value) {
  if (!value || typeof value !== "object") return { identity: null, dateTime: null, date: null };
  if (typeof value.dateTime === "string") {
    parseRequiredDateTime(value.dateTime, "originalStartTime.dateTime");
    return { identity: `original-time:${value.dateTime}`, dateTime: value.dateTime, date: null };
  }
  if (typeof value.date === "string") {
    if (!isValidDateOnly(value.date)) throw new CalendarOccurrenceError("Recurring original all-day date is malformed", "invalid_calendar_original_start");
    return { identity: `original-date:${value.date}`, dateTime: null, date: value.date };
  }
  throw new CalendarOccurrenceError("Recurring original start is malformed", "invalid_calendar_original_start");
}

function parseRequiredDateTime(value, field) {
  if (!OFFSET_DATETIME_RE.test(value)) {
    throw new CalendarOccurrenceError(`Calendar ${field} requires an explicit RFC3339 offset`, "calendar_datetime_missing_offset");
  }
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) throw new CalendarOccurrenceError(`Calendar ${field} is malformed`, "invalid_calendar_datetime");
  return Math.floor(millis / 1000);
}

function parseOptionalDateTime(value, field) {
  if (value === undefined || value === null || value === "") return null;
  return parseRequiredDateTime(value, field);
}

function isValidDateOnly(value) {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isValidTimeZone(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function dateOnlyInTimeZone(unix, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(unix * 1000));
  const values = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function safeHttpUrl(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    const url = new URL(value);
    if (!new Set(["http:", "https:"]).has(url.protocol)) return null;
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/token|key|auth|secret/i.test(key)) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return null;
  }
}

function normalizeText(value) {
  return value.replace(/\r\n?/g, "\n").trim();
}

function stringOrNull(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}
