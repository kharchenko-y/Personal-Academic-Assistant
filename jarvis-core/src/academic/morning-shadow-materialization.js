import { canonicalJson } from "../canonical.js";
import { ACADEMIC_FRESHNESS_POLICY } from "../freshness.js";
import { CAPABILITY_RUNTIME_SCOPES } from "../runtime-capabilities.js";
import { calendarOccurrenceTiming, isBlockingCalendarOccurrence } from "./calendar-occurrences.js";
import { buildCalendarRoleView } from "./calendar-roles.js";
import { normalizeCourseName } from "./context-correlation.js";
import { buildLocalAcademicReadModel } from "./local-read-model.js";
import { buildLocalManualCommitmentsReadModel } from "./manual-commitments-read-model.js";
import { BoundedReadSessionError } from "./morning-shadow-materialization-read-session.js";
import { buildLocalMorningShadowReadModel } from "./morning-shadow-read-model.js";

export const MORNING_SHADOW_MATERIALIZATION_FAILURE_VERSION = "morning-shadow-materialization-failure-v1";

export const MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN = Object.freeze({
  version: "morning-shadow-materialization-resource-domain-v1",
  maxAccountIdUtf8Bytes: 256,
  maxStoreScalarUtf8Bytes: 1_024,
  maxPayloadJsonUtf8BytesPerEntity: 16_384,
  maxSourceCapabilitySnapshotPayloadJsonUtf8Bytes: 32_768,
  maxEvidenceJsonUtf8BytesPerEntity: 8_192,
  maxCheckpointCursorJsonUtf8Bytes: 16_384,
  maxLatestRunStatsJsonUtf8Bytes: 16_384,
  maxCurrentEntityReadUtf8Bytes: 16_777_216,
  maxNonEntityWorldStateReadUtf8Bytes: 1_048_576,
  decodedJson: Object.freeze({
    maxDepth: 64,
    maxVisitedNodes: 4_096,
    maxObjectKeys: 256,
    maxArrayLength: 2_048,
    maxKeyUtf8Bytes: 1_024,
    maxStringUtf8Bytes: 16_384,
  }),
  maxNonStoreConfigCanonicalUtf8Bytes: 4_194_304,
  maxCalendarRoleOverrideEntries: 50,
  maxCalendarRoleOverrideKeyUtf8Bytes: 1_024,
  maxCalendarAcademicExplicitLinks: 100,
  maxCalendarExplicitLinkKeyUtf8Bytes: 1_500,
  maxCalendarExplicitLinkTargetUtf8Bytes: 1_500,
  maxTimedCalendarConflictsPerRolePartition: 256,
  maxCalendarUnresolvedCandidateFactKeys: 2_048,
  maxDerivedChangeCandidateFactKeys: 2_048,
  maxFailureCanonicalUtf8Bytes: 1_024,
  maxFailureStringUtf8Bytes: 96,
});

const FAILURE_CODES = new Set([
  "world_state_encoding_invalid", "morning_input_out_of_bounds", "morning_scope_contract_violation",
  "morning_scope_row_limit_exceeded", "morning_store_scalar_limit_exceeded", "morning_payload_json_limit_exceeded",
  "morning_evidence_json_limit_exceeded", "morning_checkpoint_json_limit_exceeded", "morning_run_stats_json_limit_exceeded",
  "morning_read_bytes_limit_exceeded", "morning_json_invalid", "morning_json_structure_limit_exceeded",
  "morning_calendar_conflict_limit_exceeded", "morning_cross_source_ref_limit_exceeded", "morning_read_snapshot_mismatch",
  "morning_read_failed",
]);
const STAGES = new Set(["input", "preflight", "read", "parse", "json_structure", "derived", "build"]);
const SOURCES = new Set(["world_state", "moodle", "gmail", "calendar", "manual", "cross_source", "morning"]);
const SCOPES = new Set([
  "configuration", "all_sources", "active_courses", "active_assignments", "assignment_submission_states", "active_quizzes",
  "active_grade_items", "activity_completion_states", "recent_announcements", "recent_course_updates", "source_capabilities",
  "course_resources", "course_pages", "course_urls", "course_labels", "course_books", "course_h5p_activities", "course_scorm_packages",
  "course_feedback_forms", "course_databases", "course_choices", "academic_mail_receipts", "calendar_registry", "calendar_occurrences",
  "manual_commitments", "calendar_schedule", "calendar_reference_schedule", "calendar_academic_correlation", "morning_shadow",
]);
const ENTITY_TYPES = new Set([
  "academic_course", "academic_assignment", "academic_submission_state", "academic_quiz", "academic_activity_completion",
  "academic_announcement", "academic_course_update", "academic_course_update_gap", "source_capability_snapshot",
  "gmail_delivery_receipt", "gmail_acquisition_health", "calendar_source", "calendar_occurrence", "manual_commitment",
]);
const RESOURCES = new Set([
  "encoding", "account_id_utf8_bytes", "non_store_config_utf8_bytes", "role_override_entries", "role_override_key_utf8_bytes",
  "explicit_link_entries", "explicit_link_key_utf8_bytes", "explicit_link_target_utf8_bytes", "row_count", "scope_types",
  "store_scalar_utf8_bytes", "payload_json_utf8_bytes", "evidence_json_utf8_bytes", "checkpoint_json_utf8_bytes",
  "run_stats_json_utf8_bytes", "current_entity_utf8_bytes", "non_entity_utf8_bytes", "json", "json_structure", "json_depth",
  "json_nodes", "json_object_keys", "json_array_length", "json_key_utf8_bytes", "json_string_utf8_bytes", "calendar_conflicts",
  "cross_source_candidate_fact_keys", "read", "snapshot", "version",
]);

const READ_LIMITS = Object.freeze({
  maxStoreScalarUtf8Bytes: MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxStoreScalarUtf8Bytes,
  maxPayloadJsonUtf8BytesPerEntity: MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxPayloadJsonUtf8BytesPerEntity,
  maxSourceCapabilitySnapshotPayloadJsonUtf8Bytes: MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxSourceCapabilitySnapshotPayloadJsonUtf8Bytes,
  maxEvidenceJsonUtf8BytesPerEntity: MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxEvidenceJsonUtf8BytesPerEntity,
  maxCheckpointCursorJsonUtf8Bytes: MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxCheckpointCursorJsonUtf8Bytes,
  maxLatestRunStatsJsonUtf8Bytes: MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxLatestRunStatsJsonUtf8Bytes,
  maxCurrentEntityReadUtf8Bytes: MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxCurrentEntityReadUtf8Bytes,
  maxNonEntityWorldStateReadUtf8Bytes: MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxNonEntityWorldStateReadUtf8Bytes,
  json: MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.decodedJson,
});

export class MorningShadowMaterializationError extends Error {
  constructor(failure, cause = undefined) {
    super("Bounded Morning Shadow materialization failed", cause === undefined ? undefined : { cause });
    this.name = "MorningShadowMaterializationError";
    this.code = failure.code;
    this.failure = Object.freeze({ ...failure });
  }
}

export function buildBoundedLocalMorningShadowReadModel({
  store, moodleAccount, gmailAccount = null, calendarAccount = null, manualAccount = null,
  nowUnix, horizonDays = 14, calendarRoleOverrides = {}, calendarAcademicExplicitLinks = {},
} = {}) {
  try {
    if (!store || typeof store.createBoundedMorningReadSession !== "function") {
      throw failureError("morning_input_out_of_bounds", "input", "morning", "configuration", null, "read");
    }
    const config = admitConfiguration({
      moodleAccount, gmailAccount, calendarAccount, manualAccount, nowUnix, horizonDays,
      calendarRoleOverrides, calendarAcademicExplicitLinks,
    });
    const boundedStore = store.createBoundedMorningReadSession({ plan: buildMorningReadPlan(config), limits: READ_LIMITS });

    if (config.calendarAccount !== null) {
      const calendars = boundedStore.getCurrentEntities({
        sourceType: "google_calendar", sourceAccount: config.calendarAccount, scope: "calendar_registry", entityType: "calendar_source",
      }).map((row) => row.payload);
      const occurrences = boundedStore.getCurrentEntities({
        sourceType: "google_calendar", sourceAccount: config.calendarAccount, scope: "calendar_occurrences", entityType: "calendar_occurrence",
      }).map((row) => row.payload);
      const roleView = buildCalendarRoleView({ calendars, occurrences, overrides: config.calendarRoleOverrides });
      assertTimedCalendarConflictBounds({ occurrences: roleView.occurrences, nowUnix, horizonDays });

      const academic = buildLocalAcademicReadModel({ store: boundedStore, account: config.moodleAccount, nowUnix, horizonDays });
      const manual = config.manualAccount === null ? null : buildLocalManualCommitmentsReadModel({
        store: boundedStore, account: config.manualAccount, nowUnix,
      });
      assertCrossSourceCandidateFactKeyBounds({
        academicBrief: academic.brief, calendarOccurrences: roleView.occurrences, manual,
        explicitLinks: config.calendarAcademicExplicitLinks,
      });
    }

    const result = buildLocalMorningShadowReadModel({ store: boundedStore, ...config });
    if (!result || result.version !== "morning-shadow-read-model-v5") {
      throw failureError("morning_read_snapshot_mismatch", "build", "morning", "morning_shadow", null, "version");
    }
    return result;
  } catch (cause) {
    if (cause instanceof MorningShadowMaterializationError) throw cause;
    if (cause instanceof BoundedReadSessionError) throw mapBoundedReadFailure(cause);
    throw failureError("morning_read_failed", "build", "morning", "morning_shadow", null, "read", null, null, cause);
  }
}

export function assertTimedCalendarConflictBounds({ occurrences, nowUnix, horizonDays = 14 } = {}) {
  if (!Array.isArray(occurrences) || !Number.isSafeInteger(nowUnix) || nowUnix < 0
    || !Number.isSafeInteger(horizonDays) || horizonDays < 1 || horizonDays > 90) {
    throw failureError("morning_input_out_of_bounds", "input", "calendar", "calendar_occurrences", "calendar_occurrence", "calendar_conflicts");
  }
  const horizonEndUnix = nowUnix + horizonDays * 86_400;
  for (const role of ["schedule", "reference"]) {
    const blocking = [];
    for (const occurrence of occurrences) {
      const normalizedRole = occurrence?.calendarRole === "schedule" ? "schedule" : "reference";
      if (normalizedRole !== role) continue;
      const timing = calendarOccurrenceTiming(occurrence, nowUnix);
      if (["cancelled", "all_day_ended", "all_day_current", "all_day_upcoming", "ended", "unknown"].includes(timing)) continue;
      if (occurrence?.allDay === true || !Number.isInteger(occurrence?.startsUnix) || occurrence.startsUnix > horizonEndUnix) continue;
      if (!isBlockingCalendarOccurrence(occurrence) || !Number.isInteger(occurrence.endsUnix)) continue;
      blocking.push(occurrence);
    }
    blocking.sort(compareTimedForCount);
    let count = 0;
    for (let leftIndex = 0; leftIndex < blocking.length; leftIndex += 1) {
      const left = blocking[leftIndex];
      for (let rightIndex = leftIndex + 1; rightIndex < blocking.length; rightIndex += 1) {
        const right = blocking[rightIndex];
        if (right.startsUnix >= left.endsUnix) break;
        if (Math.min(left.endsUnix, right.endsUnix) > Math.max(left.startsUnix, right.startsUnix)) {
          count += 1;
          if (count > MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxTimedCalendarConflictsPerRolePartition) {
            throw failureError(
              "morning_calendar_conflict_limit_exceeded", "derived", "calendar",
              role === "schedule" ? "calendar_schedule" : "calendar_reference_schedule", "calendar_occurrence", "calendar_conflicts",
              MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxTimedCalendarConflictsPerRolePartition,
              MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxTimedCalendarConflictsPerRolePartition + 1,
            );
          }
        }
      }
    }
  }
  return true;
}

export function assertCrossSourceCandidateFactKeyTotals({ calendarUnresolved = 0, derivedChange = 0 } = {}) {
  if (!Number.isSafeInteger(calendarUnresolved) || calendarUnresolved < 0 || !Number.isSafeInteger(derivedChange) || derivedChange < 0) {
    throw failureError("morning_input_out_of_bounds", "input", "cross_source", "calendar_academic_correlation", null, "cross_source_candidate_fact_keys");
  }
  if (calendarUnresolved > MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxCalendarUnresolvedCandidateFactKeys) {
    throw failureError(
      "morning_cross_source_ref_limit_exceeded", "derived", "cross_source", "calendar_academic_correlation", null,
      "cross_source_candidate_fact_keys", MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxCalendarUnresolvedCandidateFactKeys,
      MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxCalendarUnresolvedCandidateFactKeys + 1,
    );
  }
  if (derivedChange > MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxDerivedChangeCandidateFactKeys) {
    throw failureError(
      "morning_cross_source_ref_limit_exceeded", "derived", "cross_source", "calendar_academic_correlation", null,
      "cross_source_candidate_fact_keys", MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxDerivedChangeCandidateFactKeys,
      MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxDerivedChangeCandidateFactKeys + 1,
    );
  }
  return true;
}

export function assertCrossSourceCandidateFactKeyBounds({ academicBrief, calendarOccurrences, manual, explicitLinks = {} } = {}) {
  if (!academicBrief || !Array.isArray(calendarOccurrences) || !isPlainDataObject(explicitLinks)) {
    throw failureError("morning_input_out_of_bounds", "input", "cross_source", "calendar_academic_correlation", null, "cross_source_candidate_fact_keys");
  }
  const facts = buildFactDescriptors(academicBrief, manual);
  const factByKey = new Map(facts.map((fact) => [fact.factKey, fact]));
  const titleIndex = new Map();
  for (const fact of facts) {
    const key = normalizeCourseName(fact.title);
    if (!key) continue;
    const currentFacts = titleIndex.get(key) || [];
    currentFacts.push(fact);
    titleIndex.set(key, currentFacts);
  }

  let calendarUnresolved = 0;
  let derivedChange = 0;
  for (const occurrence of calendarOccurrences) {
    const resolved = resolveForCount(occurrence, explicitLinks, factByKey, titleIndex);
    if (resolved.candidateFactKeyCount > 0) {
      calendarUnresolved += resolved.candidateFactKeyCount;
      assertCrossSourceCandidateFactKeyTotals({ calendarUnresolved, derivedChange });
    }
    if (!resolved.fact) continue;
    const candidateCount = changeCandidateCount(occurrence, resolved.fact);
    for (let index = 0; index < candidateCount; index += 1) {
      const matchCount = matchingFactCount(resolved.fact, facts);
      if (matchCount !== 1) {
        derivedChange += matchCount;
        assertCrossSourceCandidateFactKeyTotals({ calendarUnresolved, derivedChange });
      }
    }
  }
  return true;
}

function buildMorningReadPlan(config) {
  const currentEntities = [
    current("vu_moodle", config.moodleAccount, "active_courses", "academic_course", 512),
    current("vu_moodle", config.moodleAccount, "active_assignments", "academic_assignment", 512),
    current("vu_moodle", config.moodleAccount, "assignment_submission_states", "academic_submission_state", 512),
    current("vu_moodle", config.moodleAccount, "active_quizzes", "academic_quiz", 512),
    current("vu_moodle", config.moodleAccount, "activity_completion_states", "academic_activity_completion", 512),
    current("vu_moodle", config.moodleAccount, "recent_announcements", "academic_announcement", 400),
    current("vu_moodle", config.moodleAccount, "recent_course_updates", "academic_course_update", 1_000),
    current("vu_moodle", config.moodleAccount, "recent_course_updates", "academic_course_update_gap", 1_000),
    current("vu_moodle", config.moodleAccount, "source_capabilities", "source_capability_snapshot", 1),
  ];
  const projections = [];
  const checkpoints = [];
  for (const entry of Object.values(ACADEMIC_FRESHNESS_POLICY.sources)) {
    projections.push(identity("vu_moodle", config.moodleAccount, entry.scope));
    checkpoints.push(identity("vu_moodle", config.moodleAccount, entry.scope));
  }
  projections.push(identity("vu_moodle", config.moodleAccount, "active_grade_items"));
  const latestRuns = [...new Set(Object.values(CAPABILITY_RUNTIME_SCOPES))]
    .map((scope) => identity("vu_moodle", config.moodleAccount, scope));

  if (config.gmailAccount !== null) {
    currentEntities.push(current("gmail", config.gmailAccount, "academic_mail_receipts", "gmail_delivery_receipt", 10_000));
    currentEntities.push(current("gmail", config.gmailAccount, "academic_mail_receipts", "gmail_acquisition_health", 1));
    projections.push(identity("gmail", config.gmailAccount, "academic_mail_receipts"));
    checkpoints.push(identity("gmail", config.gmailAccount, "academic_mail_receipts"));
  }
  if (config.calendarAccount !== null) {
    currentEntities.push(current("google_calendar", config.calendarAccount, "calendar_registry", "calendar_source", 50));
    currentEntities.push(current("google_calendar", config.calendarAccount, "calendar_occurrences", "calendar_occurrence", 500));
    for (const scope of ["calendar_registry", "calendar_occurrences"]) {
      projections.push(identity("google_calendar", config.calendarAccount, scope));
      checkpoints.push(identity("google_calendar", config.calendarAccount, scope));
    }
  }
  if (config.manualAccount !== null) {
    currentEntities.push(current("manual_academic", config.manualAccount, "manual_commitments", "manual_commitment", 512));
    projections.push(identity("manual_academic", config.manualAccount, "manual_commitments"));
    checkpoints.push(identity("manual_academic", config.manualAccount, "manual_commitments"));
  }
  return Object.freeze({ currentEntities: Object.freeze(currentEntities), projections: Object.freeze(projections), checkpoints: Object.freeze(checkpoints), latestRuns: Object.freeze(latestRuns) });
}

function admitConfiguration(input) {
  const limits = MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN;
  const moodleAccount = admitAccount(input.moodleAccount, false);
  const gmailAccount = admitAccount(input.gmailAccount, true);
  const calendarAccount = admitAccount(input.calendarAccount, true);
  const manualAccount = admitAccount(input.manualAccount, true);
  if (!Number.isSafeInteger(input.nowUnix) || input.nowUnix < 0) inputFailure("read");
  if (!Number.isSafeInteger(input.horizonDays) || input.horizonDays < 1 || input.horizonDays > 90) inputFailure("read");
  admitPlainRecord(input.calendarRoleOverrides, "role_override_entries", limits.maxCalendarRoleOverrideEntries, limits.maxCalendarRoleOverrideKeyUtf8Bytes, 0, true);
  admitPlainRecord(input.calendarAcademicExplicitLinks, "explicit_link_entries", limits.maxCalendarAcademicExplicitLinks, limits.maxCalendarExplicitLinkKeyUtf8Bytes, limits.maxCalendarExplicitLinkTargetUtf8Bytes, false);
  const config = Object.freeze({
    moodleAccount, gmailAccount, calendarAccount, manualAccount, nowUnix: input.nowUnix, horizonDays: input.horizonDays,
    calendarRoleOverrides: Object.freeze({ ...input.calendarRoleOverrides }),
    calendarAcademicExplicitLinks: Object.freeze({ ...input.calendarAcademicExplicitLinks }),
  });
  if (Buffer.byteLength(canonicalJson(config), "utf8") > limits.maxNonStoreConfigCanonicalUtf8Bytes) {
    throw failureError("morning_input_out_of_bounds", "input", "morning", "configuration", null, "non_store_config_utf8_bytes", limits.maxNonStoreConfigCanonicalUtf8Bytes, limits.maxNonStoreConfigCanonicalUtf8Bytes + 1);
  }
  return config;
}

function admitAccount(value, nullable) {
  if (nullable && value === null) return null;
  if (typeof value !== "string" || value.length === 0) inputFailure("account_id_utf8_bytes");
  if (Buffer.byteLength(value, "utf8") > MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxAccountIdUtf8Bytes) {
    throw failureError("morning_input_out_of_bounds", "input", "morning", "configuration", null, "account_id_utf8_bytes", MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxAccountIdUtf8Bytes, MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxAccountIdUtf8Bytes + 1);
  }
  return value;
}

function admitPlainRecord(value, countResource, maxEntries, maxKeyBytes, maxValueBytes, rolesOnly) {
  if (!isPlainDataObject(value) || Object.getOwnPropertySymbols(value).length !== 0) inputFailure(countResource);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const entries = Object.entries(descriptors);
  if (entries.length > maxEntries) {
    throw failureError("morning_input_out_of_bounds", "input", "morning", "configuration", null, countResource, maxEntries, maxEntries + 1);
  }
  for (const [key, descriptor] of entries) {
    if (!("value" in descriptor) || descriptor.enumerable !== true || descriptor.get || descriptor.set) inputFailure(countResource);
    if (Buffer.byteLength(key, "utf8") > maxKeyBytes) inputFailure(rolesOnly ? "role_override_key_utf8_bytes" : "explicit_link_key_utf8_bytes");
    if (rolesOnly) {
      if (!["schedule", "reference"].includes(descriptor.value)) inputFailure(countResource);
    } else if (typeof descriptor.value !== "string" || descriptor.value.length === 0 || Buffer.byteLength(descriptor.value, "utf8") > maxValueBytes) {
      inputFailure("explicit_link_target_utf8_bytes");
    }
  }
}

function isPlainDataObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function buildFactDescriptors(academicBrief, manual) {
  const facts = [];
  for (const item of academicBrief.nextItems || []) {
    if (item.kind !== "assignment" || !Number.isInteger(item.effectiveDeadlineUnix)) continue;
    facts.push({ factKey: `moodle:assignment:${item.id}`, courseName: item.courseName || null, title: item.name || null,
      deadlineUnix: item.effectiveDeadlineUnix, startsUnix: null, location: null, active: true });
  }
  for (const commitment of manual?.active || []) {
    if (commitment.status === "cancelled") continue;
    facts.push({ factKey: `manual:${commitment.id}`, courseName: commitment.courseName || null, title: commitment.title || null,
      deadlineUnix: manualDeadlineForCount(commitment),
      startsUnix: Number.isInteger(commitment.startsUnix) ? commitment.startsUnix : null, location: commitment.location || null,
      active: commitment.status !== "cancelled" });
  }
  return facts;
}

function manualDeadlineForCount(item) {
  if (item?.kind !== "assignment") return null;
  if (Number.isInteger(item.deadlineUnix)) return item.deadlineUnix;
  if (item.pointInTime === true && Number.isInteger(item.startsUnix)) return item.startsUnix;
  return null;
}

function resolveForCount(occurrence, explicitLinks, factByKey, titleIndex) {
  const occurrenceKey = occurrence?.providerKey || null;
  const explicitFactKey = occurrenceKey ? explicitLinks[occurrenceKey] : null;
  if (explicitFactKey) {
    const fact = factByKey.get(explicitFactKey) || null;
    return fact ? { fact, candidateFactKeyCount: 0 } : { fact: null, candidateFactKeyCount: 1 };
  }
  const key = normalizeCourseName(occurrence?.summary);
  if (!key) return { fact: null, candidateFactKeyCount: 0 };
  const matches = titleIndex.get(key) || [];
  if (matches.length !== 1) return { fact: null, candidateFactKeyCount: matches.length };
  return { fact: matches[0], candidateFactKeyCount: 0 };
}

function changeCandidateCount(occurrence, fact) {
  if (occurrence?.status === "cancelled") return 1;
  let count = 0;
  if (Number.isInteger(fact.deadlineUnix) && Number.isInteger(occurrence?.startsUnix) && fact.deadlineUnix !== occurrence.startsUnix) count += 1;
  else if (Number.isInteger(fact.startsUnix) && Number.isInteger(occurrence?.startsUnix) && fact.startsUnix !== occurrence.startsUnix) count += 1;
  if (fact.location && occurrence?.location && normalizeCourseName(fact.location) !== normalizeCourseName(occurrence.location)) count += 1;
  return count;
}

function matchingFactCount(target, facts) {
  let count = 0;
  for (const fact of facts) {
    if (!fact.active) continue;
    const targetCourse = normalizeCourseName(target.courseName);
    const factCourse = normalizeCourseName(fact.courseName);
    const targetTitle = normalizeCourseName(target.title);
    const factTitle = normalizeCourseName(fact.title);
    if (targetCourse && factCourse && targetCourse !== factCourse) continue;
    if (targetTitle && factTitle && targetTitle !== factTitle) continue;
    if ((targetCourse && factCourse) || (targetTitle && factTitle)) count += 1;
  }
  return count;
}

function compareTimedForCount(left, right) {
  return left.startsUnix - right.startsUnix || left.endsUnix - right.endsUnix
    || binaryCompare(String(left.providerKey || ""), String(right.providerKey || ""));
}
function binaryCompare(left, right) { return left < right ? -1 : left > right ? 1 : 0; }
function identity(sourceType, sourceAccount, scope) { return Object.freeze({ sourceType, sourceAccount, scope }); }
function current(sourceType, sourceAccount, scope, entityType, maxRows) { return Object.freeze({ sourceType, sourceAccount, scope, entityType, maxRows }); }
function inputFailure(resource) { throw failureError("morning_input_out_of_bounds", "input", "morning", "configuration", null, resource); }

function mapBoundedReadFailure(error) {
  const codes = {
    bounded_read_encoding_invalid: "world_state_encoding_invalid", bounded_read_scope_contract_violation: "morning_scope_contract_violation",
    bounded_read_row_limit_exceeded: "morning_scope_row_limit_exceeded", bounded_read_store_scalar_limit_exceeded: "morning_store_scalar_limit_exceeded",
    bounded_read_payload_json_limit_exceeded: "morning_payload_json_limit_exceeded", bounded_read_evidence_json_limit_exceeded: "morning_evidence_json_limit_exceeded",
    bounded_read_checkpoint_json_limit_exceeded: "morning_checkpoint_json_limit_exceeded", bounded_read_run_stats_json_limit_exceeded: "morning_run_stats_json_limit_exceeded",
    bounded_read_bytes_limit_exceeded: "morning_read_bytes_limit_exceeded", bounded_read_json_invalid: "morning_json_invalid",
    bounded_read_json_structure_limit_exceeded: "morning_json_structure_limit_exceeded", bounded_read_snapshot_mismatch: "morning_read_snapshot_mismatch",
    bounded_read_failed: "morning_read_failed",
  };
  const d = error.details || {};
  return failureError(codes[error.code] || "morning_read_failed", closed(d.stage, STAGES, "read"), sourceFromReadDetails(d),
    closed(d.scope, SCOPES, "all_sources"), closedNullable(d.entityType, ENTITY_TYPES), closed(d.resource, RESOURCES, "read"),
    safeNumber(d.limit), safeNumber(d.observedLowerBound), error);
}

function sourceFromReadDetails(details) {
  if (details.sourceType === "vu_moodle") return "moodle";
  if (details.sourceType === "gmail") return "gmail";
  if (details.sourceType === "google_calendar") return "calendar";
  if (details.sourceType === "manual_academic") return "manual";
  return "world_state";
}

function failureError(code, stage, source, scope, entityType, resource, limit = null, observedLowerBound = null, cause = undefined) {
  const failure = {
    version: MORNING_SHADOW_MATERIALIZATION_FAILURE_VERSION, code: closed(code, FAILURE_CODES, "morning_read_failed"),
    stage: closed(stage, STAGES, "build"), source: closed(source, SOURCES, "morning"), scope: closed(scope, SCOPES, "all_sources"),
    entityType: closedNullable(entityType, ENTITY_TYPES), resource: closed(resource, RESOURCES, "read"),
    limit: safeNumber(limit), observedLowerBound: safeNumber(observedLowerBound),
  };
  const encoded = canonicalJson(failure);
  if (Buffer.byteLength(encoded, "utf8") > MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxFailureCanonicalUtf8Bytes
    || Object.keys(failure).length > 9
    || Object.values(failure).some((value) => typeof value === "string" && Buffer.byteLength(value, "utf8") > MORNING_SHADOW_MATERIALIZATION_RESOURCE_DOMAIN.maxFailureStringUtf8Bytes)) {
    return new MorningShadowMaterializationError(Object.freeze({
      version: MORNING_SHADOW_MATERIALIZATION_FAILURE_VERSION, code: "morning_read_failed", stage: "build", source: "morning",
      scope: "all_sources", entityType: null, resource: "read", limit: null, observedLowerBound: null,
    }), cause);
  }
  return new MorningShadowMaterializationError(Object.freeze(failure), cause);
}

function closed(value, domain, fallback) { return domain.has(value) ? value : fallback; }
function closedNullable(value, domain) { return value === null || value === undefined ? null : domain.has(value) ? value : null; }
function safeNumber(value) { return Number.isSafeInteger(value) && value >= 0 ? value : null; }
