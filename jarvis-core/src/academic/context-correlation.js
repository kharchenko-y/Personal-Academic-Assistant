import {
  normalizeEmailSemanticReviewDecision,
} from "./email-semantic-review.js";
import { resolveTrustedEmailSemanticReview } from "./email-semantic-review-authority.js";

const SOURCE_TYPES = new Set(["teams", "calendar", "email", "manual", "local_file", "moodle"]);

export function buildCourseCorrelationGraph({
  moodleCourses,
  externalRefs = [],
  explicitAliases = [],
} = {}) {
  if (!Array.isArray(moodleCourses)) throw new TypeError("moodleCourses must be an array");
  if (!Array.isArray(externalRefs)) throw new TypeError("externalRefs must be an array");
  if (!Array.isArray(explicitAliases)) throw new TypeError("explicitAliases must be an array");

  const courses = normalizeCourses(moodleCourses);
  const refs = externalRefs.map(normalizeExternalRef);
  const aliases = normalizeAliases(explicitAliases, courses, refs);
  const courseNames = buildCourseNameIndex(courses);
  const aliasByRef = new Map(aliases.map((alias) => [alias.refKey, alias]));
  const edges = [];
  const unlinked = [];

  for (const ref of refs) {
    const alias = aliasByRef.get(ref.refKey);
    if (alias) {
      edges.push(Object.freeze({
        edgeKey: `course:${alias.courseId}<-${ref.refKey}`,
        courseId: alias.courseId,
        refKey: ref.refKey,
        sourceType: ref.sourceType,
        relation: "same_course",
        strength: "manual_confirmed",
        evidence: Object.freeze({ aliasId: alias.aliasId, confirmedBy: alias.confirmedBy }),
      }));
      continue;
    }

    if (!ref.courseName) {
      unlinked.push(Object.freeze({ ...ref, reason: "no_course_hint" }));
      continue;
    }
    const normalized = normalizeCourseName(ref.courseName);
    const matches = courseNames.get(normalized) || [];
    if (matches.length === 1) {
      edges.push(Object.freeze({
        edgeKey: `course:${matches[0]}<-${ref.refKey}`,
        courseId: matches[0],
        refKey: ref.refKey,
        sourceType: ref.sourceType,
        relation: "same_course",
        strength: "exact_normalized_name",
        evidence: Object.freeze({ normalizedName: normalized }),
      }));
    } else if (matches.length > 1) {
      unlinked.push(Object.freeze({ ...ref, reason: "ambiguous_exact_name", candidateCourseIds: Object.freeze([...matches]) }));
    } else {
      unlinked.push(Object.freeze({ ...ref, reason: "no_exact_course_match" }));
    }
  }

  return Object.freeze({
    version: "course-correlation-graph-v1",
    courses: Object.freeze(courses),
    externalRefs: Object.freeze(refs),
    edges: Object.freeze(edges.sort(compareEdges)),
    unlinked: Object.freeze(unlinked.sort((a, b) => a.refKey.localeCompare(b.refKey))),
    summary: Object.freeze({
      courses: courses.length,
      externalRefs: refs.length,
      linked: edges.length,
      unlinked: unlinked.length,
      manualConfirmed: edges.filter((edge) => edge.strength === "manual_confirmed").length,
      exactNormalizedName: edges.filter((edge) => edge.strength === "exact_normalized_name").length,
    }),
  });
}

export function createCourseExternalRefs({
  teamsSignals = [],
  manualCommitments = [],
  emailCommitments = [],
  emailReviewAuthority = null,
  emailCandidateProvenance = null,
} = {}) {
  if (!Array.isArray(teamsSignals) || !Array.isArray(manualCommitments) || !Array.isArray(emailCommitments)) {
    throw new TypeError("source collections must be arrays");
  }
  const refs = [];
  for (const signal of teamsSignals) {
    refs.push({
      refKey: `teams:${requiredKey(signal.signalKey, "Teams signalKey")}`,
      sourceType: "teams",
      sourceId: signal.signalKey,
      courseName: textOrNull(signal.teamName),
      label: textOrNull(signal.title) || textOrNull(signal.textPreview),
    });
  }
  for (const item of manualCommitments) {
    refs.push({
      refKey: `manual:${requiredKey(item.id, "manual commitment id")}`,
      sourceType: "manual",
      sourceId: item.id,
      courseName: textOrNull(item.courseName),
      label: textOrNull(item.title),
    });
  }
  for (const reviewedItem of emailCommitments) {
    const item = requireReviewedEmailCorrelationInput(
      reviewedItem,
      emailReviewAuthority,
      emailCandidateProvenance,
    );
    const key = item.candidateKey;
    refs.push({
      refKey: `email:${requiredKey(key, "email candidate key")}`,
      sourceType: "email",
      sourceId: key,
      courseName: textOrNull(item.courseHint),
      label: textOrNull(item.title),
    });
  }
  return Object.freeze(refs.map(normalizeExternalRef));
}

export function normalizeCourseName(value) {
  if (typeof value !== "string") return "";
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function requireReviewedEmailCorrelationInput(value, emailReviewAuthority, emailCandidateProvenance) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !value.candidate || !value.reviewDecision) {
    throw new CorrelationError("Email candidate requires an explicit review decision", "email_semantic_review_required");
  }

  const candidate = value.candidate;
  let decision;
  try {
    decision = normalizeEmailSemanticReviewDecision(value.reviewDecision);
  } catch (error) {
    throw new CorrelationError(
      "Email review decision failed integrity validation",
      error?.code === "email_semantic_review_integrity_mismatch"
        ? "email_semantic_review_integrity_mismatch"
        : "email_semantic_review_required",
    );
  }

  const candidateKey = typeof candidate.candidateKey === "string" ? candidate.candidateKey : null;
  if (!candidateKey || decision.candidateFamily !== "academic_email_commitment" || decision.candidateKey !== candidateKey) {
    throw new CorrelationError("Email review does not target this academic commitment", "email_semantic_review_mismatch");
  }

  let review;
  try {
    review = resolveTrustedEmailSemanticReview({
      candidate,
      reviewDecisions: [decision],
      authorityReadModel: emailReviewAuthority,
      candidateProvenanceReadModel: emailCandidateProvenance,
    });
  } catch (error) {
    throw new CorrelationError(
      "Email candidate failed trusted semantic review validation",
      error?.code || "email_semantic_review_authority_required",
    );
  }

  if (review.state === "stale_review") {
    throw new CorrelationError("Email candidate changed after review", "email_semantic_review_stale");
  }
  if (review.state === "review_authority_mismatch") {
    throw new CorrelationError("Email review authority does not match the durable review decision", "email_semantic_review_authority_mismatch");
  }
  if (review.state === "review_authority_decision_missing") {
    throw new CorrelationError("Latest trusted email review authority references another decision", "email_semantic_review_authority_decision_missing");
  }
  if (review.state === "candidate_provenance_unavailable") {
    throw new CorrelationError("Email candidate lacks verified canonical normalization provenance", "email_semantic_candidate_provenance_required");
  }
  if (review.state === "candidate_provenance_mismatch") {
    throw new CorrelationError("Email candidate provenance does not match trusted review authority", "email_semantic_candidate_provenance_mismatch");
  }
  if (review.state !== "approved_for_correlation"
      || review.semanticReferenceAuthorized !== true
      || review.academicCorrelationAuthorized !== true
      || review.authorityTrust !== "trusted_local_operator_journal"
      || review.candidateProvenanceTrust !== "trusted_local_normalizer_journal"
      || typeof review.candidateProvenanceEventKey !== "string"
      || review.candidateProvenanceEventKey.length === 0
      || !Number.isSafeInteger(review.candidateProvenanceSequence)
      || review.candidateProvenanceSequence <= 0
      || review.orderingAuthority !== "authority_sequence"
      || !Number.isSafeInteger(review.authoritySequence)
      || review.authoritySequence <= 0
      || review.externalWriteAuthorized !== false
      || review.gmailWriteAuthorized !== false
      || review.taskCreationAuthorized !== false
      || review.absenceClaimAllowed !== false
      || review.teamsAbsenceClaimAllowed !== false
      || review.contentTrust !== "untrusted"
      || review.instructionAuthority !== "none") {
    throw new CorrelationError("Email candidate lacks trusted operator authority for academic correlation", "email_semantic_review_authority_required");
  }

  return candidate;
}

function normalizeCourses(values) {
  const ids = new Set();
  return values.map((course) => {
    if (!course || typeof course !== "object") throw new CorrelationError("Moodle course is invalid", "invalid_course_correlation_input");
    if (!Number.isInteger(course.id) || course.id <= 0) throw new CorrelationError("Moodle course id is invalid", "invalid_course_correlation_input");
    if (ids.has(course.id)) throw new CorrelationError("Duplicate Moodle course id", "duplicate_course_correlation_input");
    ids.add(course.id);
    const name = textOrNull(course.name);
    const shortName = textOrNull(course.shortName ?? course.short_name);
    if (!name && !shortName) throw new CorrelationError("Moodle course requires a name", "invalid_course_correlation_input");
    return Object.freeze({ id: course.id, name, shortName });
  }).sort((a, b) => a.id - b.id);
}

function normalizeExternalRef(value) {
  if (!value || typeof value !== "object") throw new CorrelationError("External course ref is invalid", "invalid_course_correlation_input");
  const refKey = requiredKey(value.refKey, "external refKey");
  if (!SOURCE_TYPES.has(value.sourceType) || value.sourceType === "moodle") {
    throw new CorrelationError("External sourceType is invalid", "invalid_course_correlation_input");
  }
  return Object.freeze({
    refKey,
    sourceType: value.sourceType,
    sourceId: textOrNull(value.sourceId),
    courseName: textOrNull(value.courseName),
    label: textOrNull(value.label),
  });
}

function normalizeAliases(values, courses, refs) {
  const courseIds = new Set(courses.map((course) => course.id));
  const refKeys = new Set(refs.map((ref) => ref.refKey));
  const seenRefs = new Set();
  return values.map((value, index) => {
    if (!value || typeof value !== "object") throw new CorrelationError("Course alias is invalid", "invalid_course_alias");
    const refKey = requiredKey(value.refKey, "alias refKey");
    if (!refKeys.has(refKey)) throw new CorrelationError("Course alias points to unknown external ref", "invalid_course_alias");
    if (seenRefs.has(refKey)) throw new CorrelationError("Multiple aliases target one external ref", "duplicate_course_alias");
    seenRefs.add(refKey);
    if (!Number.isInteger(value.courseId) || !courseIds.has(value.courseId)) {
      throw new CorrelationError("Course alias points to unknown Moodle course", "invalid_course_alias");
    }
    const confirmedBy = textOrNull(value.confirmedBy);
    if (!confirmedBy) throw new CorrelationError("Course alias requires confirmation provenance", "invalid_course_alias");
    return Object.freeze({
      aliasId: textOrNull(value.aliasId) || `alias-${index + 1}`,
      refKey,
      courseId: value.courseId,
      confirmedBy,
    });
  });
}

function buildCourseNameIndex(courses) {
  const index = new Map();
  for (const course of courses) {
    for (const raw of [course.name, course.shortName]) {
      const key = normalizeCourseName(raw);
      if (!key) continue;
      const ids = index.get(key) || [];
      if (!ids.includes(course.id)) ids.push(course.id);
      index.set(key, ids.sort((a, b) => a - b));
    }
  }
  return index;
}

function compareEdges(a, b) {
  if (a.courseId !== b.courseId) return a.courseId - b.courseId;
  return a.refKey.localeCompare(b.refKey);
}

function requiredKey(value, label) {
  if (typeof value !== "string" || value.length === 0 || value.length > 500) {
    throw new CorrelationError(`${label} is invalid`, "invalid_course_correlation_input");
  }
  return value;
}

function textOrNull(value) {
  if (typeof value !== "string") return null;
  const normalized = value.normalize("NFKC").replace(/\s+/g, " ").trim();
  return normalized || null;
}

export class CorrelationError extends Error {
  constructor(message, code = "correlation_error") {
    super(message);
    this.name = "CorrelationError";
    this.code = code;
  }
}
