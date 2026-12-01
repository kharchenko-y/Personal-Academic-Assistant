import assert from "node:assert/strict";
import test from "node:test";
import { buildContextPack } from "../src/context/context-pack.js";
import {
  buildMorningBriefContextCandidates,
  MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS,
  MorningBriefContextCandidatesError,
} from "../src/context/morning-brief-context-candidates.js";

function baseReadModel(overrides = {}) {
  return {
    version: "morning-shadow-read-model-v5",
    generatedAtUnix: 2_000_000_000,
    morning: {
      version: "morning-shadow-v5",
      freshness: "fresh",
      calendarFreshness: { state: "stale" },
      sourceHealth: { manual: { freshnessState: "expired" } },
      sourceConflicts: [{
        assignmentId: 30,
        courseId: 3,
        courseName: "Synthetic Course",
        name: "Synthetic deadline conflict",
        conflict: {
          kind: "title_structured_deadline_conflict",
          confidence: "high",
          providerFactPreserved: true,
          titleHint: { day: 10, month: 9, text: "until 10 September" },
          structured: { field: "due", unix: 2_000_100_000, iso: "2033-05-19T07:20:00.000Z" },
        },
      }],
      limitations: [{ source: "grades", code: "runtime_capability_denied", message: "Synthetic limitation." }],
      urgentItems: [{ kind: "assignment", id: 1, courseId: 7, courseName: "Synthetic", name: "Urgent", timing: "due_within_24h", timestampUnix: 2_000_001_000 }],
      nextActions: [{ kind: "assignment", id: 2, courseId: 7, courseName: "Synthetic", name: "Next", timing: "upcoming", timestampUnix: 2_000_100_000 }],
      crossSourceAcademic: {
        version: "calendar-academic-correlation-v1",
        matchPolicy: "exact",
        summary: {
          knownFacts: 2, calendarOccurrences: 1, linkedOccurrences: 1, unlinkedOccurrences: 0,
          derivedChangeCandidates: 1, agreements: 0, conflicts: 1, critical: 1, high: 0,
          unresolved: 0, explicitConfirmedLinks: 0, exactNormalizedUniqueTitleLinks: 1,
        },
        conflicts: [{
          factSourceType: "moodle",
          candidateSourceType: "calendar",
          kind: "field_disagreement",
          courseName: "Synthetic",
          title: "Exam",
          changeType: "changed",
          field: "startsUnix",
          knownValue: 2_000_100_000,
          candidateValue: 2_000_200_000,
          direction: "different",
          severity: "critical",
          reviewRequired: true,
          autoResolveAuthorized: false,
          externalWriteAuthorized: false,
        }],
        totalConflicts: 1,
        unresolvedReasons: {},
        limitationCodes: [],
        absenceClaimAllowed: false,
        autoResolveAuthorized: false,
        externalWriteAuthorized: false,
      },
      schedule: {
        timed: [{ providerKey: "cal:a", calendarId: "primary", eventId: "a", summary: "Class", startsUnix: 2_000_003_000, endsUnix: 2_000_006_000, allDay: false, blocking: true }],
        allDay: [],
        conflicts: [],
        totalTimed: 1,
        totalAllDay: 0,
        totalConflicts: 0,
      },
      manualCommitments: {
        status: "verified",
        required: [{ id: "manual-1", title: "Synthetic manual", kind: "resit", obligation: "required", startsUnix: 2_000_010_000 }],
        optional: [],
        unknownObligation: [],
        totalRequired: 1,
        totalOptional: 0,
        totalUnknownObligation: 0,
      },
      announcements: [{ id: 4, courseId: 7, courseName: "Synthetic", title: "Announcement", modifiedUnix: 1_999_999_000 }],
      summary: {
        activeCourses: 2, actionRequired: 2, studentComplete: 0, overdue: 0, dueWithin24Hours: 1,
        quizClosingWithin24Hours: 0, undatedActions: 0, sourceConflicts: 1, announcementsWithin24Hours: 1,
        calendarTimedVisible: 1, manualRequired: 1, crossSourceConflicts: 1,
      },
      referenceSchedule: { timed: [], allDay: [], conflicts: [], totalTimed: 0, totalAllDay: 0, totalConflicts: 0 },
      signals: {
        activityCompletion: { totalTracked: 10, incomplete: 8, complete: 2, passed: 0, failed: 0 },
        courseUpdates: { total: 5, coursesWithUpdates: 2, providerTimed: 1, within24Hours: 1, untimedSignals: 4, coverageGaps: 0 },
      },
      ...overrides,
    },
  };
}

function byId(result) {
  return Object.fromEntries(result.candidates.map((candidate) => [candidate.id, candidate]));
}

test("emits exactly the Main-HQ section-level families and priorities", () => {
  const result = buildMorningBriefContextCandidates({ morningShadowReadModel: baseReadModel() });
  assert.deepEqual(result.candidates.map(({ id, selectionPriority }) => [id, selectionPriority]), [
    ["morning.conflicts", 100],
    ["morning.limitations", 95],
    ["morning.urgent_items", 90],
    ["morning.next_actions", 85],
    ["morning.cross_source_academic", 80],
    ["morning.calendar_schedule", 75],
    ["morning.manual_commitments", 70],
    ["morning.announcements", 60],
    ["morning.summary", 50],
    ["morning.calendar_reference_schedule", 40],
    ["morning.signals", 30],
  ]);
  assert.equal(result.candidates.every((candidate) => candidate.state.coverage === "UNKNOWN"), true);
  assert.equal(result.candidates.every((candidate) => candidate.trust === "preserve_upstream_no_new_trust"), true);
  assert.equal(result.candidates.every((candidate) => candidate.authority === "preserve_upstream_no_new_authority"), true);
});

test("same input produces deterministic repeated output without input mutation", () => {
  const input = baseReadModel();
  const before = JSON.stringify(input);
  const first = buildMorningBriefContextCandidates({ morningShadowReadModel: input });
  const second = buildMorningBriefContextCandidates({ morningShadowReadModel: input });
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(input), before);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.candidates[0].content), true);
});

test("explicit empty sections remain KNOWN while null optional sections remain UNKNOWN", () => {
  const candidates = byId(buildMorningBriefContextCandidates({
    morningShadowReadModel: baseReadModel({
      urgentItems: [], nextActions: [], announcements: [], sourceConflicts: [], limitations: [],
      crossSourceAcademic: null, schedule: null, manualCommitments: null, referenceSchedule: null,
    }),
  }));
  assert.equal(candidates["morning.urgent_items"].state.knowledge, "KNOWN");
  assert.deepEqual(candidates["morning.urgent_items"].content.items, []);
  assert.equal(candidates["morning.conflicts"].state.knowledge, "KNOWN");
  assert.deepEqual(candidates["morning.conflicts"].conflicts, []);
  for (const id of ["morning.cross_source_academic", "morning.calendar_schedule", "morning.manual_commitments", "morning.calendar_reference_schedule"]) {
    assert.equal(candidates[id].state.knowledge, "UNKNOWN");
    assert.deepEqual(candidates[id].content, { available: false });
  }
});

test("missing inner structure is not silently converted into explicit empty", () => {
  for (const morning of [
    { schedule: { timed: [], allDay: [], totalTimed: 0, totalAllDay: 0, totalConflicts: 0 } },
    { manualCommitments: { status: "verified", required: [], optional: [], totalRequired: 0, totalOptional: 0, totalUnknownObligation: 0 } },
    { crossSourceAcademic: { ...baseReadModel().morning.crossSourceAcademic, conflicts: undefined } },
  ]) {
    assert.throws(
      () => buildMorningBriefContextCandidates({ morningShadowReadModel: baseReadModel(morning) }),
      (error) => error instanceof MorningBriefContextCandidatesError && error.code === "invalid_morning_brief_context_input",
    );
  }
});

test("fresh, stale, expired and unknown freshness are preserved only from exact upstream axes", () => {
  const candidates = byId(buildMorningBriefContextCandidates({ morningShadowReadModel: baseReadModel() }));
  assert.equal(candidates["morning.urgent_items"].state.freshness, "FRESH");
  assert.equal(candidates["morning.next_actions"].state.freshness, "FRESH");
  assert.equal(candidates["morning.announcements"].state.freshness, "FRESH");
  assert.equal(candidates["morning.signals"].state.freshness, "FRESH");
  assert.equal(candidates["morning.calendar_schedule"].state.freshness, "STALE");
  assert.equal(candidates["morning.calendar_reference_schedule"].state.freshness, "STALE");
  assert.equal(candidates["morning.manual_commitments"].state.freshness, "EXPIRED");
  for (const id of ["morning.conflicts", "morning.limitations", "morning.cross_source_academic", "morning.summary"]) {
    assert.equal(candidates[id].state.freshness, "UNKNOWN");
  }
});

test("incomplete, uninitialized and unknown upstream freshness never become stale or fresh", () => {
  const result = buildMorningBriefContextCandidates({
    morningShadowReadModel: baseReadModel({
      freshness: "incomplete",
      calendarFreshness: { state: "uninitialized" },
      sourceHealth: { manual: { freshnessState: "unknown" } },
    }),
  });
  assert.equal(result.candidates.every((candidate) => candidate.state.freshness === "UNKNOWN"), true);
});

test("cross-source conflicts survive as bounded ContextPack conflict metadata and are never resolved", () => {
  const candidate = byId(buildMorningBriefContextCandidates({ morningShadowReadModel: baseReadModel() }))["morning.cross_source_academic"];
  assert.equal(candidate.conflicts.length, 1);
  assert.equal(candidate.conflicts[0].knownValue, 2_000_100_000);
  assert.equal(candidate.conflicts[0].candidateValue, 2_000_200_000);
  assert.equal(candidate.conflicts[0].reviewRequired, true);
  assert.equal(candidate.conflicts[0].autoResolveAuthorized, false);
  assert.equal(candidate.conflicts[0].externalWriteAuthorized, false);
});

test("large ordinary section inputs are explicitly truncated while output remains bounded", () => {
  const nextActions = Array.from({ length: 200 }, (_, index) => ({
    kind: "assignment", id: index + 1, courseId: 7, courseName: "Synthetic", name: `Task ${index + 1}`,
    timing: "upcoming", timestampUnix: 2_000_100_000 + index,
  }));
  const result = buildMorningBriefContextCandidates({ morningShadowReadModel: baseReadModel({ nextActions }) });
  const candidate = byId(result)["morning.next_actions"];
  assert.equal(candidate.content.total, 200);
  assert.equal(candidate.content.retained, MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxProjectedItemsPerSection);
  assert.equal(candidate.content.truncated, true);
  assert.equal(Buffer.byteLength(JSON.stringify(result), "utf8") <= MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxOutputUtf8Bytes, true);
});

test("safety-bearing conflicts and limitations fail closed instead of being silently truncated", () => {
  const tooMany = MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxSafetyItemsPerSection + 1;
  const conflicts = Array.from({ length: tooMany }, (_, index) => ({ assignmentId: index + 1, courseId: 1, name: `Conflict ${index + 1}` }));
  const limitations = Array.from({ length: tooMany }, (_, index) => ({ source: "synthetic", code: `limit_${index}`, message: "Synthetic." }));
  for (const morning of [{ sourceConflicts: conflicts }, { limitations }]) {
    assert.throws(
      () => buildMorningBriefContextCandidates({ morningShadowReadModel: baseReadModel(morning) }),
      (error) => error instanceof MorningBriefContextCandidatesError && error.code === "morning_brief_context_resource_limit",
    );
  }
});

test("duplicate section identities fail closed deterministically", () => {
  const duplicate = { kind: "assignment", id: 7, courseId: 1, name: "Duplicate", timing: "upcoming" };
  const model = baseReadModel({ nextActions: [duplicate, { ...duplicate }] });
  const errors = [];
  for (let index = 0; index < 2; index += 1) {
    try { buildMorningBriefContextCandidates({ morningShadowReadModel: model }); }
    catch (error) { errors.push([error.code, error.message, error.details]); }
  }
  assert.deepEqual(errors[0], errors[1]);
  assert.equal(errors[0][0], "duplicate_morning_brief_section_identity");
});

test("duplicate conflict identities fail closed rather than rewriting or suppressing disagreement", () => {
  const conflict = baseReadModel().morning.crossSourceAcademic.conflicts[0];
  const source = baseReadModel().morning.crossSourceAcademic;
  const model = baseReadModel({ crossSourceAcademic: { ...source, conflicts: [conflict, { ...conflict }], totalConflicts: 2 } });
  assert.throws(
    () => buildMorningBriefContextCandidates({ morningShadowReadModel: model }),
    (error) => error instanceof MorningBriefContextCandidatesError && error.code === "duplicate_morning_brief_conflict_identity",
  );
});

test("unsupported versions and unsupported freshness fail closed", () => {
  assert.throws(
    () => buildMorningBriefContextCandidates({ morningShadowReadModel: { ...baseReadModel(), version: "morning-shadow-read-model-v6" } }),
    (error) => error instanceof MorningBriefContextCandidatesError && error.code === "unsupported_morning_shadow_read_model_version",
  );
  assert.throws(
    () => buildMorningBriefContextCandidates({ morningShadowReadModel: baseReadModel({ freshness: "healthy" }) }),
    (error) => error instanceof MorningBriefContextCandidatesError && error.code === "unsupported_morning_brief_freshness",
  );
});

test("zero and tiny ContextPack budgets remain compatible and preserve safety signals", () => {
  const adapted = buildMorningBriefContextCandidates({ morningShadowReadModel: baseReadModel() });
  const zero = buildContextPack({ candidates: adapted.candidates, budget: { maxItems: 0, maxContextBytes: 0 } });
  assert.equal(zero.included.length, 0);
  assert.equal(zero.excluded.length, 11);
  assert.equal(zero.safetyLedger.some((entry) => entry.candidateId === "morning.conflicts" && entry.conflicts.length === 1), true);
  const tiny = buildContextPack({ candidates: adapted.candidates, budget: { maxItems: 1, maxContextBytes: 1 } });
  assert.equal(tiny.included.length, 0);
  assert.equal(tiny.excluded.length, 11);
  assert.equal(tiny.safetyLedger.some((entry) => entry.candidateId === "morning.cross_source_academic" && entry.conflicts.length === 1), true);
});

test("adapter output is accepted by a generous ContextPack without authority or freshness promotion", () => {
  const adapted = buildMorningBriefContextCandidates({ morningShadowReadModel: baseReadModel() });
  const pack = buildContextPack({ candidates: adapted.candidates, budget: { maxItems: 64, maxContextBytes: 500_000 } });
  assert.equal(pack.included.length, 11);
  assert.equal(pack.sourceOfTruth, false);
  assert.equal(pack.authorityMutationAllowed, false);
  assert.equal(pack.freshnessMutationAllowed, false);
  const manual = pack.included.find((entry) => entry.candidate.id === "morning.manual_commitments").candidate;
  assert.equal(manual.trust, "preserve_upstream_no_new_trust");
  assert.equal(manual.authority, "preserve_upstream_no_new_authority");
  assert.equal(manual.state.freshness, "EXPIRED");
  assert.equal(manual.state.coverage, "UNKNOWN");
});
