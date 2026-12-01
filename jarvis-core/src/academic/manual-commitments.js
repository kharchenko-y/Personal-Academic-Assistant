const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const OFFSET_DATETIME_RE = /(?:Z|[+-]\d{2}:\d{2})$/i;
const DOMAINS = new Set(["academic", "admin", "personal"]);
const KINDS = new Set(["exam", "resit", "appointment", "deadline", "event", "task"]);
const OBLIGATIONS = new Set(["required", "optional", "unknown"]);
const STATUSES = new Set(["active", "completed", "cancelled"]);
const DEFAULT_TIME_ZONE = "Europe/Vilnius";

export function normalizeManualCommitment(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ManualCommitmentError("Manual commitment must be an object", "invalid_manual_commitment");
  }
  const id = safeId(value.id);
  const title = boundedString(value.title, "title", 240, true);
  const domain = enumValue(value.domain ?? "academic", DOMAINS, "domain");
  const kind = enumValue(value.kind ?? "event", KINDS, "kind");
  const obligation = enumValue(value.obligation ?? "required", OBLIGATIONS, "obligation");
  const status = enumValue(value.status ?? "active", STATUSES, "status");
  const confirmedAtUnix = parseRequiredDateTime(value.confirmedAt, "confirmedAt");
  const timeZone = value.timeZone === undefined || value.timeZone === null || value.timeZone === ""
    ? null
    : validateTimeZone(value.timeZone);
  const timing = normalizeTiming(value);

  return Object.freeze({
    id,
    title,
    domain,
    kind,
    obligation,
    status,
    courseName: boundedString(value.courseName, "courseName", 200, false),
    location: boundedString(value.location, "location", 240, false),
    sourceLabel: boundedString(value.sourceLabel, "sourceLabel", 160, false),
    timeZone,
    confirmedAtUnix,
    allDay: timing.allDay,
    pointInTime: timing.pointInTime,
    startsUnix: timing.startsUnix,
    endsUnix: timing.endsUnix,
    startDate: timing.startDate,
    endDateExclusive: timing.endDateExclusive,
  });
}

export function commitmentTimingState(commitment, nowUnix, {
  defaultTimeZone = DEFAULT_TIME_ZONE,
} = {}) {
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");
  if (!isValidTimeZone(defaultTimeZone)) throw new TypeError("defaultTimeZone is invalid");
  if (!commitment || commitment.status === "cancelled") return "cancelled";
  if (commitment.status === "completed") return "completed";
  if (commitment.allDay) {
    if (!isValidDateOnly(commitment.startDate) || !isValidDateOnly(commitment.endDateExclusive)) return "unknown";
    const timeZone = commitment.timeZone || defaultTimeZone;
    if (!isValidTimeZone(timeZone)) return "unknown";
    const today = dateOnlyInTimeZone(nowUnix, timeZone);
    if (commitment.endDateExclusive <= today) return "ended";
    if (commitment.startDate <= today) return "current";
    return "upcoming";
  }
  if (!Number.isInteger(commitment.startsUnix)) return "undated";
  if (Number.isInteger(commitment.endsUnix) && commitment.endsUnix > commitment.startsUnix && commitment.endsUnix <= nowUnix) return "ended";
  if (commitment.startsUnix <= nowUnix && Number.isInteger(commitment.endsUnix) && commitment.endsUnix > nowUnix) return "ongoing";
  if (commitment.startsUnix < nowUnix && (!Number.isInteger(commitment.endsUnix) || commitment.endsUnix === commitment.startsUnix)) return "ended";
  if (commitment.startsUnix <= nowUnix + 86_400) return "within_24h";
  return "upcoming";
}

export function activeManualCommitments(commitments, nowUnix, {
  defaultTimeZone = DEFAULT_TIME_ZONE,
} = {}) {
  if (!Array.isArray(commitments)) throw new TypeError("commitments must be an array");
  if (!isValidTimeZone(defaultTimeZone)) throw new TypeError("defaultTimeZone is invalid");
  return Object.freeze(commitments
    .map((item) => Object.freeze({ ...item, timing: commitmentTimingState(item, nowUnix, { defaultTimeZone }) }))
    .filter((item) => !["cancelled", "completed", "ended"].includes(item.timing))
    .sort((left, right) => compareCommitments(left, right, defaultTimeZone)));
}

export class ManualCommitmentError extends Error {
  constructor(message, code = "manual_commitment_error") {
    super(message);
    this.name = "ManualCommitmentError";
    this.code = code;
  }
}

function normalizeTiming(value) {
  const hasDate = value.startDate !== undefined || value.endDateExclusive !== undefined;
  const hasDateTime = value.startsAt !== undefined || value.endsAt !== undefined;
  if (hasDate && hasDateTime) {
    throw new ManualCommitmentError("Manual commitment cannot mix date-only and timed fields", "invalid_manual_commitment_timing");
  }
  if (hasDate) {
    if (!isValidDateOnly(value.startDate) || !isValidDateOnly(value.endDateExclusive)) {
      throw new ManualCommitmentError("Manual commitment all-day dates are malformed", "invalid_manual_commitment_date");
    }
    if (value.endDateExclusive <= value.startDate) {
      throw new ManualCommitmentError("Manual commitment all-day end must be exclusive and after start", "invalid_manual_commitment_range");
    }
    return {
      allDay: true,
      pointInTime: false,
      startsUnix: null,
      endsUnix: null,
      startDate: value.startDate,
      endDateExclusive: value.endDateExclusive,
    };
  }
  if (hasDateTime) {
    const startsUnix = parseRequiredDateTime(value.startsAt, "startsAt");
    const endsUnix = value.endsAt === undefined || value.endsAt === null || value.endsAt === ""
      ? startsUnix
      : parseRequiredDateTime(value.endsAt, "endsAt");
    if (endsUnix < startsUnix) {
      throw new ManualCommitmentError("Manual commitment end must not be before start", "invalid_manual_commitment_range");
    }
    return {
      allDay: false,
      pointInTime: endsUnix === startsUnix,
      startsUnix,
      endsUnix,
      startDate: null,
      endDateExclusive: null,
    };
  }
  return {
    allDay: false,
    pointInTime: false,
    startsUnix: null,
    endsUnix: null,
    startDate: null,
    endDateExclusive: null,
  };
}

function compareCommitments(left, right, defaultTimeZone) {
  const leftDate = commitmentSortDate(left, defaultTimeZone);
  const rightDate = commitmentSortDate(right, defaultTimeZone);
  if (leftDate !== rightDate) return leftDate.localeCompare(rightDate);

  const leftUndated = leftDate === "9999-12-31";
  const rightUndated = rightDate === "9999-12-31";
  if (leftUndated !== rightUndated) return leftUndated ? 1 : -1;
  if (leftUndated && rightUndated) return left.id.localeCompare(right.id);

  if (left.allDay !== right.allDay) return left.allDay ? -1 : 1;
  const leftTime = Number.isInteger(left.startsUnix) ? left.startsUnix : Number.MAX_SAFE_INTEGER;
  const rightTime = Number.isInteger(right.startsUnix) ? right.startsUnix : Number.MAX_SAFE_INTEGER;
  if (leftTime !== rightTime) return leftTime - rightTime;
  return left.id.localeCompare(right.id);
}

function commitmentSortDate(commitment, defaultTimeZone) {
  if (isValidDateOnly(commitment.startDate)) return commitment.startDate;
  if (Number.isInteger(commitment.startsUnix)) {
    const timeZone = isValidTimeZone(commitment.timeZone) ? commitment.timeZone : defaultTimeZone;
    return dateOnlyInTimeZone(commitment.startsUnix, timeZone);
  }
  return "9999-12-31";
}

function safeId(value) {
  if (typeof value !== "string" || !ID_RE.test(value)) {
    throw new ManualCommitmentError("Manual commitment id is invalid", "invalid_manual_commitment_id");
  }
  return value;
}

function enumValue(value, allowed, field) {
  if (typeof value !== "string" || !allowed.has(value)) {
    throw new ManualCommitmentError(`Manual commitment ${field} is invalid`, "invalid_manual_commitment");
  }
  return value;
}

function boundedString(value, field, maxLength, required) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new ManualCommitmentError(`Manual commitment ${field} is required`, "invalid_manual_commitment");
    return null;
  }
  if (typeof value !== "string") throw new ManualCommitmentError(`Manual commitment ${field} must be a string`, "invalid_manual_commitment");
  const normalized = value.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > maxLength) {
    throw new ManualCommitmentError(`Manual commitment ${field} is too long or empty`, "invalid_manual_commitment");
  }
  return normalized;
}

function parseRequiredDateTime(value, field) {
  if (typeof value !== "string" || !OFFSET_DATETIME_RE.test(value)) {
    throw new ManualCommitmentError(`Manual commitment ${field} requires an explicit RFC3339 offset`, "manual_commitment_datetime_missing_offset");
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw new ManualCommitmentError(`Manual commitment ${field} is malformed`, "invalid_manual_commitment_datetime");
  }
  return Math.floor(milliseconds / 1000);
}

function validateTimeZone(value) {
  if (typeof value !== "string" || !isValidTimeZone(value)) {
    throw new ManualCommitmentError("Manual commitment timeZone is invalid", "invalid_manual_commitment_timezone");
  }
  return value;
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

function isValidDateOnly(value) {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
