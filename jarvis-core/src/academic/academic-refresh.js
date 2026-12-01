import {
  MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS,
  MorningBriefContextCandidatesError,
  buildMorningBriefContextCandidates,
} from "../context/morning-brief-context-candidates.js";
import { canonicalJson } from "../canonical.js";
import {
  ACADEMIC_DEADLINE_REVIEW_APPLICABILITY,
  ACADEMIC_DEADLINE_REVIEW_LIMITS,
  ACADEMIC_DEADLINE_REVIEW_POLICY_ID,
  ACADEMIC_DEADLINE_REVIEW_TIME_ZONE,
  ACADEMIC_DEADLINE_REVIEW_VERSION,
} from "./deadline-conflict-review.js";

export const ACADEMIC_REFRESH_VERSION = "academic-refresh-v1";
export const ACADEMIC_REFRESH_V2_VERSION = "academic-refresh-v2";
export const ACADEMIC_REFRESH_SOURCE_HEALTH_COMPATIBILITY_VERSION =
  "academic-refresh-source-health-compatibility-v1";

export const ACADEMIC_REFRESH_LIMITS = Object.freeze({
  maxSources: 3,
  maxLimitationsPerSource: 20,
  maxWarnings: 61,
  maxCompatibilityReasonsPerConsumer: 4,
  maxOmittedEvidenceFamilies: 4,
  maxOutputUtf8Bytes: 131_072,
  maxOutputDepth: 16,
  maxOutputArrayLength: 256,
  maxOutputObjectKeys: 32,
  maxOutputStringUtf8Bytes: MORNING_BRIEF_CONTEXT_CANDIDATE_LIMITS.maxTextUtf8Bytes,
  maxKeyUtf8Bytes: 256,
  maxVisitedNodes: 16_384,
});

const READ_MODEL_VERSION = "morning-shadow-read-model-v5";
const BRIEF_VERSION = "morning-shadow-v5";
const SOURCE_HEALTH_VERSION = "morning-source-health-v1";
const GMAIL_READ_MODEL_VERSION = "gmail-readonly-read-model-v1";

const SOURCE_ORDER = Object.freeze(["moodle", "calendar", "gmail"]);
const CANONICAL_SOURCE_KEYS = Object.freeze(["moodle", "gmail", "calendar", "manual"]);
const SOURCE_STATUSES = new Set([
  "fresh_verified",
  "stale_verified",
  "refresh_unavailable",
  "refresh_failed",
  "incomplete",
  "uninitialized",
  "not_connected",
]);
const FRESHNESS_STATES = new Set([
  "fresh",
  "expired",
  "stale",
  "incomplete",
  "unknown",
  "uninitialized",
]);
const OVERALL_HEALTH_STATES = new Set(["healthy", "degraded", "insufficient"]);
const COVERAGE_CLAIMS = Object.freeze({
  moodle: "moodle_world_state_bounded_scopes",
  calendar: "calendar_world_state_bounded_scopes",
  gmail: "gmail_query_scope_only",
});
const SOURCE_RECORD_FIELDS = new Set([
  "sourceId",
  "status",
  "refreshAttempted",
  "refreshSucceeded",
  "lastVerifiedAtUnix",
  "ageSeconds",
  "freshnessState",
  "coverageClaim",
  "absenceClaimAllowed",
  "teamsAbsenceClaimAllowed",
  "limitations",
]);
const STATUS_LIMITATIONS = Object.freeze([
  "current_refresh_unavailable",
  "current_refresh_failed",
  "verified_state_stale",
  "source_uninitialized",
  "source_not_connected",
]);
const LIMITATION_DOMAINS = Object.freeze({
  moodle: new Set([
    "capability_unavailable",
    "capability_unknown",
    "runtime_capability_denied",
    "projection_stale",
    "projection_uninitialized",
    "freshness_expired",
    "freshness_unknown",
    ...STATUS_LIMITATIONS,
  ]),
  calendar: new Set([
    "calendar_projection_uninitialized",
    "calendar_projection_stale",
    "calendar_freshness_expired",
    "calendar_freshness_unknown",
    "calendar_role_unclassified",
    "calendar_occurrence_registry_mismatch",
    ...STATUS_LIMITATIONS,
  ]),
  gmail: new Set([
    "gmail_durable_state_invalid",
    "gmail_projection_uninitialized",
    "gmail_projection_stale",
    "gmail_projection_unknown",
    "gmail_health_entity_count_invalid",
    "gmail_health_not_healthy",
    "gmail_scope_incomplete",
    "gmail_freshness_expired",
    "gmail_freshness_unknown",
    "gmail_content_limited",
    ...STATUS_LIMITATIONS,
  ]),
});
const MATERIAL_FAMILIES = Object.freeze({
  urgentItems: "morning.urgent_items",
  nextActions: "morning.next_actions",
  announcements: "morning.announcements",
  signals: "morning.signals",
  schedule: "morning.calendar_schedule",
  referenceSchedule: "morning.calendar_reference_schedule",
});
const RDS3_STATUS_DOMAINS = Object.freeze({
  moodle: new Set(["fresh_verified", "stale_verified", "incomplete", "uninitialized"]),
  gmail: new Set(["fresh_verified", "stale_verified", "incomplete", "uninitialized", "not_connected"]),
  calendar: new Set(["fresh_verified", "stale_verified", "incomplete", "uninitialized", "not_connected"]),
});
const RDS3_LIMITATION_DOMAINS = Object.freeze({
  moodle: new Set([
    "capability_unavailable",
    "capability_unknown",
    "runtime_capability_denied",
    "projection_stale",
    "projection_uninitialized",
    "freshness_expired",
    "freshness_unknown",
    "verified_state_stale",
    "source_uninitialized",
  ]),
  gmail: new Set([
    "gmail_durable_state_invalid",
    "gmail_projection_uninitialized",
    "gmail_projection_stale",
    "gmail_health_entity_count_invalid",
    "gmail_freshness_expired",
    "gmail_freshness_unknown",
    "verified_state_stale",
    "source_uninitialized",
    "source_not_connected",
  ]),
  calendar: new Set([
    "calendar_projection_uninitialized",
    "calendar_projection_stale",
    "calendar_freshness_expired",
    "calendar_freshness_unknown",
    "calendar_role_unclassified",
    "calendar_occurrence_registry_mismatch",
    "verified_state_stale",
    "source_uninitialized",
    "source_not_connected",
  ]),
});
const COMPATIBILITY_REASON_ORDER = Object.freeze([
  "refresh_unavailable_not_attempted",
  "upstream_diagnostics_incompatible",
  "source_status_not_admitted",
  "source_limitation_not_admitted",
]);
const FAILURE_CODES = new Set([
  "invalid_input",
  "unsupported_snapshot_version",
  "inconsistent_snapshot",
  "unsupported_source_health_value",
  "source_health_consumer_incompatible",
  "canonical_delta_rejected",
  "resource_limit_exceeded",
]);

export function buildAcademicRefreshV1({ morningShadowReadModel } = {}) {
  try {
    return buildSuccessEnvelope(morningShadowReadModel);
  } catch (error) {
    if (error instanceof AcademicRefreshContractError) return failureEnvelope(error.code);
    if (error instanceof MorningBriefContextCandidatesError) {
      return failureEnvelope(error.code === "morning_brief_context_resource_limit"
        ? "resource_limit_exceeded"
        : "canonical_delta_rejected");
    }
    return failureEnvelope("invalid_input");
  }
}

export function buildAcademicRefreshV2({ morningShadowReadModel } = {}) {
  try {
    return buildSuccessEnvelopeV2(morningShadowReadModel);
  } catch (error) {
    if (error instanceof AcademicRefreshContractError) return failureEnvelopeV2(error.code);
    if (error instanceof MorningBriefContextCandidatesError) {
      return failureEnvelopeV2(error.code === "morning_brief_context_resource_limit"
        ? "resource_limit_exceeded"
        : "canonical_delta_rejected");
    }
    return failureEnvelopeV2("invalid_input");
  }
}

function buildSuccessEnvelope(modelValue) {
  const model = requirePlainObject(modelValue, "morningShadowReadModel");
  if (model.version !== READ_MODEL_VERSION) fail("unsupported_snapshot_version");
  assertUnix(model.generatedAtUnix, "generatedAtUnix");

  const morning = requirePlainObject(model.morning, "morningShadowReadModel.morning");
  if (morning.version !== BRIEF_VERSION) fail("unsupported_snapshot_version");
  if (morning.generatedAtUnix !== model.generatedAtUnix) fail("inconsistent_snapshot");

  const sourceHealth = validateSourceHealthEnvelope(model.sourceHealth, model.generatedAtUnix);
  if (morning.sourceHealthVersion !== SOURCE_HEALTH_VERSION) fail("inconsistent_snapshot");
  validateSourceMirror(morning.sourceHealth, sourceHealth.sources, model.generatedAtUnix);
  validateGmailAuthorityBoundary(model.gmail);

  const adapted = buildMorningBriefContextCandidates({ morningShadowReadModel: model });
  if (adapted.generatedAtUnix !== model.generatedAtUnix
    || adapted.sourceReadModelVersion !== READ_MODEL_VERSION
    || adapted.sourceBriefVersion !== BRIEF_VERSION) {
    fail("inconsistent_snapshot");
  }

  const candidateById = new Map(adapted.candidates.map((candidate) => [candidate.id, candidate]));
  const currentAdmittedState = {
    moodle: {
      urgentItems: candidateContent(candidateById, MATERIAL_FAMILIES.urgentItems),
      nextActions: candidateContent(candidateById, MATERIAL_FAMILIES.nextActions),
      announcements: candidateContent(candidateById, MATERIAL_FAMILIES.announcements),
      signals: candidateContent(candidateById, MATERIAL_FAMILIES.signals),
    },
    calendar: {
      schedule: candidateContent(candidateById, MATERIAL_FAMILIES.schedule),
      referenceSchedule: candidateContent(candidateById, MATERIAL_FAMILIES.referenceSchedule),
    },
    gmail: {
      mode: "health_only",
      semanticContentAvailable: false,
      semanticRecognitionAuthorized: false,
      semanticItems: [],
    },
  };

  const sources = SOURCE_ORDER.map((sourceId) => publicSourceRecord(sourceHealth.sources[sourceId]));
  const envelope = {
    version: ACADEMIC_REFRESH_VERSION,
    outcome: "success",
    generatedAtUnix: model.generatedAtUnix,
    readSemantics: buildReadSemantics(),
    sourceSnapshot: {
      readModelVersion: READ_MODEL_VERSION,
      briefVersion: BRIEF_VERSION,
      sourceHealthVersion: SOURCE_HEALTH_VERSION,
    },
    coverage: buildCoverage(sources),
    sourceHealthCompatibility: buildSourceHealthCompatibility(sources),
    sources,
    currentAdmittedState,
    safetyContext: buildSafetyContext(),
    warnings: buildWarnings(sources),
  };

  assertOutputBounds(envelope);
  return deepFreeze(envelope);
}

function buildSuccessEnvelopeV2(modelValue) {
  const model = requirePlainObject(modelValue, "morningShadowReadModel");
  if (model.version !== READ_MODEL_VERSION) fail("unsupported_snapshot_version");
  assertUnix(model.generatedAtUnix, "generatedAtUnix");

  const morning = requirePlainObject(model.morning, "morningShadowReadModel.morning");
  if (morning.version !== BRIEF_VERSION) fail("unsupported_snapshot_version");
  if (morning.generatedAtUnix !== model.generatedAtUnix) fail("inconsistent_snapshot");

  const academic = requirePlainObject(model.academic, "morningShadowReadModel.academic");
  const academicBrief = requirePlainObject(academic.brief, "morningShadowReadModel.academic.brief");
  const academicSummary = requirePlainObject(academicBrief.summary, "morningShadowReadModel.academic.brief.summary");
  const academicReview = validateDeadlineReview(academicBrief.deadlineReview, model.generatedAtUnix, academicSummary);
  const morningReview = validateDeadlineReview(morning.deadlineReview, model.generatedAtUnix, academicSummary);
  if (canonicalJson(academicReview) !== canonicalJson(morningReview)) fail("inconsistent_snapshot");
  validateDeadlineReviewSummaryMirrors(academicReview, academicSummary, morning.summary);

  const sourceHealth = validateSourceHealthEnvelope(model.sourceHealth, model.generatedAtUnix);
  if (morning.sourceHealthVersion !== SOURCE_HEALTH_VERSION) fail("inconsistent_snapshot");
  validateSourceMirror(morning.sourceHealth, sourceHealth.sources, model.generatedAtUnix);
  validateGmailAuthorityBoundary(model.gmail);

  const adapted = buildMorningBriefContextCandidates({ morningShadowReadModel: model });
  if (adapted.generatedAtUnix !== model.generatedAtUnix
    || adapted.sourceReadModelVersion !== READ_MODEL_VERSION
    || adapted.sourceBriefVersion !== BRIEF_VERSION) {
    fail("inconsistent_snapshot");
  }

  const candidateById = new Map(adapted.candidates.map((candidate) => [candidate.id, candidate]));
  validateDeadlineReviewCanonicalParity(academicReview, candidateById);
  validateDeadlineReviewActionQualifiers(academicReview, candidateById);

  const currentAdmittedState = {
    moodle: {
      urgentItems: candidateContent(candidateById, MATERIAL_FAMILIES.urgentItems),
      nextActions: candidateContent(candidateById, MATERIAL_FAMILIES.nextActions),
      announcements: candidateContent(candidateById, MATERIAL_FAMILIES.announcements),
      signals: candidateContent(candidateById, MATERIAL_FAMILIES.signals),
      deadlineConflictReviews: publicDeadlineReview(academicReview),
    },
    calendar: {
      schedule: candidateContent(candidateById, MATERIAL_FAMILIES.schedule),
      referenceSchedule: candidateContent(candidateById, MATERIAL_FAMILIES.referenceSchedule),
    },
    gmail: {
      mode: "health_only",
      semanticContentAvailable: false,
      semanticRecognitionAuthorized: false,
      semanticItems: [],
    },
  };

  const sources = SOURCE_ORDER.map((sourceId) => publicSourceRecord(sourceHealth.sources[sourceId]));
  const envelope = {
    version: ACADEMIC_REFRESH_V2_VERSION,
    outcome: "success",
    generatedAtUnix: model.generatedAtUnix,
    readSemantics: buildReadSemantics(),
    sourceSnapshot: {
      readModelVersion: READ_MODEL_VERSION,
      briefVersion: BRIEF_VERSION,
      sourceHealthVersion: SOURCE_HEALTH_VERSION,
    },
    coverage: buildCoverage(sources),
    sourceHealthCompatibility: buildSourceHealthCompatibility(sources),
    sources,
    currentAdmittedState,
    safetyContext: buildSafetyContext(),
    warnings: buildWarnings(sources),
  };

  assertOutputBounds(envelope);
  return deepFreeze(envelope);
}

const DEADLINE_REVIEW_APPLICABILITY = new Set(ACADEMIC_DEADLINE_REVIEW_APPLICABILITY);
const DEADLINE_REVIEW_ACTION_STATES = new Set(["action_required", "manual_check", "unknown"]);
const DEADLINE_REVIEW_TIMINGS = new Set(["overdue_open", "due_within_24h", "upcoming", "not_open_yet", "no_due_date"]);
const DEADLINE_REVIEW_KINDS = new Set(["due", "cutoff", "extension", null]);

function validateDeadlineReview(value, generatedAtUnix, academicSummary) {
  const root = requirePlainObject(value, "deadlineReview");
  assertExactKeys(root, [
    "version", "policyId", "generatedAtUnix", "scope", "academicTimeZone", "maxRetainedItems",
    "absenceClaimAllowed", "total", "retained", "omitted", "truncated",
    "rawTemporalActionRequired", "planningApplicableReview", "remainderNotPlanningApplicable",
    "decisions", "items",
  ], "deadlineReview");
  if (root.version !== ACADEMIC_DEADLINE_REVIEW_VERSION
    || root.policyId !== ACADEMIC_DEADLINE_REVIEW_POLICY_ID
    || root.generatedAtUnix !== generatedAtUnix
    || root.scope !== "existing_detector_evidence_among_outstanding_assignments_current_local_snapshot"
    || root.academicTimeZone !== ACADEMIC_DEADLINE_REVIEW_TIME_ZONE
    || root.maxRetainedItems !== ACADEMIC_DEADLINE_REVIEW_LIMITS.maxRetainedItems
    || root.absenceClaimAllowed !== false
    || typeof root.truncated !== "boolean"
    || !Array.isArray(root.decisions)
    || !Array.isArray(root.items)
    || root.decisions.length > ACADEMIC_DEADLINE_REVIEW_LIMITS.maxDecisions
    || root.items.length > ACADEMIC_DEADLINE_REVIEW_LIMITS.maxRetainedItems) {
    fail("inconsistent_snapshot");
  }

  const total = reviewCount(root.total);
  const retained = reviewCount(root.retained);
  const omitted = reviewCount(root.omitted);
  const expectedRetained = Math.min(total, ACADEMIC_DEADLINE_REVIEW_LIMITS.maxRetainedItems);
  if (total !== root.decisions.length
    || retained !== root.items.length
    || retained !== expectedRetained
    || omitted !== total - expectedRetained
    || root.truncated !== (total > ACADEMIC_DEADLINE_REVIEW_LIMITS.maxRetainedItems)) {
    fail("inconsistent_snapshot");
  }

  const raw = validateReviewCounts(root.rawTemporalActionRequired);
  const applicable = validateReviewCounts(root.planningApplicableReview);
  const remainder = validateReviewCounts(root.remainderNotPlanningApplicable);
  if (raw.overdue !== applicable.overdue + remainder.overdue
    || raw.dueWithin24Hours !== applicable.dueWithin24Hours + remainder.dueWithin24Hours
    || raw.overdue + raw.dueWithin24Hours > ACADEMIC_DEADLINE_REVIEW_LIMITS.maxDecisions) {
    fail("inconsistent_snapshot");
  }

  const expectedRawOverdue = reviewCount(academicSummary.overdueActionRequired);
  const expectedRawDueWithin24Hours = reviewCount(academicSummary.dueWithin24HoursActionRequired);
  const actionRequired = reviewCount(academicSummary.actionRequired);
  if (raw.overdue !== expectedRawOverdue
    || raw.dueWithin24Hours !== expectedRawDueWithin24Hours
    || raw.overdue + raw.dueWithin24Hours > actionRequired
    || actionRequired > ACADEMIC_DEADLINE_REVIEW_LIMITS.maxDecisions) {
    fail("inconsistent_snapshot");
  }

  const decisions = root.decisions.map((record, index) => validateReviewRecord(record, `deadlineReview.decisions[${index}]`, true));
  assertUniqueReviewIdentities(decisions);

  const expectedApplicable = countsFromApplicableDecisions(decisions);
  if (applicable.overdue !== expectedApplicable.overdue
    || applicable.dueWithin24Hours !== expectedApplicable.dueWithin24Hours) {
    fail("inconsistent_snapshot");
  }

  const known = countsFromKnownActionRequiredDecisions(decisions);
  if (actionRequired < known.actionRequired
    || raw.overdue < known.raw.overdue
    || raw.dueWithin24Hours < known.raw.dueWithin24Hours
    || remainder.overdue < known.remainder.overdue
    || remainder.dueWithin24Hours < known.remainder.dueWithin24Hours) {
    fail("inconsistent_snapshot");
  }

  const items = root.items.map((record, index) => validateReviewRecord(record, `deadlineReview.items[${index}]`, false));
  if (canonicalJson(items) !== canonicalJson(decisions.slice(0, expectedRetained).map(publicReviewRecordFromValidated))) {
    fail("inconsistent_snapshot");
  }
  return root;
}

function validateDeadlineReviewSummaryMirrors(review, academicSummaryValue, morningSummaryValue) {
  const academicSummary = requirePlainObject(academicSummaryValue, "academicBrief.summary");
  const morningSummary = requirePlainObject(morningSummaryValue, "morning.summary");
  const actionRequired = reviewCount(academicSummary.actionRequired);
  if (reviewCount(morningSummary.actionRequired) !== actionRequired
    || reviewCount(morningSummary.overdue) !== review.rawTemporalActionRequired.overdue
    || reviewCount(morningSummary.dueWithin24Hours) !== review.rawTemporalActionRequired.dueWithin24Hours) {
    fail("inconsistent_snapshot");
  }
}

function validateReviewCounts(value) {
  const root = requirePlainObject(value, "deadlineReview.counts");
  assertExactKeys(root, ["overdue", "dueWithin24Hours"], "deadlineReview.counts");
  return { overdue: reviewCount(root.overdue), dueWithin24Hours: reviewCount(root.dueWithin24Hours) };
}

function validateReviewRecord(value, field, includeIdentity) {
  const root = requirePlainObject(value, field);
  const expected = [
    ...(includeIdentity ? ["identity"] : []),
    "assignmentId", "courseId", "courseName", "name", "actionState", "rawTiming",
    "effectiveDeadlineUnix", "deadlineKind", "sourceConflictKind", "detectionConfidence",
    "planningApplicability", "reviewRequired", "winnerSelected", "urgencyAdjustmentAuthorized",
  ];
  assertExactKeys(root, expected, field);
  if ((includeIdentity && typeof root.identity !== "string")
    || !scalarId(root.assignmentId) || !scalarId(root.courseId)
    || !(root.courseName === null || typeof root.courseName === "string")
    || !(root.name === null || typeof root.name === "string")
    || !DEADLINE_REVIEW_ACTION_STATES.has(root.actionState)
    || !DEADLINE_REVIEW_TIMINGS.has(root.rawTiming)
    || !(root.effectiveDeadlineUnix === null || Number.isSafeInteger(root.effectiveDeadlineUnix))
    || !DEADLINE_REVIEW_KINDS.has(root.deadlineKind)
    || root.sourceConflictKind !== "title_structured_deadline_conflict"
    || typeof root.detectionConfidence !== "string"
    || !DEADLINE_REVIEW_APPLICABILITY.has(root.planningApplicability)
    || root.reviewRequired !== true
    || root.winnerSelected !== false
    || root.urgencyAdjustmentAuthorized !== false) {
    fail("inconsistent_snapshot");
  }
  if (includeIdentity && root.identity !== reviewIdentity(root.courseId, root.assignmentId)) fail("inconsistent_snapshot");
  return root;
}

function countsFromApplicableDecisions(records) {
  let overdue = 0;
  let dueWithin24Hours = 0;
  for (const record of records) {
    if (record.actionState !== "action_required"
      || record.planningApplicability !== "applicable_current_effective_deadline") continue;
    if (record.rawTiming === "overdue_open") overdue += 1;
    if (record.rawTiming === "due_within_24h") dueWithin24Hours += 1;
  }
  return { overdue, dueWithin24Hours };
}

function countsFromKnownActionRequiredDecisions(records) {
  const counts = {
    actionRequired: 0,
    raw: { overdue: 0, dueWithin24Hours: 0 },
    remainder: { overdue: 0, dueWithin24Hours: 0 },
  };
  for (const record of records) {
    if (record.actionState !== "action_required") continue;
    counts.actionRequired += 1;
    const key = record.rawTiming === "overdue_open"
      ? "overdue"
      : record.rawTiming === "due_within_24h"
        ? "dueWithin24Hours"
        : null;
    if (key !== null) {
      counts.raw[key] += 1;
      if (record.planningApplicability !== "applicable_current_effective_deadline") {
        counts.remainder[key] += 1;
      }
    }
  }
  return counts;
}

function validReviewUnix(value) {
  if (!Number.isSafeInteger(value) || value <= 0) return false;
  const milliseconds = value * 1000;
  return Number.isSafeInteger(milliseconds) && Number.isFinite(new Date(milliseconds).getTime());
}

function assertUniqueReviewIdentities(records) {
  const seen = new Set();
  for (const record of records) {
    const identity = reviewIdentity(record.courseId, record.assignmentId);
    if (seen.has(identity)) fail("inconsistent_snapshot");
    seen.add(identity);
  }
}

function validateDeadlineReviewCanonicalParity(review, candidateById) {
  const candidate = candidateById.get("morning.conflicts");
  if (!candidate || candidate.id !== "morning.conflicts" || !Array.isArray(candidate.conflicts)) {
    fail("canonical_delta_rejected");
  }
  const canonicalByIdentity = new Map();
  for (const conflict of candidate.conflicts) {
    const identity = reviewIdentity(conflict.courseId, conflict.assignmentId);
    const entries = canonicalByIdentity.get(identity) || [];
    entries.push(conflict);
    canonicalByIdentity.set(identity, entries);
  }

  for (const record of review.decisions) {
    const matches = canonicalByIdentity.get(reviewIdentity(record.courseId, record.assignmentId)) || [];
    const exact = matches.filter((conflict) => conflict.kind === record.sourceConflictKind);
    if (exact.length !== 1) fail("inconsistent_snapshot");
    const conflict = exact[0];
    if (conflict.confidence !== record.detectionConfidence) fail("inconsistent_snapshot");
    if (record.planningApplicability === "applicable_current_effective_deadline") {
      if (conflict.providerFactPreserved !== true
        || conflict.confidence !== "high"
        || !conflict.structured
        || !validReviewUnix(conflict.structured.unix)
        || !validReviewUnix(record.effectiveDeadlineUnix)
        || conflict.structured.field !== record.deadlineKind
        || conflict.structured.unix !== record.effectiveDeadlineUnix) {
        fail("inconsistent_snapshot");
      }
    }
    if (record.planningApplicability === "base_conflict_under_extension") {
      if (conflict.providerFactPreserved !== true
        || conflict.confidence !== "high"
        || !conflict.structured
        || !["due", "cutoff"].includes(conflict.structured.field)
        || !validReviewUnix(conflict.structured.unix)
        || record.deadlineKind !== "extension"
        || !validReviewUnix(record.effectiveDeadlineUnix)) {
        fail("inconsistent_snapshot");
      }
    }
  }
}

function validateDeadlineReviewActionQualifiers(review, candidateById) {
  const applicable = new Set(
    review.decisions
      .filter((record) => record.planningApplicability === "applicable_current_effective_deadline")
      .map((record) => reviewIdentity(record.courseId, record.assignmentId)),
  );
  const decisionByIdentity = new Map(review.decisions.map((record) => [
    reviewIdentity(record.courseId, record.assignmentId),
    record,
  ]));

  const canonicalCandidate = candidateById.get("morning.conflicts");
  if (!canonicalCandidate || !Array.isArray(canonicalCandidate.conflicts)) fail("canonical_delta_rejected");
  const canonicalTitleConflictsByIdentity = new Map();
  for (const conflict of canonicalCandidate.conflicts) {
    if (conflict.kind !== "title_structured_deadline_conflict") continue;
    const identity = reviewIdentity(conflict.courseId, conflict.assignmentId);
    canonicalTitleConflictsByIdentity.set(
      identity,
      (canonicalTitleConflictsByIdentity.get(identity) || 0) + 1,
    );
  }

  for (const family of [MATERIAL_FAMILIES.urgentItems, MATERIAL_FAMILIES.nextActions]) {
    const content = candidateContent(candidateById, family);
    if (!Array.isArray(content.items)) fail("canonical_delta_rejected");
    for (const item of content.items) {
      if (item.kind !== "assignment") {
        if (item.sourceQueue === "conflict_review") fail("inconsistent_snapshot");
        continue;
      }

      const identity = reviewIdentity(item.courseId, item.id);
      const canonicalCount = canonicalTitleConflictsByIdentity.get(identity) || 0;
      if (canonicalCount > 1) fail("inconsistent_snapshot");

      const decision = decisionByIdentity.get(identity);
      if (canonicalCount === 1 && !decision) fail("inconsistent_snapshot");

      const expectedConflictQueue = applicable.has(identity);
      if (expectedConflictQueue !== (item.sourceQueue === "conflict_review")) fail("inconsistent_snapshot");
      if (!decision) continue;

      if (item.actionState !== decision.actionState
        || item.timing !== decision.rawTiming
        || item.timestampUnix !== decision.effectiveDeadlineUnix
        || item.effectiveDeadlineUnix !== decision.effectiveDeadlineUnix
        || item.deadlineKind !== decision.deadlineKind
        || item.sourceConflictPresent !== true) {
        fail("inconsistent_snapshot");
      }
    }
  }
}

function publicDeadlineReview(review) {
  return {
    available: true,
    version: review.version,
    policyId: review.policyId,
    generatedAtUnix: review.generatedAtUnix,
    scope: review.scope,
    academicTimeZone: review.academicTimeZone,
    total: review.total,
    retained: review.retained,
    omitted: review.omitted,
    truncated: review.truncated,
    absenceClaimAllowed: false,
    rawTemporalActionRequired: { ...review.rawTemporalActionRequired },
    planningApplicableReview: { ...review.planningApplicableReview },
    remainderNotPlanningApplicable: { ...review.remainderNotPlanningApplicable },
    items: review.items.map((record) => ({ ...record })),
  };
}

function publicReviewRecordFromValidated(record) {
  return {
    assignmentId: record.assignmentId,
    courseId: record.courseId,
    courseName: record.courseName,
    name: record.name,
    actionState: record.actionState,
    rawTiming: record.rawTiming,
    effectiveDeadlineUnix: record.effectiveDeadlineUnix,
    deadlineKind: record.deadlineKind,
    sourceConflictKind: record.sourceConflictKind,
    detectionConfidence: record.detectionConfidence,
    planningApplicability: record.planningApplicability,
    reviewRequired: true,
    winnerSelected: false,
    urgencyAdjustmentAuthorized: false,
  };
}

function reviewIdentity(courseId, assignmentId) {
  return `${String(courseId)}::${String(assignmentId)}`;
}

function reviewCount(value) {
  if (!Number.isSafeInteger(value) || value < 0) fail("inconsistent_snapshot");
  return value;
}

function scalarId(value) {
  return (typeof value === "string" && value.length > 0)
    || (Number.isSafeInteger(value) && value >= 0);
}

function buildReadSemantics() {
  return {
    mode: "read_current_admitted_state",
    providerAcquisitionPerformed: false,
    checkpointComparisonPerformed: false,
    temporalDeltaComputed: false,
    noChangesClaimAllowed: false,
    generatedAtUnixMeaning: "evaluation_materialization_time",
    sourceLastVerifiedAtUnixMeaning: "provider_verification_time_when_available",
  };
}

function buildSafetyContext() {
  return {
    viewClass: "scoped_read_current_admitted_state",
    rds3ReasoningProjectionEquivalent: false,
    selectedCandidateEnvelope: "content_only",
    contextPackSelectionPerformed: false,
    contextPackAuthorityWidened: false,
    contextPackWithheldPayloadReintroduced: false,
    omittedEvidence: [
      { family: "morning.conflicts", state: "not_included_not_absent" },
      { family: "morning.limitations", state: "not_included_not_absent" },
      { family: "morning.cross_source_academic", state: "not_included_not_absent" },
      { family: "morning.manual_commitments", state: "not_included_not_absent" },
    ],
  };
}

function buildSourceHealthCompatibility(sources) {
  const records = sources.map((record) => ({
    sourceId: record.sourceId,
    academicRefreshV1: compatibilityResult([]),
    morningBriefSourceHealthAdapterV1: diagnosticsCompatibility(record),
    morningBriefReasoningProjectionV1: rds3Compatibility(record),
  }));
  return {
    version: ACADEMIC_REFRESH_SOURCE_HEALTH_COMPATIBILITY_VERSION,
    producerVersion: SOURCE_HEALTH_VERSION,
    olderConsumerDomainsWidened: false,
    sources: records,
  };
}

function diagnosticsCompatibility(record) {
  const reasons = [];
  if (record.status === "refresh_unavailable" && !record.refreshAttempted) {
    reasons.push("refresh_unavailable_not_attempted");
  }
  return compatibilityResult(reasons);
}

function rds3Compatibility(record) {
  const reasons = [];
  if (diagnosticsCompatibility(record).state === "incompatible") {
    reasons.push("upstream_diagnostics_incompatible");
  }
  if (!RDS3_STATUS_DOMAINS[record.sourceId].has(record.status)) {
    reasons.push("source_status_not_admitted");
  }
  if (record.limitations.some((code) => !RDS3_LIMITATION_DOMAINS[record.sourceId].has(code))) {
    reasons.push("source_limitation_not_admitted");
  }
  return compatibilityResult(reasons);
}

function compatibilityResult(reasons) {
  const unique = COMPATIBILITY_REASON_ORDER.filter((code) => reasons.includes(code));
  if (unique.length > ACADEMIC_REFRESH_LIMITS.maxCompatibilityReasonsPerConsumer) {
    fail("resource_limit_exceeded");
  }
  return {
    state: unique.length === 0 ? "compatible" : "incompatible",
    reasonCodes: unique,
  };
}

function validateSourceHealthEnvelope(value, generatedAtUnix) {
  const sourceHealth = requirePlainObject(value, "morningShadowReadModel.sourceHealth");
  if (sourceHealth.version !== SOURCE_HEALTH_VERSION) fail("unsupported_snapshot_version");
  if (sourceHealth.generatedAtUnix !== generatedAtUnix) fail("inconsistent_snapshot");
  if (!OVERALL_HEALTH_STATES.has(sourceHealth.overallHealth)) fail("unsupported_source_health_value");

  const sources = requirePlainObject(sourceHealth.sources, "morningShadowReadModel.sourceHealth.sources");
  assertExactKeys(sources, CANONICAL_SOURCE_KEYS, "sourceHealth.sources");
  for (const sourceId of CANONICAL_SOURCE_KEYS) {
    validateSourceRecord(sources[sourceId], sourceId, generatedAtUnix, sourceId !== "manual");
  }
  return sourceHealth;
}

function validateSourceMirror(value, canonicalSources, generatedAtUnix) {
  const mirror = requirePlainObject(value, "morningShadowReadModel.morning.sourceHealth");
  assertExactKeys(mirror, CANONICAL_SOURCE_KEYS, "morning.sourceHealth");
  for (const sourceId of CANONICAL_SOURCE_KEYS) {
    validateSourceRecord(mirror[sourceId], sourceId, generatedAtUnix, sourceId !== "manual");
    if (!sameSourceRecord(mirror[sourceId], canonicalSources[sourceId])) fail("inconsistent_snapshot");
  }
}

function validateSourceRecord(value, sourceId, generatedAtUnix, enforceClosedLimitations) {
  const record = requirePlainObject(value, `sourceHealth.sources.${sourceId}`);
  assertExactFieldSet(record, SOURCE_RECORD_FIELDS, `sourceHealth.sources.${sourceId}`);
  if (record.sourceId !== sourceId) fail("unsupported_source_health_value");
  if (!SOURCE_STATUSES.has(record.status) || !FRESHNESS_STATES.has(record.freshnessState)) {
    fail("unsupported_source_health_value");
  }
  if (typeof record.refreshAttempted !== "boolean" || typeof record.refreshSucceeded !== "boolean") {
    fail("unsupported_source_health_value");
  }
  if (record.refreshSucceeded && !record.refreshAttempted) fail("unsupported_source_health_value");
  if (record.status === "refresh_failed" && (!record.refreshAttempted || record.refreshSucceeded)) {
    fail(record.refreshSucceeded ? "unsupported_source_health_value" : "source_health_consumer_incompatible");
  }
  if (record.status === "refresh_unavailable" && record.refreshSucceeded) fail("unsupported_source_health_value");
  if (["not_connected", "uninitialized"].includes(record.status)
    && (record.refreshAttempted || record.refreshSucceeded)) {
    fail("source_health_consumer_incompatible");
  }
  if (!["refresh_failed", "refresh_unavailable"].includes(record.status)
    && record.refreshAttempted && !record.refreshSucceeded) {
    fail("unsupported_source_health_value");
  }

  const lastVerifiedAtUnix = optionalUnix(record.lastVerifiedAtUnix);
  if (lastVerifiedAtUnix !== null && lastVerifiedAtUnix > generatedAtUnix) fail("inconsistent_snapshot");
  if (lastVerifiedAtUnix === null) {
    if (record.ageSeconds !== null) fail("inconsistent_snapshot");
  } else if (!Number.isSafeInteger(record.ageSeconds)
    || record.ageSeconds < 0
    || record.ageSeconds !== generatedAtUnix - lastVerifiedAtUnix) {
    fail("inconsistent_snapshot");
  }
  if (record.status === "fresh_verified"
    && (record.freshnessState !== "fresh" || lastVerifiedAtUnix === null)) {
    fail("unsupported_source_health_value");
  }
  if (record.status === "stale_verified"
    && (!["stale", "expired"].includes(record.freshnessState) || lastVerifiedAtUnix === null)) {
    fail("unsupported_source_health_value");
  }

  if (typeof record.absenceClaimAllowed !== "boolean"
    || typeof record.teamsAbsenceClaimAllowed !== "boolean"
    || record.absenceClaimAllowed !== false
    || record.teamsAbsenceClaimAllowed !== false) {
    fail("unsupported_source_health_value");
  }

  if (sourceId !== "manual") {
    const expectedCoverage = COVERAGE_CLAIMS[sourceId];
    if (!(record.coverageClaim === null || record.coverageClaim === expectedCoverage)) {
      fail(isSafeScope(record.coverageClaim)
        ? "source_health_consumer_incompatible"
        : "unsupported_source_health_value");
    }
  } else if (!(record.coverageClaim === null || isSafeScope(record.coverageClaim))) {
    fail("unsupported_source_health_value");
  }

  if (!Array.isArray(record.limitations)
    || record.limitations.length > ACADEMIC_REFRESH_LIMITS.maxLimitationsPerSource) {
    fail("unsupported_source_health_value");
  }
  const seen = new Set();
  for (const code of record.limitations) {
    if (typeof code !== "string" || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(code) || seen.has(code)) {
      fail("unsupported_source_health_value");
    }
    if (enforceClosedLimitations && !LIMITATION_DOMAINS[sourceId].has(code)) {
      fail("source_health_consumer_incompatible");
    }
    seen.add(code);
  }
  requireStatusLimitation(record);
}

function requireStatusLimitation(record) {
  const required = {
    refresh_unavailable: "current_refresh_unavailable",
    refresh_failed: "current_refresh_failed",
    stale_verified: "verified_state_stale",
    uninitialized: "source_uninitialized",
    not_connected: "source_not_connected",
  }[record.status];
  if (required && !record.limitations.includes(required)) fail("unsupported_source_health_value");
}

function validateGmailAuthorityBoundary(gmail) {
  if (gmail === null || gmail === undefined) return;
  const view = requirePlainObject(gmail, "morningShadowReadModel.gmail");
  if (view.version !== GMAIL_READ_MODEL_VERSION
    || view.semanticContentAvailable !== false
    || view.semanticRecognitionAuthorized !== false
    || view.instructionAuthority !== "none"
    || view.externalWriteAuthorized !== false) {
    fail("inconsistent_snapshot");
  }
}

function candidateContent(candidateById, id) {
  const candidate = candidateById.get(id);
  if (!candidate || candidate.id !== id || candidate.kind !== id || !isPlainObject(candidate.content)) {
    fail("canonical_delta_rejected");
  }
  return candidate.content;
}

function publicSourceRecord(record) {
  return {
    sourceId: record.sourceId,
    status: record.status,
    refreshAttempted: record.refreshAttempted,
    refreshSucceeded: record.refreshSucceeded,
    lastVerifiedAtUnix: record.lastVerifiedAtUnix,
    ageSeconds: record.ageSeconds,
    freshnessState: record.freshnessState,
    coverageClaim: record.coverageClaim,
    absenceClaimAllowed: record.absenceClaimAllowed,
    limitations: [...record.limitations],
  };
}

function buildCoverage(sources) {
  const complete = sources.every((record) => record.status === "fresh_verified"
    && record.coverageClaim !== null
    && record.limitations.length === 0);
  const represented = sources.some((record) => !["not_connected", "uninitialized"].includes(record.status));
  return {
    dimension: "admitted_read_health_view",
    state: complete ? "complete" : represented ? "partial" : "insufficient",
    semanticAcademicCoverage: "not_proven",
    gmailSemanticCoverage: "not_proven",
    gmailForwardingTeamsCoverage: "not_proven",
    globalAbsenceClaimAllowed: false,
    sourceOrder: [...SOURCE_ORDER],
    freshVerifiedSources: sources
      .filter((record) => record.status === "fresh_verified")
      .map((record) => record.sourceId),
    limitedSources: sources
      .filter((record) => record.status !== "fresh_verified" || record.limitations.length > 0)
      .map((record) => record.sourceId),
  };
}

function buildWarnings(sources) {
  const warnings = [];
  for (const sourceId of SOURCE_ORDER) {
    const source = sources.find((item) => item.sourceId === sourceId);
    const codes = [...source.limitations];
    if (sourceId === "gmail") codes.push("gmail_semantic_content_not_authorized");
    codes.sort(compareText);
    for (const code of codes) warnings.push({ sourceId, code });
  }
  if (warnings.length > ACADEMIC_REFRESH_LIMITS.maxWarnings) fail("resource_limit_exceeded");
  return warnings;
}

function sameSourceRecord(left, right) {
  for (const field of SOURCE_RECORD_FIELDS) {
    if (field === "limitations") {
      if (left.limitations.length !== right.limitations.length) return false;
      for (let index = 0; index < left.limitations.length; index += 1) {
        if (left.limitations[index] !== right.limitations[index]) return false;
      }
    } else if (left[field] !== right[field]) return false;
  }
  return true;
}

function assertOutputBounds(root) {
  const bytes = Buffer.byteLength(JSON.stringify(root), "utf8");
  if (bytes > ACADEMIC_REFRESH_LIMITS.maxOutputUtf8Bytes) fail("resource_limit_exceeded");

  const stack = [{ value: root, depth: 0 }];
  const seen = new Set();
  let visitedNodes = 0;
  while (stack.length > 0) {
    const { value, depth } = stack.pop();
    visitedNodes += 1;
    if (visitedNodes > ACADEMIC_REFRESH_LIMITS.maxVisitedNodes
      || depth > ACADEMIC_REFRESH_LIMITS.maxOutputDepth) {
      fail("resource_limit_exceeded");
    }
    if (typeof value === "string") {
      if (Buffer.byteLength(value, "utf8") > ACADEMIC_REFRESH_LIMITS.maxOutputStringUtf8Bytes) {
        fail("resource_limit_exceeded");
      }
      continue;
    }
    if (value === null || typeof value !== "object") continue;
    if (seen.has(value)) fail("resource_limit_exceeded");
    seen.add(value);

    if (Array.isArray(value)) {
      if (value.length > ACADEMIC_REFRESH_LIMITS.maxOutputArrayLength) fail("resource_limit_exceeded");
      for (let index = value.length - 1; index >= 0; index -= 1) {
        stack.push({ value: value[index], depth: depth + 1 });
      }
      continue;
    }

    const keys = Object.keys(value);
    if (keys.length > ACADEMIC_REFRESH_LIMITS.maxOutputObjectKeys) fail("resource_limit_exceeded");
    for (const key of keys) {
      if (Buffer.byteLength(key, "utf8") > ACADEMIC_REFRESH_LIMITS.maxKeyUtf8Bytes) {
        fail("resource_limit_exceeded");
      }
      stack.push({ value: value[key], depth: depth + 1 });
    }
  }

  const compatibility = root.sourceHealthCompatibility;
  if (compatibility) {
    if (!Array.isArray(compatibility.sources) || compatibility.sources.length !== ACADEMIC_REFRESH_LIMITS.maxSources) {
      fail("resource_limit_exceeded");
    }
    for (const record of compatibility.sources) {
      for (const key of [
        "academicRefreshV1",
        "morningBriefSourceHealthAdapterV1",
        "morningBriefReasoningProjectionV1",
      ]) {
        if (!Array.isArray(record[key]?.reasonCodes)
          || record[key].reasonCodes.length > ACADEMIC_REFRESH_LIMITS.maxCompatibilityReasonsPerConsumer) {
          fail("resource_limit_exceeded");
        }
      }
    }
  }
  if (!Array.isArray(root.safetyContext?.omittedEvidence)
    || root.safetyContext.omittedEvidence.length !== ACADEMIC_REFRESH_LIMITS.maxOmittedEvidenceFamilies) {
    fail("resource_limit_exceeded");
  }
}

function failureEnvelopeV2(code) {
  const safeCode = FAILURE_CODES.has(code) ? code : "invalid_input";
  return Object.freeze({
    version: ACADEMIC_REFRESH_V2_VERSION,
    outcome: "failed",
    failure: Object.freeze({ code: safeCode }),
  });
}

function failureEnvelope(code) {
  const safeCode = FAILURE_CODES.has(code) ? code : "invalid_input";
  return Object.freeze({
    version: ACADEMIC_REFRESH_VERSION,
    outcome: "failed",
    failure: Object.freeze({ code: safeCode }),
  });
}

class AcademicRefreshContractError extends Error {
  constructor(code) {
    super(code);
    this.name = "AcademicRefreshContractError";
    this.code = code;
  }
}

function fail(code) {
  throw new AcademicRefreshContractError(code);
}

function assertExactKeys(value, expected, field) {
  const keys = Object.keys(value);
  if (keys.length !== expected.length || expected.some((key) => !Object.hasOwn(value, key))) {
    throw new TypeError(`${field} does not match the canonical source set`);
  }
}

function assertExactFieldSet(value, expected, field) {
  const keys = Object.keys(value);
  if (keys.length !== expected.size || keys.some((key) => !expected.has(key))) {
    throw new TypeError(`${field} does not match the canonical field set`);
  }
}

function assertUnix(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${field} must be a non-negative safe integer`);
}

function optionalUnix(value) {
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) fail("unsupported_source_health_value");
  return value;
}

function isSafeScope(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_.-]{0,79}$/.test(value);
}

function requirePlainObject(value, field) {
  if (!isPlainObject(value)) throw new TypeError(`${field} must be a plain object`);
  return value;
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function compareText(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function deepFreeze(root) {
  const stack = [root];
  const seen = new Set();
  while (stack.length > 0) {
    const value = stack.pop();
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    for (const child of Object.values(value)) stack.push(child);
    Object.freeze(value);
  }
  return root;
}
