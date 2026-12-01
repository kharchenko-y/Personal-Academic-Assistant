const MONTHS = Object.freeze({
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
});

const EXPLICIT_UNTIL_DATE = /\buntil\s+(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?(?:\s+of)?\s+(january|february|march|april|may|june|july|august|september|october|november|december)\b/i;

export function detectAssignmentDeadlineConflict(assignment) {
  const name = String(assignment?.name || "");
  const match = name.match(EXPLICIT_UNTIL_DATE);
  if (!match) return null;

  const hintedDay = Number(match[1]);
  const hintedMonth = MONTHS[match[2].toLowerCase()];
  if (!Number.isInteger(hintedDay) || hintedDay < 1 || hintedDay > 31 || !hintedMonth) return null;

  const structuredUnix = structuredDeadlineUnix(assignment);
  if (!structuredUnix) return null;
  const structuredDate = new Date(structuredUnix * 1000);
  const structuredMonth = structuredDate.getUTCMonth() + 1;
  const structuredDay = structuredDate.getUTCDate();

  const monthConflict = structuredMonth !== hintedMonth;
  const dayConflict = structuredMonth === hintedMonth && Math.abs(structuredDay - hintedDay) > 1;
  if (!monthConflict && !dayConflict) return null;

  return Object.freeze({
    kind: "title_structured_deadline_conflict",
    confidence: "high",
    providerFactPreserved: true,
    titleHint: {
      day: hintedDay,
      month: hintedMonth,
      text: match[0],
    },
    structured: {
      field: Number.isInteger(assignment?.dueUnix) && assignment.dueUnix > 0 ? "due" : "cutoff",
      unix: structuredUnix,
      iso: structuredDate.toISOString(),
    },
  });
}

function structuredDeadlineUnix(assignment) {
  if (Number.isInteger(assignment?.dueUnix) && assignment.dueUnix > 0) return assignment.dueUnix;
  if (Number.isInteger(assignment?.cutoffUnix) && assignment.cutoffUnix > 0) return assignment.cutoffUnix;
  return null;
}
