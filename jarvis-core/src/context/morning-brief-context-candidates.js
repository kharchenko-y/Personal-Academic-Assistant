import { createHash } from "node:crypto";
import { calendarItemTextAllowed } from "./calendar-egress-policy.js";

export const MORNING_BRIEF_CONTEXT_CANDIDATES_VERSION = "morning-brief-context-candidates-v1";
export const MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS = Object.freeze({
  maxInputSectionItems: 256,
  maxProjectedItemsPerSection: 24,
  maxSafetyItemsPerSection: 24,
  maxUnresolvedReasonEntries: 24,
  maxTextUtf8Bytes: 1_024,
  maxOutputUtf8Bytes: 96_000,
});

const READ_MODEL_VERSION = "morning-shadow-read-model-v5";
const BRIEF_VERSION = "morning-shadow-v5";
const TRUST = "preserve_upstream_no_new_trust";
const AUTHORITY = "preserve_upstream_no_new_authority";
const PRIORITIES = Object.freeze({
  "morning.conflicts": 100,
  "morning.limitations": 95,
  "morning.urgent_items": 90,
  "morning.next_actions": 85,
  "morning.cross_source_academic": 80,
  "morning.calendar_schedule": 75,
  "morning.manual_commitments": 70,
  "morning.announcements": 60,
  "morning.summary": 50,
  "morning.calendar_reference_schedule": 40,
  "morning.signals": 30,
});

export class MorningBriefContextCandidatesError extends Error {
  constructor(message, code = "morning_brief_context_candidates_error", details = null) {
    super(message);
    this.name = "MorningBriefContextCandidatesError";
    this.code = code;
    this.details = details === null ? null : Object.freeze({ ...details });
  }
}

export function buildMorningBriefContextCandidates({ morningShadowReadModel } = {}) {
  const model = plain(morningShadowReadModel, "morningShadowReadModel");
  if (model.version !== READ_MODEL_VERSION) {
    throw error("unsupported morning shadow read-model version", "unsupported_morning_shadow_read_model_version", {
      expected: READ_MODEL_VERSION,
      actual: stringOrNull(model.version),
    });
  }
  if (!Number.isSafeInteger(model.generatedAtUnix) || model.generatedAtUnix < 0) {
    throw error("generatedAtUnix must be a non-negative safe integer", "invalid_morning_shadow_generated_at");
  }

  const morning = plain(model.morning, "morningShadowReadModel.morning");
  if (morning.version !== BRIEF_VERSION) {
    throw error("unsupported Morning Shadow brief version", "unsupported_morning_shadow_brief_version", {
      expected: BRIEF_VERSION,
      actual: stringOrNull(morning.version),
    });
  }

  const academicFreshness = freshness(morning.freshness, "morning.freshness");
  const calendarFreshness = freshness(morning.calendarFreshness?.state, "morning.calendarFreshness.state");
  const manualFreshness = freshness(morning.sourceHealth?.manual?.freshnessState, "morning.sourceHealth.manual.freshnessState");

  const candidates = [
    conflictsCandidate(morning.sourceConflicts),
    limitationsCandidate(morning.limitations),
    actionCandidate("morning.urgent_items", "morning.urgentItems", morning.urgentItems, academicFreshness),
    actionCandidate("morning.next_actions", "morning.nextActions", morning.nextActions, academicFreshness),
    crossSourceCandidate(morning.crossSourceAcademic),
    scheduleCandidate("morning.calendar_schedule", "morning.schedule", morning.schedule, calendarFreshness),
    manualCandidate(morning.manualCommitments, manualFreshness),
    announcementsCandidate(morning.announcements, academicFreshness),
    summaryCandidate(morning.summary),
    scheduleCandidate("morning.calendar_reference_schedule", "morning.referenceSchedule", morning.referenceSchedule, calendarFreshness),
    signalsCandidate(morning.signals, academicFreshness),
  ];

  const result = {
    version: MORNING_BRIEF_CONTEXT_CANDIDATES_VERSION,
    generatedAtUnix: model.generatedAtUnix,
    sourceReadModelVersion: READ_MODEL_VERSION,
    sourceBriefVersion: BRIEF_VERSION,
    candidates,
  };
  assertFamilyPolicy(candidates);
  const bytes = Buffer.byteLength(JSON.stringify(result), "utf8");
  if (bytes > MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxOutputUtf8Bytes) {
    throw resource("output_utf8_bytes", "result", MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxOutputUtf8Bytes, bytes);
  }
  return deepFreeze(result);
}

function conflictsCandidate(value) {
  const raw = array(value, "morning.sourceConflicts");
  safetyBound(raw, "morning.sourceConflicts");
  const conflicts = raw.map((item, index) => academicConflict(item, index));
  uniqueConflictIds(conflicts, "morning.sourceConflicts");
  return makeCandidate("morning.conflicts", "morning.sourceConflicts", "KNOWN", "UNKNOWN", { available: true, total: raw.length }, conflicts);
}

function limitationsCandidate(value) {
  const raw = array(value, "morning.limitations");
  safetyBound(raw, "morning.limitations");
  const items = raw.map((item, index) => limitation(item, `morning.limitations[${index}]`));
  return makeCandidate("morning.limitations", "morning.limitations", "KNOWN", "UNKNOWN", { available: true, total: items.length, items });
}

function actionCandidate(family, section, value, stateFreshness) {
  const raw = array(value, section);
  inputBound(raw, section);
  uniqueItems(raw, actionIdentity, section);
  const retained = raw.slice(0, MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxProjectedItemsPerSection)
    .map((item, index) => action(item, `${section}[${index}]`));
  const conflicts = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = plain(raw[index], `${section}[${index}]`);
    if (item.sourceConflict == null) continue;
    if (conflicts.length >= MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxSafetyItemsPerSection) {
      throw resource("safety_conflict_count", section, MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxSafetyItemsPerSection, conflicts.length + 1);
    }
    conflicts.push(actionConflict(item, index, section));
  }
  uniqueConflictIds(conflicts, section);
  return makeCandidate(family, section, "KNOWN", stateFreshness, collection(raw, retained), conflicts);
}

function crossSourceCandidate(value) {
  const family = "morning.cross_source_academic";
  const section = "morning.crossSourceAcademic";
  if (value == null) return makeCandidate(family, section, "UNKNOWN", "UNKNOWN", { available: false });
  const source = plain(value, section);
  const rawConflicts = array(source.conflicts, `${section}.conflicts`);
  const limitationCodes = array(source.limitationCodes, `${section}.limitationCodes`);
  safetyBound(rawConflicts, `${section}.conflicts`);
  safetyBound(limitationCodes, `${section}.limitationCodes`);
  const conflicts = rawConflicts.map((item, index) => crossSourceConflict(item, index));
  uniqueConflictIds(conflicts, `${section}.conflicts`);
  return makeCandidate(family, section, "KNOWN", "UNKNOWN", {
    available: true,
    version: textOrNull(source.version, `${section}.version`),
    matchPolicy: textOrNull(source.matchPolicy, `${section}.matchPolicy`),
    summary: numericRecord(source.summary, [
      "knownFacts", "calendarOccurrences", "linkedOccurrences", "unlinkedOccurrences",
      "derivedChangeCandidates", "agreements", "conflicts", "critical", "high", "unresolved",
      "explicitConfirmedLinks", "exactNormalizedUniqueTitleLinks",
    ], `${section}.summary`),
    totalConflicts: integerOrNull(source.totalConflicts),
    unresolvedReasons: unresolvedReasons(source.unresolvedReasons),
    limitationCodes: limitationCodes.map((code, index) => text(code, `${section}.limitationCodes[${index}]`)),
    absenceClaimAllowed: source.absenceClaimAllowed === true,
    autoResolveAuthorized: source.autoResolveAuthorized === true,
    externalWriteAuthorized: source.externalWriteAuthorized === true,
  }, conflicts);
}

function scheduleCandidate(family, section, value, stateFreshness) {
  if (value == null) return makeCandidate(family, section, "UNKNOWN", stateFreshness, { available: false });
  const schedule = plain(value, section);
  const timed = array(schedule.timed, `${section}.timed`);
  const allDay = array(schedule.allDay, `${section}.allDay`);
  const rawConflicts = array(schedule.conflicts, `${section}.conflicts`);
  inputBound(timed, `${section}.timed`);
  inputBound(allDay, `${section}.allDay`);
  safetyBound(rawConflicts, `${section}.conflicts`);
  uniqueItems(timed, calendarIdentity, `${section}.timed`);
  uniqueItems(allDay, calendarIdentity, `${section}.allDay`);
  const keptTimed = timed.slice(0, MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxProjectedItemsPerSection)
    .map((item, index) => calendarItem(item, `${section}.timed[${index}]`));
  const keptAllDay = allDay.slice(0, MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxProjectedItemsPerSection)
    .map((item, index) => calendarItem(item, `${section}.allDay[${index}]`));
  // Conflict sides carry no role evidence of their own: their text is released only for items
  // of this section that passed the egress text policy (fail closed for anything else).
  const textAllowedProviderKeys = new Set([...timed, ...allDay]
    .filter((item) => calendarItemTextAllowed(item) && typeof item.providerKey === "string")
    .map((item) => item.providerKey));
  const conflicts = rawConflicts.map((item, index) => calendarConflict(item, index, section, textAllowedProviderKeys));
  uniqueConflictIds(conflicts, `${section}.conflicts`);
  return makeCandidate(family, section, "KNOWN", stateFreshness, {
    available: true,
    timed: keptTimed,
    allDay: keptAllDay,
    totalTimed: nonNegativeOr(schedule.totalTimed, timed.length),
    totalAllDay: nonNegativeOr(schedule.totalAllDay, allDay.length),
    totalConflicts: nonNegativeOr(schedule.totalConflicts, rawConflicts.length),
    timedTruncated: timed.length > keptTimed.length,
    allDayTruncated: allDay.length > keptAllDay.length,
  }, conflicts);
}

function manualCandidate(value, stateFreshness) {
  const family = "morning.manual_commitments";
  const section = "morning.manualCommitments";
  if (value == null) return makeCandidate(family, section, "UNKNOWN", stateFreshness, { available: false });
  const view = plain(value, section);
  const required = manualCollection(view.required, `${section}.required`);
  const optional = manualCollection(view.optional, `${section}.optional`);
  const unknownObligation = manualCollection(view.unknownObligation, `${section}.unknownObligation`);
  return makeCandidate(family, section, "KNOWN", stateFreshness, {
    available: true,
    status: textOrNull(view.status, `${section}.status`),
    required,
    optional,
    unknownObligation,
    totalRequired: nonNegativeOr(view.totalRequired, required.total),
    totalOptional: nonNegativeOr(view.totalOptional, optional.total),
    totalUnknownObligation: nonNegativeOr(view.totalUnknownObligation, unknownObligation.total),
  });
}

function announcementsCandidate(value, stateFreshness) {
  const section = "morning.announcements";
  const raw = array(value, section);
  inputBound(raw, section);
  uniqueItems(raw, announcementIdentity, section);
  const retained = raw.slice(0, MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxProjectedItemsPerSection)
    .map((item, index) => announcement(item, `${section}[${index}]`));
  return makeCandidate("morning.announcements", section, "KNOWN", stateFreshness, collection(raw, retained));
}

function summaryCandidate(value) {
  const keys = [
    "activeCourses", "actionRequired", "studentComplete", "overdue", "dueWithin24Hours",
    "quizClosingWithin24Hours", "undatedActions", "sourceConflicts", "announcementsWithin24Hours",
    "calendarTimedVisible", "calendarAllDayVisible", "calendarTimedConflicts",
    "calendarReferenceTimedVisible", "calendarReferenceAllDayVisible", "manualRequired", "manualOptional",
    "manualUnknownObligation", "crossSourceLinkedOccurrences", "crossSourceConflicts", "crossSourceCritical",
    "crossSourceHigh", "crossSourceUnresolved",
  ];
  return makeCandidate("morning.summary", "morning.summary", "KNOWN", "UNKNOWN", {
    available: true,
    ...numericRecord(value, keys, "morning.summary"),
  });
}

function signalsCandidate(value, stateFreshness) {
  const signals = plain(value, "morning.signals");
  return makeCandidate("morning.signals", "morning.signals", "KNOWN", stateFreshness, {
    available: true,
    activityCompletion: numericRecord(signals.activityCompletion, ["totalTracked", "incomplete", "complete", "passed", "failed"], "morning.signals.activityCompletion"),
    courseUpdates: numericRecord(signals.courseUpdates, ["total", "coursesWithUpdates", "providerTimed", "within24Hours", "untimedSignals", "coverageGaps"], "morning.signals.courseUpdates"),
  });
}

function makeCandidate(family, section, knowledge, stateFreshness, content, conflicts = []) {
  return {
    id: family,
    kind: family,
    selectionPriority: PRIORITIES[family],
    state: { knowledge, freshness: stateFreshness, coverage: "UNKNOWN" },
    trust: TRUST,
    authority: AUTHORITY,
    provenance: [{ source: READ_MODEL_VERSION, section }],
    conflicts,
    content,
  };
}

function action(value, path) {
  const item = plain(value, path);
  return {
    kind: textOrNull(item.kind, `${path}.kind`), id: scalarId(item.id, `${path}.id`),
    courseId: scalarId(item.courseId, `${path}.courseId`), courseName: textOrNull(item.courseName, `${path}.courseName`),
    name: textOrNull(item.name, `${path}.name`), actionState: textOrNull(item.actionState, `${path}.actionState`),
    timing: textOrNull(item.timing, `${path}.timing`), timestampUnix: integerOrNull(item.timestampUnix),
    opensUnix: integerOrNull(item.opensUnix), effectiveDeadlineUnix: integerOrNull(item.effectiveDeadlineUnix),
    deadlineKind: textOrNull(item.deadlineKind, `${path}.deadlineKind`), completionState: textOrNull(item.completionState, `${path}.completionState`),
    providerStatus: textOrNull(item.providerStatus, `${path}.providerStatus`), sourceQueue: textOrNull(item.sourceQueue, `${path}.sourceQueue`),
    sourceConflictPresent: item.sourceConflict != null,
  };
}

function announcement(value, path) {
  const item = plain(value, path);
  return {
    id: scalarId(item.id, `${path}.id`), courseId: scalarId(item.courseId, `${path}.courseId`),
    courseName: textOrNull(item.courseName, `${path}.courseName`), title: textOrNull(item.title, `${path}.title`),
    name: textOrNull(item.name, `${path}.name`), createdUnix: integerOrNull(item.createdUnix), modifiedUnix: integerOrNull(item.modifiedUnix),
  };
}

function calendarItem(value, path) {
  const item = plain(value, path);
  const textAllowed = calendarItemTextAllowed(item);
  return {
    providerKey: textOrNull(item.providerKey, `${path}.providerKey`), calendarId: textOrNull(item.calendarId, `${path}.calendarId`),
    calendarName: textOrNull(item.calendarName, `${path}.calendarName`), eventId: textOrNull(item.eventId, `${path}.eventId`),
    summary: textAllowed ? textOrNull(item.summary, `${path}.summary`) : null,
    location: textAllowed ? textOrNull(item.location, `${path}.location`) : null,
    status: textOrNull(item.status, `${path}.status`), transparency: textOrNull(item.transparency, `${path}.transparency`),
    selfResponseStatus: textOrNull(item.selfResponseStatus, `${path}.selfResponseStatus`), calendarRole: textOrNull(item.calendarRole, `${path}.calendarRole`),
    allDay: boolOrNull(item.allDay), pointInTime: boolOrNull(item.pointInTime), startsUnix: integerOrNull(item.startsUnix), endsUnix: integerOrNull(item.endsUnix),
    startDate: textOrNull(item.startDate, `${path}.startDate`), endDateExclusive: textOrNull(item.endDateExclusive, `${path}.endDateExclusive`),
    timing: textOrNull(item.timing, `${path}.timing`), blocking: boolOrNull(item.blocking),
  };
}

function manualCollection(value, path) {
  const raw = array(value, path);
  inputBound(raw, path);
  uniqueItems(raw, manualIdentity, path);
  const retained = raw.slice(0, MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxProjectedItemsPerSection)
    .map((item, index) => manualItem(item, `${path}[${index}]`));
  return collection(raw, retained);
}

function manualItem(value, path) {
  const item = plain(value, path);
  return {
    id: scalarId(item.id, `${path}.id`), title: textOrNull(item.title, `${path}.title`), domain: textOrNull(item.domain, `${path}.domain`),
    kind: textOrNull(item.kind, `${path}.kind`), obligation: textOrNull(item.obligation, `${path}.obligation`), status: textOrNull(item.status, `${path}.status`),
    courseName: textOrNull(item.courseName, `${path}.courseName`), location: textOrNull(item.location, `${path}.location`), sourceLabel: textOrNull(item.sourceLabel, `${path}.sourceLabel`),
    confirmedAtUnix: integerOrNull(item.confirmedAtUnix), allDay: boolOrNull(item.allDay), pointInTime: boolOrNull(item.pointInTime),
    startsUnix: integerOrNull(item.startsUnix), endsUnix: integerOrNull(item.endsUnix), startDate: textOrNull(item.startDate, `${path}.startDate`),
    endDateExclusive: textOrNull(item.endDateExclusive, `${path}.endDateExclusive`),
  };
}

function academicConflict(value, index) {
  const path = `morning.sourceConflicts[${index}]`;
  const item = plain(value, path);
  const conflict = item.conflict == null ? null : plain(item.conflict, `${path}.conflict`);
  const hint = conflict?.titleHint == null ? null : plain(conflict.titleHint, `${path}.conflict.titleHint`);
  const structured = conflict?.structured == null ? null : plain(conflict.structured, `${path}.conflict.structured`);
  const identity = { assignmentId: scalarId(item.assignmentId, `${path}.assignmentId`), courseId: scalarId(item.courseId, `${path}.courseId`), kind: textOrNull(conflict?.kind, `${path}.conflict.kind`), structuredUnix: integerOrNull(structured?.unix) };
  return {
    id: conflictId("academic", identity), kind: identity.kind ?? "academic_source_conflict", assignmentId: identity.assignmentId, courseId: identity.courseId,
    courseName: textOrNull(item.courseName, `${path}.courseName`), name: textOrNull(item.name, `${path}.name`), confidence: textOrNull(conflict?.confidence, `${path}.conflict.confidence`),
    providerFactPreserved: conflict?.providerFactPreserved === true, titleHint: hint == null ? null : { day: integerOrNull(hint.day), month: integerOrNull(hint.month), text: textOrNull(hint.text, `${path}.conflict.titleHint.text`) },
    structured: structured == null ? null : { field: textOrNull(structured.field, `${path}.conflict.structured.field`), unix: integerOrNull(structured.unix), iso: textOrNull(structured.iso, `${path}.conflict.structured.iso`) },
  };
}

function actionConflict(item, index, section) {
  const path = `${section}[${index}].sourceConflict`;
  const conflict = plain(item.sourceConflict, path);
  const hint = conflict.titleHint == null ? null : plain(conflict.titleHint, `${path}.titleHint`);
  const structured = conflict.structured == null ? null : plain(conflict.structured, `${path}.structured`);
  const identity = { item: actionIdentity(item), kind: textOrNull(conflict.kind, `${path}.kind`), structuredUnix: integerOrNull(structured?.unix) };
  return {
    id: conflictId("action", identity), kind: identity.kind ?? "action_source_conflict", itemId: scalarId(item.id, `${section}[${index}].id`),
    confidence: textOrNull(conflict.confidence, `${path}.confidence`), providerFactPreserved: conflict.providerFactPreserved === true,
    titleHint: hint == null ? null : { day: integerOrNull(hint.day), month: integerOrNull(hint.month), text: textOrNull(hint.text, `${path}.titleHint.text`) },
    structured: structured == null ? null : { field: textOrNull(structured.field, `${path}.structured.field`), unix: integerOrNull(structured.unix), iso: textOrNull(structured.iso, `${path}.structured.iso`) },
  };
}

function crossSourceConflict(value, index) {
  const path = `morning.crossSourceAcademic.conflicts[${index}]`;
  const item = plain(value, path);
  const identity = {
    factSourceType: textOrNull(item.factSourceType, `${path}.factSourceType`), candidateSourceType: textOrNull(item.candidateSourceType, `${path}.candidateSourceType`),
    kind: textOrNull(item.kind, `${path}.kind`), courseName: textOrNull(item.courseName, `${path}.courseName`), title: textOrNull(item.title, `${path}.title`),
    field: textOrNull(item.field, `${path}.field`), knownValue: conflictScalar(item.knownValue, `${path}.knownValue`), candidateValue: conflictScalar(item.candidateValue, `${path}.candidateValue`),
  };
  return {
    id: conflictId("cross-source", identity), ...identity, changeType: textOrNull(item.changeType, `${path}.changeType`), direction: textOrNull(item.direction, `${path}.direction`),
    severity: textOrNull(item.severity, `${path}.severity`), reviewRequired: item.reviewRequired === true,
    autoResolveAuthorized: item.autoResolveAuthorized === true, externalWriteAuthorized: item.externalWriteAuthorized === true,
  };
}

function calendarConflict(value, index, section, textAllowedProviderKeys) {
  const path = `${section}.conflicts[${index}]`;
  const item = plain(value, path);
  const identity = { key: textOrNull(item.key, `${path}.key`), leftProviderKey: textOrNull(item.leftProviderKey, `${path}.leftProviderKey`), rightProviderKey: textOrNull(item.rightProviderKey, `${path}.rightProviderKey`), overlapStartUnix: integerOrNull(item.overlapStartUnix), overlapEndUnix: integerOrNull(item.overlapEndUnix) };
  return {
    id: conflictId("calendar", identity), kind: "calendar_time_overlap", ...identity, overlapSeconds: integerOrNull(item.overlapSeconds),
    left: item.left == null ? null : conflictSide(item.left, `${path}.left`, textAllowedProviderKeys),
    right: item.right == null ? null : conflictSide(item.right, `${path}.right`, textAllowedProviderKeys),
  };
}

function conflictSide(value, path, textAllowedProviderKeys) {
  const item = plain(value, path);
  const textAllowed = typeof item.providerKey === "string" && textAllowedProviderKeys.has(item.providerKey);
  return { providerKey: textOrNull(item.providerKey, `${path}.providerKey`), calendarId: textOrNull(item.calendarId, `${path}.calendarId`), eventId: textOrNull(item.eventId, `${path}.eventId`),
    summary: textAllowed ? textOrNull(item.summary, `${path}.summary`) : null,
    location: textAllowed ? textOrNull(item.location, `${path}.location`) : null, status: textOrNull(item.status, `${path}.status`), selfResponseStatus: textOrNull(item.selfResponseStatus, `${path}.selfResponseStatus`), startsUnix: integerOrNull(item.startsUnix), endsUnix: integerOrNull(item.endsUnix) };
}

function limitation(value, path) {
  const item = plain(value, path);
  return { source: textOrNull(item.source, `${path}.source`), code: textOrNull(item.code, `${path}.code`), message: textOrNull(item.message, `${path}.message`) };
}

function unresolvedReasons(value) {
  if (value == null) return [];
  const record = plain(value, "morning.crossSourceAcademic.unresolvedReasons");
  const keys = Object.keys(record).sort();
  if (keys.length > MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxUnresolvedReasonEntries) {
    throw resource("unresolved_reason_count", "morning.crossSourceAcademic.unresolvedReasons", MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxUnresolvedReasonEntries, keys.length);
  }
  return keys.map((key) => ({ reason: text(key, "morning.crossSourceAcademic.unresolvedReasons.[key]"), count: integerOrNull(record[key]) }));
}

function numericRecord(value, keys, path) {
  if (value == null) return null;
  const record = plain(value, path);
  return Object.fromEntries(keys.map((key) => [key, integerOrNull(record[key])]));
}

function collection(raw, retained) {
  return { available: true, total: raw.length, retained: retained.length, truncated: raw.length > retained.length, items: retained };
}

function freshness(value, path) {
  if (value == null) return "UNKNOWN";
  const map = { fresh: "FRESH", stale: "STALE", expired: "EXPIRED", incomplete: "UNKNOWN", unknown: "UNKNOWN", uninitialized: "UNKNOWN" };
  if (!Object.hasOwn(map, value)) throw error(`unsupported freshness value at ${path}`, "unsupported_morning_brief_freshness", { path, value: stringOrNull(value) });
  return map[value];
}

function assertFamilyPolicy(candidates) {
  const expected = Object.entries(PRIORITIES);
  if (candidates.length !== expected.length) throw error("candidate family count mismatch", "candidate_family_contract_violation");
  for (let index = 0; index < expected.length; index += 1) {
    const [family, priority] = expected[index];
    const candidate = candidates[index];
    if (candidate.id !== family || candidate.kind !== family || candidate.selectionPriority !== priority) {
      throw error("candidate family policy mismatch", "candidate_family_contract_violation", { index, family, priority });
    }
  }
}

function inputBound(value, path) {
  if (value.length > MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxInputSectionItems) throw resource("input_section_items", path, MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxInputSectionItems, value.length);
}
function safetyBound(value, path) {
  if (value.length > MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxSafetyItemsPerSection) throw resource("safety_items", path, MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxSafetyItemsPerSection, value.length);
}
function uniqueItems(items, identityFn, path) {
  const seen = new Set();
  for (let index = 0; index < items.length; index += 1) {
    const item = plain(items[index], `${path}[${index}]`);
    const identity = identityFn(item);
    if (identity == null) continue;
    if (seen.has(identity)) throw error(`duplicate identity in ${path}`, "duplicate_morning_brief_section_identity", { path, identity });
    seen.add(identity);
  }
}
function uniqueConflictIds(conflicts, path) {
  const seen = new Set();
  for (const conflict of conflicts) {
    if (seen.has(conflict.id)) throw error(`duplicate conflict identity in ${path}`, "duplicate_morning_brief_conflict_identity", { path, conflictId: conflict.id });
    seen.add(conflict.id);
  }
}

function actionIdentity(item) { return item.id == null ? null : `action:${identityPart(item.kind)}:${identityPart(item.id)}:${identityPart(item.courseId)}`; }
function announcementIdentity(item) { return item.id == null ? null : `announcement:${identityPart(item.courseId)}:${identityPart(item.id)}`; }
function manualIdentity(item) { return item.id == null ? null : `manual:${identityPart(item.id)}`; }
function calendarIdentity(item) {
  if (item.providerKey != null) return `calendar:${identityPart(item.providerKey)}`;
  return item.eventId == null ? null : `calendar:${identityPart(item.calendarId)}:${identityPart(item.eventId)}:${identityPart(item.startsUnix)}:${identityPart(item.startDate)}`;
}
function identityPart(value) { return value == null ? "" : ["string", "number", "boolean"].includes(typeof value) ? String(value) : ""; }
function conflictId(namespace, identity) { return `morning-conflict:${namespace}:${createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 32)}`; }

function plain(value, path) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw error(`${path} must be a plain object`, "invalid_morning_brief_context_input", { path });
  }
  return value;
}
function array(value, path) {
  if (!Array.isArray(value)) throw error(`${path} must be an array`, "invalid_morning_brief_context_input", { path });
  return value;
}
function text(value, path) {
  if (typeof value !== "string" || value.length === 0) throw error(`${path} must be a non-empty string`, "invalid_morning_brief_context_input", { path });
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes > MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxTextUtf8Bytes) throw resource("text_utf8_bytes", path, MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxTextUtf8Bytes, bytes);
  return value;
}
function textOrNull(value, path) { return value == null ? null : text(value, path); }
function scalarId(value, path) {
  if (value == null) return null;
  if (typeof value === "string") return text(value, path);
  if (Number.isSafeInteger(value)) return value;
  throw error(`${path} must be a bounded string, safe integer or null`, "invalid_morning_brief_context_input", { path });
}
function conflictScalar(value, path) { return value == null ? null : typeof value === "string" ? text(value, path) : Number.isSafeInteger(value) ? value : (() => { throw error(`${path} must be a bounded string, safe integer or null`, "invalid_morning_brief_context_input", { path }); })(); }
function integerOrNull(value) { return Number.isSafeInteger(value) ? value : null; }
function nonNegativeOr(value, fallback) { return Number.isSafeInteger(value) && value >= 0 ? value : fallback; }
function boolOrNull(value) { return typeof value === "boolean" ? value : null; }
function stringOrNull(value) { return typeof value === "string" ? value : null; }
function deepFreeze(root) {
  const stack = [root]; const seen = new Set();
  while (stack.length > 0) {
    const value = stack.pop();
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value); for (const child of Object.values(value)) stack.push(child); Object.freeze(value);
  }
  return root;
}
function resource(resourceName, path, limit, actual) { return error(`Morning Brief context candidate resource limit exceeded at ${path}`, "morning_brief_context_resource_limit", { resource: resourceName, path, limit, actual }); }
function error(message, code, details = null) { return new MorningBriefContextCandidatesError(message, code, details); }
