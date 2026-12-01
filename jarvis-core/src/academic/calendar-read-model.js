import { buildCalendarSchedule } from "./calendar-schedule.js";
import {
  CALENDAR_FRESHNESS_POLICY,
  calendarFreshnessLimitations,
  evaluateCalendarFreshness,
} from "./calendar-freshness.js";
import { buildCalendarRoleView } from "./calendar-roles.js";

export function buildLocalCalendarReadModel({ store, account, nowUnix, horizonDays = 14, roleOverrides = {} } = {}) {
  if (!store) throw new TypeError("store is required");
  if (!account || typeof account !== "string") throw new TypeError("calendar account identifier is required");
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 90) throw new RangeError("horizonDays must be between 1 and 90");

  const identities = Object.freeze({
    registry: identity(account, CALENDAR_FRESHNESS_POLICY.sources.registry.scope),
    occurrences: identity(account, CALENDAR_FRESHNESS_POLICY.sources.occurrences.scope),
  });
  const projections = Object.freeze({
    registry: store.getProjectionScope(identities.registry),
    occurrences: store.getProjectionScope(identities.occurrences),
  });
  const checkpoints = Object.freeze({
    registry: store.getCheckpoint(identities.registry),
    occurrences: store.getCheckpoint(identities.occurrences),
  });
  const freshness = evaluateCalendarFreshness({ projections, checkpoints, nowUnix });
  const calendars = payloads(store, identities.registry, "calendar_source");
  const rawOccurrences = payloads(store, identities.occurrences, "calendar_occurrence");
  const roleView = buildCalendarRoleView({ calendars, occurrences: rawOccurrences, overrides: roleOverrides });
  const initialized = projections.occurrences.status !== "uninitialized";
  const horizonSeconds = horizonDays * 86_400;
  const schedule = initialized ? buildCalendarSchedule({
    occurrences: roleView.occurrences.filter((item) => item.calendarRole === "schedule"),
    nowUnix,
    horizonSeconds,
  }) : null;
  const referenceSchedule = initialized ? buildCalendarSchedule({
    occurrences: roleView.occurrences.filter((item) => item.calendarRole !== "schedule"),
    nowUnix,
    horizonSeconds,
  }) : null;

  return Object.freeze({
    account,
    identities,
    projections,
    checkpoints,
    freshness,
    calendarRolePolicyId: roleView.policyId,
    calendarRoles: roleView.roles,
    calendars: Object.freeze(calendars),
    occurrences: roleView.occurrences,
    schedule,
    referenceSchedule,
    limitations: Object.freeze([...calendarFreshnessLimitations(freshness), ...roleView.limitations]),
  });
}

function payloads(store, sourceIdentity, entityType) {
  return store.getCurrentEntities({ ...sourceIdentity, entityType }).map((entity) => entity.payload);
}

function identity(account, scope) {
  return { sourceType: "google_calendar", sourceAccount: account, scope };
}
