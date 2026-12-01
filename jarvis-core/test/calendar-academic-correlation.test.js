import assert from "node:assert/strict";
import test from "node:test";
import { buildCalendarAcademicCorrelation } from "../src/academic/calendar-academic-correlation.js";

const nowUnix = Math.floor(Date.parse("2026-09-05T15:30:00Z") / 1000);

function academicBrief(items = []) {
  return {
    nextItems: items,
  };
}

function assignment({ id = 10, name = "Lab 2", courseName = "WWW Development Technologies", deadlineUnix } = {}) {
  return {
    kind: "assignment",
    id,
    courseName,
    name,
    effectiveDeadlineUnix: deadlineUnix ?? Math.floor(Date.parse("2026-09-18T20:59:00Z") / 1000),
  };
}

function occurrence(overrides = {}) {
  const start = Math.floor(Date.parse("2026-09-18T20:59:00Z") / 1000);
  return {
    providerKey: "deadline-calendar:event-1:single",
    summary: "Lab 2",
    status: "confirmed",
    startsUnix: start,
    endsUnix: start,
    pointInTime: true,
    calendarRole: "reference",
    sourceUpdatedUnix: nowUnix - 60,
    location: null,
    ...overrides,
  };
}

function calendar(occurrences = [], freshnessState = "fresh") {
  return {
    occurrences,
    freshness: { state: freshnessState },
  };
}

function manual(active = [], status = "verified") {
  return { active, status };
}

test("unique exact normalized Calendar title links to Moodle deadline and matching time is agreement", () => {
  const model = buildCalendarAcademicCorrelation({
    academicBrief: academicBrief([assignment()]),
    calendar: calendar([occurrence()]),
    nowUnix,
  });

  assert.equal(model.version, "calendar-academic-correlation-v1");
  assert.equal(model.matchPolicy, "explicit_or_exact_normalized_unique_title_only");
  assert.equal(model.summary.knownFacts, 1);
  assert.equal(model.summary.linkedOccurrences, 1);
  assert.equal(model.summary.exactNormalizedUniqueTitleLinks, 1);
  assert.equal(model.summary.derivedChangeCandidates, 0);
  assert.equal(model.summary.agreements, 1);
  assert.equal(model.summary.conflicts, 0);
  assert.equal(model.links[0].matchStrength, "exact_normalized_unique_title");
  assert.equal(model.links[0].agreement, true);
  assert.deepEqual(model.links[0].comparableFields, ["deadlineUnix"]);
  assert.equal(model.absenceClaimAllowed, false);
  assert.equal(model.autoResolveAuthorized, false);
  assert.equal(model.externalWriteAuthorized, false);
});

test("Calendar deadline earlier than Moodle becomes critical review-only conflict", () => {
  const earlier = Math.floor(Date.parse("2026-09-17T20:59:00Z") / 1000);
  const model = buildCalendarAcademicCorrelation({
    academicBrief: academicBrief([assignment()]),
    calendar: calendar([occurrence({ startsUnix: earlier, endsUnix: earlier })]),
    nowUnix,
  });

  assert.equal(model.summary.derivedChangeCandidates, 1);
  assert.equal(model.summary.agreements, 0);
  assert.equal(model.summary.conflicts, 1);
  assert.equal(model.summary.critical, 1);
  assert.equal(model.conflicts[0].candidateSourceType, "calendar");
  assert.equal(model.conflicts[0].factSourceType, "moodle");
  assert.equal(model.conflicts[0].direction, "earlier");
  assert.equal(model.conflicts[0].reviewRequired, true);
  assert.equal(model.conflicts[0].autoResolveAuthorized, false);
  assert.equal(model.conflicts[0].externalWriteAuthorized, false);
});

test("Calendar deadline extension remains high review-only conflict", () => {
  const later = Math.floor(Date.parse("2026-09-21T20:59:00Z") / 1000);
  const model = buildCalendarAcademicCorrelation({
    academicBrief: academicBrief([assignment()]),
    calendar: calendar([occurrence({ startsUnix: later, endsUnix: later })]),
    nowUnix,
  });

  assert.equal(model.summary.derivedChangeCandidates, 1);
  assert.equal(model.summary.agreements, 0);
  assert.equal(model.summary.high, 1);
  assert.equal(model.conflicts[0].direction, "later");
});

test("Calendar cancellation of an exactly linked manual resit is critical and never applied", () => {
  const start = Math.floor(Date.parse("2026-09-11T09:00:00Z") / 1000);
  const model = buildCalendarAcademicCorrelation({
    academicBrief: academicBrief(),
    manual: manual([{
      id: "atds-resit",
      title: "ATDS resit",
      courseName: "ATDS",
      kind: "resit",
      status: "active",
      startsUnix: start,
      endsUnix: start + 5_400,
      location: "Room 101",
    }]),
    calendar: calendar([occurrence({
      providerKey: "primary:resit:single",
      summary: "ATDS resit",
      status: "cancelled",
      startsUnix: start,
      endsUnix: null,
      location: "Room 101",
    })]),
    nowUnix,
  });

  assert.equal(model.summary.critical, 1);
  assert.equal(model.conflicts[0].changeType, "cancellation");
  assert.equal(model.conflicts[0].factSourceType, "manual");
});

test("manual resit time disagreement uses existing critical conflict semantics", () => {
  const known = Math.floor(Date.parse("2026-09-11T09:00:00Z") / 1000);
  const earlier = Math.floor(Date.parse("2026-09-09T09:00:00Z") / 1000);
  const model = buildCalendarAcademicCorrelation({
    academicBrief: academicBrief(),
    manual: manual([{
      id: "atds-resit",
      title: "ATDS resit",
      courseName: "ATDS",
      kind: "resit",
      status: "active",
      startsUnix: known,
      endsUnix: known + 5_400,
      location: null,
    }]),
    calendar: calendar([occurrence({ summary: "ATDS resit", startsUnix: earlier, endsUnix: earlier + 5_400 })]),
    nowUnix,
  });

  assert.equal(model.summary.critical, 1);
  assert.equal(model.conflicts[0].direction, "earlier");
  assert.equal(model.conflicts[0].kind, "resit");
});

test("ambiguous exact title never links across two Moodle courses", () => {
  const model = buildCalendarAcademicCorrelation({
    academicBrief: academicBrief([
      assignment({ id: 1, name: "Final report", courseName: "Course A" }),
      assignment({ id: 2, name: "Final report", courseName: "Course B" }),
    ]),
    calendar: calendar([occurrence({ summary: "Final report" })]),
    nowUnix,
  });

  assert.equal(model.summary.linkedOccurrences, 0);
  assert.equal(model.summary.unlinkedOccurrences, 1);
  assert.equal(model.unresolved[0].reason, "ambiguous_exact_title_match");
  assert.deepEqual(model.unresolved[0].candidateFactKeys, ["moodle:assignment:1", "moodle:assignment:2"]);
  assert.equal(model.summary.conflicts, 0);
});

test("similar but non-exact titles remain unlinked rather than fuzzy matched", () => {
  const model = buildCalendarAcademicCorrelation({
    academicBrief: academicBrief([assignment({ name: "Lab 2" })]),
    calendar: calendar([occurrence({ summary: "Second laboratory work" })]),
    nowUnix,
  });

  assert.equal(model.summary.linkedOccurrences, 0);
  assert.equal(model.unresolved[0].reason, "no_exact_title_match");
});

test("explicit confirmed link may connect different titles but cannot auto-resolve disagreement", () => {
  const event = occurrence({ summary: "Lecturer wording", startsUnix: nowUnix + 10_000, endsUnix: nowUnix + 10_000 });
  const model = buildCalendarAcademicCorrelation({
    academicBrief: academicBrief([assignment({ deadlineUnix: nowUnix + 20_000 })]),
    calendar: calendar([event]),
    nowUnix,
    explicitLinks: {
      [event.providerKey]: "moodle:assignment:10",
    },
  });

  assert.equal(model.summary.explicitConfirmedLinks, 1);
  assert.equal(model.links[0].explicitConfirmed, true);
  assert.equal(model.summary.derivedChangeCandidates, 1);
  assert.equal(model.summary.agreements, 0);
  assert.equal(model.summary.conflicts, 1);
  assert.equal(model.autoResolveAuthorized, false);
});

test("location disagreement becomes high review-only conflict", () => {
  const start = nowUnix + 20_000;
  const model = buildCalendarAcademicCorrelation({
    academicBrief: academicBrief(),
    manual: manual([{
      id: "exam",
      title: "Security exam",
      courseName: "Security",
      kind: "exam",
      status: "active",
      startsUnix: start,
      endsUnix: start + 3_600,
      location: "Room 101",
    }]),
    calendar: calendar([occurrence({
      summary: "Security exam",
      startsUnix: start,
      endsUnix: start + 3_600,
      location: "Room 202",
    })]),
    nowUnix,
  });

  assert.equal(model.summary.agreements, 0);
  assert.equal(model.summary.conflicts, 1);
  assert.equal(model.conflicts[0].changeType, "location_change");
  assert.equal(model.conflicts[0].severity, "high");
});

test("expired Calendar evidence is still correlated but adds an explicit retained-state limitation", () => {
  const model = buildCalendarAcademicCorrelation({
    academicBrief: academicBrief([assignment()]),
    calendar: calendar([occurrence()], "expired"),
    nowUnix,
  });

  assert.equal(model.summary.linkedOccurrences, 1);
  assert.deepEqual(model.limitations.map((item) => item.code), ["calendar_correlation_uses_retained_state"]);
  assert.equal(model.absenceClaimAllowed, false);
});

test("unverified manual projection is never silently treated as verified correlation coverage", () => {
  const model = buildCalendarAcademicCorrelation({
    academicBrief: academicBrief(),
    manual: manual([], "uninitialized"),
    calendar: calendar([]),
    nowUnix,
  });

  assert.ok(model.limitations.some((item) => item.code === "manual_correlation_source_not_verified"));
  assert.equal(model.absenceClaimAllowed, false);
});

test("invalid explicit link target stays unresolved", () => {
  const event = occurrence({ summary: "Different" });
  const model = buildCalendarAcademicCorrelation({
    academicBrief: academicBrief([assignment()]),
    calendar: calendar([event]),
    nowUnix,
    explicitLinks: { [event.providerKey]: "manual:missing" },
  });

  assert.equal(model.summary.linkedOccurrences, 0);
  assert.equal(model.unresolved[0].reason, "explicit_link_target_missing");
});
