import { normalizeCourseName } from "./context-correlation.js";
import { detectCriticalAcademicConflicts } from "./critical-academic-conflicts.js";

const MAX_EXPLICIT_LINKS = 100;

export function buildCalendarAcademicCorrelation({
  academicBrief,
  calendar,
  manual = null,
  nowUnix,
  explicitLinks = {},
} = {}) {
  if (!academicBrief || typeof academicBrief !== "object") throw new TypeError("academicBrief is required");
  if (!calendar || typeof calendar !== "object") throw new TypeError("calendar read model is required");
  if (manual !== null && typeof manual !== "object") throw new TypeError("manual read model must be an object or null");
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");
  validateExplicitLinks(explicitLinks);

  const knownFacts = Object.freeze([
    ...knownFactsFromAcademicBrief(academicBrief),
    ...knownFactsFromManual(manual),
  ]);
  const factsByKey = new Map(knownFacts.map((fact) => [fact.factKey, fact]));
  const titleIndex = buildUniqueTitleIndex(knownFacts);
  const occurrences = Array.isArray(calendar.occurrences) ? calendar.occurrences : [];

  const links = [];
  const candidates = [];
  const unresolved = [];
  let agreementCount = 0;

  for (const occurrence of occurrences) {
    const resolution = resolveOccurrenceTarget({ occurrence, factsByKey, titleIndex, explicitLinks });
    if (resolution.status !== "linked") {
      unresolved.push(Object.freeze({
        sourceType: "calendar",
        occurrenceKey: safeKey(occurrence?.providerKey),
        reason: resolution.reason,
        candidateFactKeys: Object.freeze([...(resolution.candidateFactKeys || [])]),
      }));
      continue;
    }

    const fact = resolution.fact;
    const comparison = compareOccurrenceToFact({ occurrence, fact, nowUnix });
    candidates.push(...comparison.changeCandidates);
    if (comparison.agreement) agreementCount += 1;
    links.push(Object.freeze({
      occurrenceKey: safeKey(occurrence.providerKey),
      factKey: fact.factKey,
      factSourceType: fact.sourceType,
      kind: fact.kind,
      courseName: fact.courseName,
      title: fact.title,
      matchStrength: resolution.matchStrength,
      explicitConfirmed: resolution.matchStrength === "explicit_confirmed",
      comparableFields: comparison.comparableFields,
      agreement: comparison.agreement,
      derivedCandidateCount: comparison.changeCandidates.length,
      autoResolveAuthorized: false,
      externalWriteAuthorized: false,
    }));
  }

  const conflictView = detectCriticalAcademicConflicts({ knownFacts, changeCandidates: candidates });
  const limitations = [];
  if (calendar?.freshness?.state && calendar.freshness.state !== "fresh") {
    limitations.push(Object.freeze({
      source: "google_calendar",
      code: "calendar_correlation_uses_retained_state",
      message: "Calendar correlation uses retained non-fresh Calendar evidence; conflicts remain review-only and absence is not established.",
    }));
  }
  if (manual && manual.status !== "verified") {
    limitations.push(Object.freeze({
      source: "manual_commitments",
      code: "manual_correlation_source_not_verified",
      message: "Manual commitment correlation is limited because the manual projection is not verified.",
    }));
  }

  return Object.freeze({
    version: "calendar-academic-correlation-v1",
    generatedAtUnix: nowUnix,
    matchPolicy: "explicit_or_exact_normalized_unique_title_only",
    knownFacts,
    links: Object.freeze(links.sort(compareLinks)),
    changeCandidates: Object.freeze(candidates.sort(compareCandidates)),
    conflicts: conflictView.conflicts,
    unresolved: Object.freeze([
      ...unresolved,
      ...conflictView.unresolved.map((item) => Object.freeze({
        sourceType: "derived_change_candidate",
        occurrenceKey: candidateOccurrenceKey(item.candidateKey),
        reason: item.reason,
        candidateFactKeys: item.candidateFactKeys,
      })),
    ].sort(compareUnresolved)),
    limitations: Object.freeze(limitations),
    summary: Object.freeze({
      knownFacts: knownFacts.length,
      calendarOccurrences: occurrences.length,
      linkedOccurrences: links.length,
      unlinkedOccurrences: unresolved.length,
      derivedChangeCandidates: candidates.length,
      agreements: agreementCount,
      conflicts: conflictView.summary.conflicts,
      critical: conflictView.summary.critical,
      high: conflictView.summary.high,
      unresolvedChangeCandidates: conflictView.summary.unresolved,
      explicitConfirmedLinks: links.filter((item) => item.matchStrength === "explicit_confirmed").length,
      exactNormalizedUniqueTitleLinks: links.filter((item) => item.matchStrength === "exact_normalized_unique_title").length,
    }),
    absenceClaimAllowed: false,
    autoResolveAuthorized: false,
    externalWriteAuthorized: false,
  });
}

function knownFactsFromAcademicBrief(brief) {
  const facts = [];
  for (const item of brief.nextItems || []) {
    if (item.kind === "assignment" && Number.isInteger(item.effectiveDeadlineUnix)) {
      facts.push(Object.freeze({
        factKey: `moodle:assignment:${item.id}`,
        sourceType: "moodle",
        kind: "assignment",
        courseName: textOrNull(item.courseName),
        title: textOrNull(item.name),
        startsUnix: null,
        endsUnix: null,
        deadlineUnix: item.effectiveDeadlineUnix,
        location: null,
        status: "active",
      }));
    }
  }
  return facts;
}

function knownFactsFromManual(manual) {
  if (!manual || !Array.isArray(manual.active)) return [];
  return manual.active
    .filter((item) => item && item.status !== "cancelled")
    .map((item) => Object.freeze({
      factKey: `manual:${item.id}`,
      sourceType: "manual",
      kind: manualKind(item.kind),
      courseName: textOrNull(item.courseName),
      title: textOrNull(item.title),
      startsUnix: integerOrNull(item.startsUnix),
      endsUnix: integerOrNull(item.endsUnix),
      deadlineUnix: manualDeadline(item),
      location: textOrNull(item.location),
      status: "active",
    }))
    .filter((fact) => fact.courseName || fact.title);
}

function manualKind(value) {
  if (["exam", "resit", "assignment", "class", "event"].includes(value)) return value;
  return "event";
}

function manualDeadline(item) {
  if (item?.kind !== "assignment") return null;
  if (Number.isInteger(item.deadlineUnix)) return item.deadlineUnix;
  if (item.pointInTime === true && Number.isInteger(item.startsUnix)) return item.startsUnix;
  return null;
}

function buildUniqueTitleIndex(facts) {
  const index = new Map();
  for (const fact of facts) {
    const normalized = normalizeCourseName(fact.title || "");
    if (!normalized) continue;
    const entries = index.get(normalized) || [];
    entries.push(fact.factKey);
    index.set(normalized, entries);
  }
  return index;
}

function resolveOccurrenceTarget({ occurrence, factsByKey, titleIndex, explicitLinks }) {
  if (!occurrence || typeof occurrence !== "object") return { status: "unlinked", reason: "invalid_occurrence" };
  const occurrenceKey = safeKey(occurrence.providerKey);
  const explicitFactKey = occurrenceKey ? explicitLinks[occurrenceKey] : undefined;
  if (explicitFactKey !== undefined) {
    const fact = factsByKey.get(explicitFactKey);
    if (!fact) return { status: "unlinked", reason: "explicit_link_target_missing", candidateFactKeys: [explicitFactKey] };
    return { status: "linked", fact, matchStrength: "explicit_confirmed" };
  }
  const normalizedTitle = normalizeCourseName(occurrence.summary || "");
  if (!normalizedTitle) return { status: "unlinked", reason: "calendar_title_missing" };
  const matches = titleIndex.get(normalizedTitle) || [];
  if (matches.length === 0) return { status: "unlinked", reason: "no_exact_title_match" };
  if (matches.length > 1) return { status: "unlinked", reason: "ambiguous_exact_title_match", candidateFactKeys: [...matches].sort() };
  return { status: "linked", fact: factsByKey.get(matches[0]), matchStrength: "exact_normalized_unique_title" };
}

function compareOccurrenceToFact({ occurrence, fact, nowUnix }) {
  const changeCandidates = [];
  const fields = [];
  let comparable = false;
  const observedUnix = Number.isInteger(occurrence.sourceUpdatedUnix) && occurrence.sourceUpdatedUnix <= nowUnix
    ? occurrence.sourceUpdatedUnix
    : nowUnix;
  const base = {
    sourceType: "calendar",
    courseName: fact.courseName,
    title: fact.title,
    observedUnix,
    evidenceRef: safeKey(occurrence.providerKey),
  };

  if (occurrence.status === "cancelled") {
    fields.push("status");
    changeCandidates.push({
      ...base,
      candidateKey: candidateKey(occurrence, "cancellation"),
      changeType: "cancellation",
    });
    return Object.freeze({
      agreement: false,
      comparableFields: Object.freeze(fields),
      changeCandidates: Object.freeze(changeCandidates),
    });
  }

  if (Number.isInteger(fact.deadlineUnix) && Number.isInteger(occurrence.startsUnix)) {
    comparable = true;
    fields.push("deadlineUnix");
    if (fact.deadlineUnix !== occurrence.startsUnix) {
      changeCandidates.push({
        ...base,
        candidateKey: candidateKey(occurrence, "deadline"),
        changeType: "deadline_change",
        newDeadlineUnix: occurrence.startsUnix,
      });
    }
  } else if (Number.isInteger(fact.startsUnix) && Number.isInteger(occurrence.startsUnix)) {
    comparable = true;
    fields.push("startsUnix");
    if (fact.startsUnix !== occurrence.startsUnix) {
      changeCandidates.push({
        ...base,
        candidateKey: candidateKey(occurrence, "time"),
        changeType: "time_change",
        newStartsUnix: occurrence.startsUnix,
        newEndsUnix: integerOrNull(occurrence.endsUnix),
      });
    }
  }

  if (fact.location && occurrence.location) {
    comparable = true;
    fields.push("location");
    if (normalizeCourseName(fact.location) !== normalizeCourseName(occurrence.location)) {
      changeCandidates.push({
        ...base,
        candidateKey: candidateKey(occurrence, "location"),
        changeType: "location_change",
        newLocation: occurrence.location,
      });
    }
  }

  return Object.freeze({
    agreement: comparable && changeCandidates.length === 0,
    comparableFields: Object.freeze(fields),
    changeCandidates: Object.freeze(changeCandidates),
  });
}

function candidateKey(occurrence, suffix) {
  return `calendar:${safeKey(occurrence?.providerKey) || "unknown"}:${suffix}`;
}

function candidateOccurrenceKey(candidateKey) {
  if (typeof candidateKey !== "string" || !candidateKey.startsWith("calendar:")) return null;
  return candidateKey.replace(/^calendar:/, "").replace(/:(?:deadline|time|location|cancellation)$/, "");
}

function validateExplicitLinks(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("explicitLinks must be an object");
  const entries = Object.entries(value);
  if (entries.length > MAX_EXPLICIT_LINKS) throw new RangeError(`explicitLinks must contain at most ${MAX_EXPLICIT_LINKS} entries`);
  for (const [occurrenceKey, factKey] of entries) {
    if (!safeKey(occurrenceKey) || !safeKey(factKey)) throw new TypeError("explicitLinks contains an invalid key or target");
  }
}

function compareLinks(left, right) {
  return left.factKey.localeCompare(right.factKey) || String(left.occurrenceKey).localeCompare(String(right.occurrenceKey));
}

function compareCandidates(left, right) {
  return left.candidateKey.localeCompare(right.candidateKey);
}

function compareUnresolved(left, right) {
  return String(left.occurrenceKey || "").localeCompare(String(right.occurrenceKey || "")) || left.reason.localeCompare(right.reason);
}

function safeKey(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 500) return null;
  return value;
}

function textOrNull(value) {
  if (typeof value !== "string") return null;
  const normalized = value.normalize("NFKC").replace(/\s+/g, " ").trim();
  return normalized || null;
}

function integerOrNull(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}
