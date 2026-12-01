// Calendar egress text policy (Fable F6). Decides, by SOURCE and ROLE only (never by content),
// whether a Calendar item's free text (summary, location) may leave the machine in a model-facing
// projection. Time, status, blocking and the calendar name always remain; only text is withheld.
//
// Text is allowed only when BOTH hold:
//  1. the calendar was classified for a known reason (primary, schedule, deadline or holiday
//     calendar name, or an explicit owner override). Unclassified secondary calendars and
//     calendars missing from the verified registry are time-only;
//  2. the item is not an unaccepted invitation authored by someone else: the owner is not an
//     attendee (selfResponseStatus null), accepted it, or organises it (organizerSelf true).
//     needsAction / tentative / declined invitations from others carry third-party text that
//     must not reach a model's context (privacy and instruction injection).
// Missing or malformed evidence withholds text (fail closed).

export const CALENDAR_EGRESS_TEXT_POLICY = Object.freeze({
  id: "calendar-egress-text-v1",
  textAllowedRoleReasons: Object.freeze([
    "primary_calendar",
    "schedule_calendar_name",
    "deadline_calendar_name",
    "holiday_calendar_name",
    "explicit_override",
  ]),
});

const ALLOWED_REASONS = new Set(CALENDAR_EGRESS_TEXT_POLICY.textAllowedRoleReasons);

export function calendarItemTextAllowed(item) {
  if (!item || typeof item !== "object") return false;
  if (!ALLOWED_REASONS.has(item.calendarRoleReason)) return false;
  if (item.organizerSelf === true) return true;
  const response = item.selfResponseStatus;
  return response === null || response === "accepted";
}
