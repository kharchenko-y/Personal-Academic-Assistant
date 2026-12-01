const ROLE_VALUES = new Set(["schedule", "reference"]);
const DEADLINE_RE = /\b(deadline|deadlines|due|submission due)\b/i;
const SCHEDULE_RE = /\b(timetable|schedule|subgroup|class schedule|course schedule|tvarkara(?:s|štis))\b/i;
const HOLIDAY_RE = /\b(holiday|holidays)\b|празд|свят|švent/i;

export const CALENDAR_ROLE_POLICY = Object.freeze({
  id: "calendar-role-v1",
  description: "Conservative derived Calendar role policy: only known schedule calendars block time by default.",
});

export function buildCalendarRoleView({ calendars = [], occurrences = [], overrides = {} } = {}) {
  if (!Array.isArray(calendars)) throw new TypeError("calendars must be an array");
  if (!Array.isArray(occurrences)) throw new TypeError("occurrences must be an array");
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) throw new TypeError("calendar role overrides must be an object");

  const roleById = new Map();
  const roles = calendars.map((calendar, index) => {
    if (!calendar || typeof calendar !== "object" || typeof calendar.id !== "string" || calendar.id.length === 0) {
      throw new TypeError(`calendar ${index} requires a stable id`);
    }
    if (roleById.has(calendar.id)) throw new TypeError(`duplicate calendar id in role view: ${calendar.id}`);
    const result = classifyCalendarRole(calendar, overrides[calendar.id]);
    roleById.set(calendar.id, result);
    return Object.freeze({
      calendarId: calendar.id,
      calendarName: stringOrNull(calendar.name),
      role: result.role,
      blocksTime: result.blocksTime,
      reason: result.reason,
      explicitOverride: result.explicitOverride,
    });
  });

  const unknownCalendarIds = new Set();
  const annotatedOccurrences = occurrences.map((occurrence, index) => {
    if (!occurrence || typeof occurrence !== "object") throw new TypeError(`occurrence ${index} is invalid`);
    const role = roleById.get(occurrence.calendarId) || null;
    if (!role && occurrence.calendarId) unknownCalendarIds.add(occurrence.calendarId);
    return Object.freeze({
      ...occurrence,
      calendarRole: role?.role || "reference",
      calendarRoleReason: role?.reason || "calendar_not_in_verified_registry",
      calendarBlocksTime: role?.blocksTime === true,
    });
  });

  const limitations = [];
  for (const role of roles) {
    if (role.reason === "unclassified_secondary_calendar") {
      limitations.push(Object.freeze({
        source: "google_calendar",
        code: "calendar_role_unclassified",
        calendarId: role.calendarId,
        message: `Calendar ${role.calendarName || role.calendarId} is treated as reference-only until its planning role is explicitly classified.`,
      }));
    }
  }
  for (const calendarId of [...unknownCalendarIds].sort()) {
    limitations.push(Object.freeze({
      source: "google_calendar",
      code: "calendar_occurrence_registry_mismatch",
      calendarId,
      message: `Calendar occurrence references ${calendarId}, which is absent from the verified calendar registry; it is treated as reference-only.`,
    }));
  }

  return Object.freeze({
    policyId: CALENDAR_ROLE_POLICY.id,
    roles: Object.freeze(roles),
    occurrences: Object.freeze(annotatedOccurrences),
    limitations: Object.freeze(limitations),
  });
}

export function classifyCalendarRole(calendar, override = undefined) {
  if (!calendar || typeof calendar !== "object") throw new TypeError("calendar is required");
  if (override !== undefined) {
    if (!ROLE_VALUES.has(override)) throw new TypeError(`invalid calendar role override: ${override}`);
    return Object.freeze({
      role: override,
      blocksTime: override === "schedule",
      reason: "explicit_override",
      explicitOverride: true,
    });
  }

  if (calendar.primary === true) {
    return role("schedule", "primary_calendar");
  }
  const name = normalizeName(calendar.name);
  if (DEADLINE_RE.test(name)) return role("reference", "deadline_calendar_name");
  if (HOLIDAY_RE.test(name)) return role("reference", "holiday_calendar_name");
  if (SCHEDULE_RE.test(name)) return role("schedule", "schedule_calendar_name");
  return role("reference", "unclassified_secondary_calendar");
}

function role(value, reason) {
  return Object.freeze({
    role: value,
    blocksTime: value === "schedule",
    reason,
    explicitOverride: false,
  });
}

function normalizeName(value) {
  return typeof value === "string" ? value.normalize("NFKC").trim() : "";
}

function stringOrNull(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}
