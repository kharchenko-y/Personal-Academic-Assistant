import { normalizeCourseName } from "./context-correlation.js";

const FACT_KINDS = new Set(["exam", "resit", "assignment", "class", "event"]);
const CHANGE_TYPES = new Set(["time_change", "deadline_change", "cancellation", "location_change"]);
const SOURCE_TYPES = new Set(["moodle", "teams", "calendar", "email", "manual"]);

export function normalizeKnownAcademicFact(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("Known academic fact is invalid");
  if (!FACT_KINDS.has(value.kind)) throw invalid("Known academic fact kind is invalid");
  if (!SOURCE_TYPES.has(value.sourceType)) throw invalid("Known academic fact source is invalid");
  const factKey = requiredKey(value.factKey, "factKey");
  const courseName = textOrNull(value.courseName);
  const title = textOrNull(value.title);
  if (!courseName && !title) throw invalid("Known academic fact needs a course or title");
  return Object.freeze({
    factKey,
    sourceType: value.sourceType,
    kind: value.kind,
    courseName,
    title,
    startsUnix: optionalUnix(value.startsUnix),
    endsUnix: optionalUnix(value.endsUnix),
    deadlineUnix: optionalUnix(value.deadlineUnix),
    location: textOrNull(value.location),
    status: value.status === "cancelled" ? "cancelled" : value.status === "completed" ? "completed" : "active",
  });
}

export function normalizeAcademicChangeCandidate(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("Academic change candidate is invalid");
  if (!CHANGE_TYPES.has(value.changeType)) throw invalid("Academic change type is invalid");
  if (!SOURCE_TYPES.has(value.sourceType)) throw invalid("Academic change source is invalid");
  const candidateKey = requiredKey(value.candidateKey, "candidateKey");
  const courseName = textOrNull(value.courseName);
  const title = textOrNull(value.title);
  if (!courseName && !title) throw invalid("Academic change candidate needs a course or title");
  const newStartsUnix = optionalUnix(value.newStartsUnix);
  const newEndsUnix = optionalUnix(value.newEndsUnix);
  const newDeadlineUnix = optionalUnix(value.newDeadlineUnix);
  const newLocation = textOrNull(value.newLocation);
  if (newStartsUnix !== null && newEndsUnix !== null && newEndsUnix < newStartsUnix) throw invalid("Academic change time range is invalid");
  if (value.changeType === "time_change" && newStartsUnix === null) throw invalid("Time change requires newStartsUnix");
  if (value.changeType === "deadline_change" && newDeadlineUnix === null) throw invalid("Deadline change requires newDeadlineUnix");
  if (value.changeType === "location_change" && !newLocation) throw invalid("Location change requires newLocation");
  return Object.freeze({
    version: "academic-change-candidate-v1",
    candidateKey,
    sourceType: value.sourceType,
    changeType: value.changeType,
    courseName,
    title,
    observedUnix: requiredUnix(value.observedUnix, "observedUnix"),
    newStartsUnix,
    newEndsUnix,
    newDeadlineUnix,
    newLocation,
    evidenceRef: textOrNull(value.evidenceRef),
    reviewState: "needs_review",
    contentTrust: value.sourceType === "manual" ? "user_confirmed" : "untrusted",
    externalWriteAuthorized: false,
  });
}

export function detectCriticalAcademicConflicts({ knownFacts, changeCandidates } = {}) {
  if (!Array.isArray(knownFacts)) throw new TypeError("knownFacts must be an array");
  if (!Array.isArray(changeCandidates)) throw new TypeError("changeCandidates must be an array");
  const facts = knownFacts.map(normalizeKnownAcademicFact);
  const candidates = changeCandidates.map(normalizeAcademicChangeCandidate);
  const conflicts = [];
  const unresolved = [];

  for (const candidate of candidates) {
    const matches = facts.filter((fact) => fact.status === "active" && exactTargetMatch(fact, candidate));
    if (matches.length !== 1) {
      unresolved.push(Object.freeze({
        candidateKey: candidate.candidateKey,
        reason: matches.length === 0 ? "no_exact_target" : "ambiguous_exact_target",
        candidateFactKeys: Object.freeze(matches.map((fact) => fact.factKey).sort()),
      }));
      continue;
    }
    const fact = matches[0];
    const conflict = compareChange(fact, candidate);
    if (conflict) conflicts.push(conflict);
  }

  conflicts.sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || a.candidateKey.localeCompare(b.candidateKey));
  unresolved.sort((a, b) => a.candidateKey.localeCompare(b.candidateKey));

  return Object.freeze({
    version: "critical-academic-conflicts-v1",
    conflicts: Object.freeze(conflicts),
    unresolved: Object.freeze(unresolved),
    summary: Object.freeze({
      candidates: candidates.length,
      conflicts: conflicts.length,
      critical: conflicts.filter((item) => item.severity === "critical").length,
      high: conflicts.filter((item) => item.severity === "high").length,
      unresolved: unresolved.length,
    }),
  });
}

function exactTargetMatch(fact, candidate) {
  const factCourse = normalizeCourseName(fact.courseName || "");
  const candidateCourse = normalizeCourseName(candidate.courseName || "");
  if (factCourse && candidateCourse && factCourse !== candidateCourse) return false;
  const factTitle = normalizeCourseName(fact.title || "");
  const candidateTitle = normalizeCourseName(candidate.title || "");
  if (factTitle && candidateTitle && factTitle !== candidateTitle) return false;
  return Boolean((factCourse && candidateCourse) || (factTitle && candidateTitle));
}

function compareChange(fact, candidate) {
  if (candidate.changeType === "time_change") {
    if (!Number.isInteger(fact.startsUnix) || fact.startsUnix === candidate.newStartsUnix) return null;
    return conflict(fact, candidate, {
      field: "startsUnix",
      knownValue: fact.startsUnix,
      candidateValue: candidate.newStartsUnix,
      severity: ["exam", "resit"].includes(fact.kind) && candidate.newStartsUnix < fact.startsUnix ? "critical" : "high",
      direction: candidate.newStartsUnix < fact.startsUnix ? "earlier" : "later",
    });
  }
  if (candidate.changeType === "deadline_change") {
    if (!Number.isInteger(fact.deadlineUnix) || fact.deadlineUnix === candidate.newDeadlineUnix) return null;
    return conflict(fact, candidate, {
      field: "deadlineUnix",
      knownValue: fact.deadlineUnix,
      candidateValue: candidate.newDeadlineUnix,
      severity: candidate.newDeadlineUnix < fact.deadlineUnix ? "critical" : "high",
      direction: candidate.newDeadlineUnix < fact.deadlineUnix ? "earlier" : "later",
    });
  }
  if (candidate.changeType === "cancellation") {
    return conflict(fact, candidate, {
      field: "status",
      knownValue: fact.status,
      candidateValue: "cancelled",
      severity: "critical",
      direction: "cancelled",
    });
  }
  if (candidate.changeType === "location_change") {
    if (!fact.location || normalizeCourseName(fact.location) === normalizeCourseName(candidate.newLocation)) return null;
    return conflict(fact, candidate, {
      field: "location",
      knownValue: fact.location,
      candidateValue: candidate.newLocation,
      severity: "high",
      direction: "changed",
    });
  }
  return null;
}

function conflict(fact, candidate, change) {
  return Object.freeze({
    conflictKey: `${fact.factKey}<->${candidate.candidateKey}:${change.field}`,
    factKey: fact.factKey,
    candidateKey: candidate.candidateKey,
    factSourceType: fact.sourceType,
    candidateSourceType: candidate.sourceType,
    kind: fact.kind,
    courseName: fact.courseName || candidate.courseName,
    title: fact.title || candidate.title,
    changeType: candidate.changeType,
    field: change.field,
    knownValue: change.knownValue,
    candidateValue: change.candidateValue,
    direction: change.direction,
    severity: change.severity,
    reviewRequired: true,
    autoResolveAuthorized: false,
    externalWriteAuthorized: false,
  });
}

function severityRank(value) {
  return value === "critical" ? 0 : 1;
}

function invalid(message) {
  return new AcademicConflictError(message, "invalid_academic_change_input");
}

function requiredKey(value, field) {
  if (typeof value !== "string" || value.length === 0 || value.length > 500) throw invalid(`${field} is invalid`);
  return value;
}

function requiredUnix(value, field) {
  if (!Number.isInteger(value) || value < 0) throw invalid(`${field} is invalid`);
  return value;
}

function optionalUnix(value) {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < 0) throw invalid("Academic timestamp is invalid");
  return value;
}

function textOrNull(value) {
  if (typeof value !== "string") return null;
  const normalized = value.normalize("NFKC").replace(/\s+/g, " ").trim();
  return normalized || null;
}

export class AcademicConflictError extends Error {
  constructor(message, code = "academic_conflict_error") {
    super(message);
    this.name = "AcademicConflictError";
    this.code = code;
  }
}
