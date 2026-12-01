# Calendar egress text policy (`calendar-egress-text-v1`)

Origin: Fable review 2026-11-12, finding F6 (no output filter: whole calendars and third-party
invitations reached ChatGPT).

## Rule

Free text of a Calendar item (`summary`, `location`) leaves the machine in a model-facing
projection only when **both** hold:

1. The calendar was classified for a known reason: `primary_calendar`, `schedule_calendar_name`,
   `deadline_calendar_name`, `holiday_calendar_name` or `explicit_override`.
   Unclassified secondary calendars and calendars missing from the verified registry are time-only.
2. The item is not an unaccepted invitation authored by someone else: `selfResponseStatus` is
   `null` (the owner is not an attendee) or `accepted`, or `organizerSelf` is `true`.
   `needsAction`, `tentative` and `declined` invitations from others are time-only.

The decision uses source and role evidence only, never the text itself. Missing or malformed
evidence withholds text (fail closed). Time, status, response status, blocking and the calendar
name always remain, so "busy 14:00–15:00, invitation not answered" stays answerable.

## Where it applies

- `jarvis-core/src/context/calendar-egress-policy.js` — the policy.
- `jarvis-core/src/context/morning-brief-context-candidates.js` — calendar schedule and reference
  schedule items, and both sides of calendar time conflicts. A conflict side releases text only if
  its `providerKey` belongs to an item of the same section that passed the policy.

World State, the local morning brief and exact Moodle↔Calendar correlation are unchanged; the
policy filters only what is projected towards a model (Academic Refresh MCP / ChatGPT).

## Not covered yet

- No explicit "text withheld" marker in the wire contract: a withheld item shows `summary: null`
  with its `selfResponseStatus` / `calendarName`. Adding a marker is a wire-contract change.
- Events the owner creates in the primary calendar keep their text (owner decision pending
  whether personal events should be busy-only).
