export const ACADEMIC_REFRESH_MCP_ADAPTER_VERSION = "academic-refresh-mcp-adapter-v1";
export const ACADEMIC_REFRESH_MCP_WIRE_VERSION = "academic-refresh-mcp-wire-v1";
export const ACADEMIC_REFRESH_MCP_ADAPTER_V2_VERSION = "academic-refresh-mcp-adapter-v2";
export const ACADEMIC_REFRESH_MCP_WIRE_V2_VERSION = "academic-refresh-mcp-wire-v2";
export const ACADEMIC_REFRESH_MCP_TOOL_NAME = "jarvis_academic_refresh";

export const ACADEMIC_REFRESH_MCP_LIMITS = Object.freeze({
  maxBearerUtf8Bytes: 512,
  minBearerUtf8Bytes: 32,
  maxAllowedHosts: 50,
  maxAllowedHostUtf8Bytes: 253,
  maxRequestBodyUtf8Bytes: 65_536,
  maxRequestHeaderUtf8Bytes: 16_384,
  maxRequestHeaderCount: 64,
  parserHeadersTimeoutMs: 14_000,
  parserRequestTimeoutMs: 14_000,
  parserConnectionsCheckingIntervalMs: 1_000,
  maxRequestJsonDepth: 32,
  maxRequestJsonNodes: 2_048,
  maxRequestObjectKeys: 128,
  maxRequestArrayLength: 256,
  maxRequestStringUtf8Bytes: 16_384,
  maxRequestKeyUtf8Bytes: 256,
  maxActiveRequests: 4,
  requestDeadlineMs: 15_000,
  maxToolResultUtf8Bytes: 524_288,
  fixedHorizonDays: 14,
  maxPublicStringUtf8Bytes: 1_024,
  maxPublicArrayLength: 256,
});

export const ACADEMIC_REFRESH_MCP_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

export const ACADEMIC_REFRESH_MCP_CONTENT_BOUNDARY = Object.freeze({
  providerDerivedContentTrust: "untrusted",
  providerDerivedInstructionAuthority: "none",
  externalWriteAuthorized: false,
  modelActionAuthority: "none",
  providerAcquisitionPerformed: false,
});

export const ACADEMIC_REFRESH_MCP_FAILURE_STAGES = Object.freeze([
  "configuration", "transport", "database", "binding", "materialization", "core", "serialization", "deadline",
]);

export const ACADEMIC_REFRESH_MCP_FAILURE_CODES = Object.freeze([
  "mcp_configuration_invalid",
  "source_binding_invalid",
  "provider_credentials_present",
  "network_mode_invalid",
  "write_authority_invalid",
  "host_not_allowed",
  "authentication_required",
  "method_not_allowed",
  "request_body_too_large",
  "invalid_request_body",
  "concurrency_limit_exceeded",
  "request_deadline_exceeded",
  "origin_not_allowed",
  "content_encoding_not_allowed",
  "unsupported_media_type",
  "request_headers_too_large",
  "request_structure_invalid",
  "database_unavailable",
  "database_schema_invalid",
  "source_binding_uninitialized",
  "source_binding_mismatch",
  "morning_materialization_failed",
  "response_limit_exceeded",
  "internal_transport_error",
]);

export const ACADEMIC_REFRESH_MCP_DOMAIN_CODES = Object.freeze([
  "invalid_database_path", "database_not_found", "database_schema_invalid", "database_read_failed",
  "world_state_encoding_invalid", "morning_input_out_of_bounds", "morning_scope_contract_violation",
  "morning_scope_row_limit_exceeded", "morning_store_scalar_limit_exceeded", "morning_payload_json_limit_exceeded",
  "morning_evidence_json_limit_exceeded", "morning_checkpoint_json_limit_exceeded", "morning_run_stats_json_limit_exceeded",
  "morning_read_bytes_limit_exceeded", "morning_json_invalid", "morning_json_structure_limit_exceeded",
  "morning_calendar_conflict_limit_exceeded", "morning_cross_source_ref_limit_exceeded",
  "morning_read_snapshot_mismatch", "morning_read_failed",
  "publication_not_enabled", "publication_revoked", "publication_binding_mismatch", "publication_metadata_invalid",
  "publication_epoch_mismatch", "publication_lock_contended", "publication_lock_unavailable", "publication_root_invalid",
  "publication_generation_unavailable", "publication_pin_write_failed", "publication_admission_failed",
  "publication_reader_backlog", "generation_missing", "generation_path_invalid", "generation_size_invalid",
  "generation_sidecar_present", "generation_checksum_mismatch", "generation_open_failed",
]);

const FAILURE_STAGES = new Set(ACADEMIC_REFRESH_MCP_FAILURE_STAGES);
const FAILURE_CODES = new Set(ACADEMIC_REFRESH_MCP_FAILURE_CODES);
const DOMAIN_CODES = new Set(ACADEMIC_REFRESH_MCP_DOMAIN_CODES);
const CORE_FAILURE_CODES = new Set([
  "invalid_input", "unsupported_snapshot_version", "inconsistent_snapshot",
  "unsupported_source_health_value", "source_health_consumer_incompatible",
  "canonical_delta_rejected", "resource_limit_exceeded",
]);
const SOURCE_IDS = Object.freeze(["moodle", "calendar", "gmail"]);
const SOURCE_ID_SET = new Set(SOURCE_IDS);
const SOURCE_STATUSES = new Set([
  "fresh_verified", "stale_verified", "refresh_unavailable", "refresh_failed",
  "incomplete", "uninitialized", "not_connected",
]);
const FRESHNESS_STATES = new Set(["fresh", "expired", "stale", "incomplete", "unknown", "uninitialized"]);
const COVERAGE_STATES = new Set(["complete", "partial", "insufficient"]);
const COMPATIBILITY_STATES = new Set(["compatible", "incompatible"]);
const COMPATIBILITY_REASONS = new Set([
  "refresh_unavailable_not_attempted", "upstream_diagnostics_incompatible",
  "source_status_not_admitted", "source_limitation_not_admitted",
]);
const SAFE_CODE = /^[a-z0-9][a-z0-9_.-]{0,95}$/;

export class AcademicRefreshMcpContractError extends Error {
  constructor(code) {
    super(code);
    this.name = "AcademicRefreshMcpContractError";
    this.code = code;
  }
}

export function buildRuntimeBoundary(config, { representations = null } = {}) {
  if (!config || !["production", "staging", "development", "test"].includes(config.storeRole)) {
    throw new AcademicRefreshMcpContractError("mcp_configuration_invalid");
  }
  const modes = {
    moodle: "bound",
    calendar: config.calendarMode,
    gmail: config.gmailMode,
  };
  const sourceBindings = SOURCE_IDS.map((sourceId) => {
    const mode = modes[sourceId];
    if (!["bound", "disabled"].includes(mode)) {
      throw new AcademicRefreshMcpContractError("mcp_configuration_invalid");
    }
    const representation = mode === "disabled"
      ? "disabled"
      : representations?.[sourceId] || "not_evaluated";
    if (!["represented", "unrepresented", "disabled", "not_evaluated"].includes(representation)
      || (mode === "disabled" && representation !== "disabled")
      || (mode === "bound" && representation === "disabled")) {
      throw new AcademicRefreshMcpContractError("mcp_configuration_invalid");
    }
    const gmailBound = sourceId === "gmail" && mode === "bound";
    return Object.freeze({
      sourceId,
      mode,
      representation,
      identityAttestation: mode === "bound" ? "configured_not_proven" : "not_applicable",
      currentCredentialCorrespondence: gmailBound ? "not_proven" : "not_applicable",
      providerMailboxIdentity: gmailBound ? "not_proven" : "not_applicable",
    });
  });
  return Object.freeze({
    readMode: "read_current_admitted_state",
    storeRoleConfigured: config.storeRole,
    storeRoleAttestation: "not_proven",
    databaseOriginAttestation: "not_proven",
    sourceBindings: Object.freeze(sourceBindings),
  });
}

export function buildAcademicWireObject({ academicRefresh, runtimeBoundary }) {
  const publicCore = projectAcademicRefresh(academicRefresh);
  const publicRuntime = projectRuntimeBoundary(runtimeBoundary);
  return deepFreeze({
    version: ACADEMIC_REFRESH_MCP_WIRE_VERSION,
    kind: "academic_refresh",
    contentBoundary: { ...ACADEMIC_REFRESH_MCP_CONTENT_BOUNDARY },
    runtimeBoundary: publicRuntime,
    academicRefresh: publicCore,
  });
}

export function buildAcademicWireObjectV2({ academicRefresh, runtimeBoundary }) {
  const publicCore = projectAcademicRefreshV2(academicRefresh);
  const publicRuntime = projectRuntimeBoundary(runtimeBoundary);
  return deepFreeze({
    version: ACADEMIC_REFRESH_MCP_WIRE_V2_VERSION,
    kind: "academic_refresh",
    contentBoundary: { ...ACADEMIC_REFRESH_MCP_CONTENT_BOUNDARY },
    runtimeBoundary: publicRuntime,
    academicRefresh: publicCore,
  });
}

export function buildAdapterFailureWireObjectV2({ runtimeBoundary, stage, code, domainCode = null }) {
  if (!FAILURE_STAGES.has(stage) || !FAILURE_CODES.has(code) || !(domainCode === null || DOMAIN_CODES.has(domainCode))) {
    stage = "transport";
    code = "internal_transport_error";
    domainCode = null;
  }
  return deepFreeze({
    version: ACADEMIC_REFRESH_MCP_WIRE_V2_VERSION,
    kind: "adapter_failure",
    contentBoundary: { ...ACADEMIC_REFRESH_MCP_CONTENT_BOUNDARY },
    runtimeBoundary: projectRuntimeBoundary(runtimeBoundary),
    failure: { stage, code, domainCode },
  });
}

export function buildAdapterFailureWireObject({ runtimeBoundary, stage, code, domainCode = null }) {
  if (!FAILURE_STAGES.has(stage) || !FAILURE_CODES.has(code) || !(domainCode === null || DOMAIN_CODES.has(domainCode))) {
    stage = "transport";
    code = "internal_transport_error";
    domainCode = null;
  }
  return deepFreeze({
    version: ACADEMIC_REFRESH_MCP_WIRE_VERSION,
    kind: "adapter_failure",
    contentBoundary: { ...ACADEMIC_REFRESH_MCP_CONTENT_BOUNDARY },
    runtimeBoundary: projectRuntimeBoundary(runtimeBoundary),
    failure: { stage, code, domainCode },
  });
}

export function validatePublicWireObject(value) {
  const root = plain(value);
  exactKeys(root, ["version", "kind", "contentBoundary", "runtimeBoundary", root.kind === "academic_refresh" ? "academicRefresh" : "failure"]);
  if (root.version !== ACADEMIC_REFRESH_MCP_WIRE_VERSION) bad();
  assertContentBoundary(root.contentBoundary);
  const runtimeBoundary = projectRuntimeBoundary(root.runtimeBoundary);
  if (root.kind === "academic_refresh") {
    return deepFreeze({
      version: root.version,
      kind: root.kind,
      contentBoundary: { ...ACADEMIC_REFRESH_MCP_CONTENT_BOUNDARY },
      runtimeBoundary,
      academicRefresh: projectAcademicRefresh(root.academicRefresh),
    });
  }
  if (root.kind !== "adapter_failure") bad();
  const failure = plain(root.failure);
  exactKeys(failure, ["stage", "code", "domainCode"]);
  if (!FAILURE_STAGES.has(failure.stage) || !FAILURE_CODES.has(failure.code)
    || !(failure.domainCode === null || DOMAIN_CODES.has(failure.domainCode))) bad();
  return deepFreeze({
    version: root.version,
    kind: root.kind,
    contentBoundary: { ...ACADEMIC_REFRESH_MCP_CONTENT_BOUNDARY },
    runtimeBoundary,
    failure: { stage: failure.stage, code: failure.code, domainCode: failure.domainCode },
  });
}

export function validatePublicWireObjectV2(value) {
  const root = plain(value);
  exactKeys(root, ["version", "kind", "contentBoundary", "runtimeBoundary", root.kind === "academic_refresh" ? "academicRefresh" : "failure"]);
  if (root.version !== ACADEMIC_REFRESH_MCP_WIRE_V2_VERSION) bad();
  assertContentBoundary(root.contentBoundary);
  const runtimeBoundary = projectRuntimeBoundary(root.runtimeBoundary);
  if (root.kind === "academic_refresh") {
    return deepFreeze({
      version: root.version,
      kind: root.kind,
      contentBoundary: { ...ACADEMIC_REFRESH_MCP_CONTENT_BOUNDARY },
      runtimeBoundary,
      academicRefresh: projectAcademicRefreshV2(root.academicRefresh),
    });
  }
  if (root.kind !== "adapter_failure") bad();
  const failure = plain(root.failure);
  exactKeys(failure, ["stage", "code", "domainCode"]);
  if (!FAILURE_STAGES.has(failure.stage) || !FAILURE_CODES.has(failure.code)
    || !(failure.domainCode === null || DOMAIN_CODES.has(failure.domainCode))) bad();
  return deepFreeze({
    version: root.version,
    kind: root.kind,
    contentBoundary: { ...ACADEMIC_REFRESH_MCP_CONTENT_BOUNDARY },
    runtimeBoundary,
    failure: { stage: failure.stage, code: failure.code, domainCode: failure.domainCode },
  });
}

export function toolResultFromPublicObjectV2(value) {
  const publicObject = validatePublicWireObjectV2(value);
  const text = JSON.stringify(publicObject);
  const result = {
    isError: publicObject.kind === "adapter_failure"
      || (publicObject.kind === "academic_refresh" && publicObject.academicRefresh.outcome === "failed"),
    content: [{ type: "text", text }],
    structuredContent: publicObject,
  };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > ACADEMIC_REFRESH_MCP_LIMITS.maxToolResultUtf8Bytes) {
    throw new AcademicRefreshMcpContractError("response_limit_exceeded");
  }
  return result;
}

export function toolResultFromPublicObject(value) {
  const publicObject = validatePublicWireObject(value);
  const text = JSON.stringify(publicObject);
  const result = {
    isError: publicObject.kind === "adapter_failure"
      || (publicObject.kind === "academic_refresh" && publicObject.academicRefresh.outcome === "failed"),
    content: [{ type: "text", text }],
    structuredContent: publicObject,
  };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > ACADEMIC_REFRESH_MCP_LIMITS.maxToolResultUtf8Bytes) {
    throw new AcademicRefreshMcpContractError("response_limit_exceeded");
  }
  return result;
}

function projectRuntimeBoundary(value) {
  const root = plain(value);
  exactKeys(root, [
    "readMode", "storeRoleConfigured", "storeRoleAttestation", "databaseOriginAttestation", "sourceBindings",
  ]);
  if (root.readMode !== "read_current_admitted_state"
    || !["production", "staging", "development", "test"].includes(root.storeRoleConfigured)
    || root.storeRoleAttestation !== "not_proven"
    || root.databaseOriginAttestation !== "not_proven") bad();
  if (!Array.isArray(root.sourceBindings) || root.sourceBindings.length !== 3) bad();
  const sourceBindings = root.sourceBindings.map((entry, index) => {
    const item = plain(entry);
    exactKeys(item, [
      "sourceId", "mode", "representation", "identityAttestation",
      "currentCredentialCorrespondence", "providerMailboxIdentity",
    ]);
    if (item.sourceId !== SOURCE_IDS[index] || !["bound", "disabled"].includes(item.mode)
      || !["represented", "unrepresented", "disabled", "not_evaluated"].includes(item.representation)) bad();
    if (item.mode === "disabled") {
      if (item.representation !== "disabled" || item.identityAttestation !== "not_applicable") bad();
    } else if (item.representation === "disabled" || item.identityAttestation !== "configured_not_proven") bad();
    const gmailBound = item.sourceId === "gmail" && item.mode === "bound";
    if (item.currentCredentialCorrespondence !== (gmailBound ? "not_proven" : "not_applicable")
      || item.providerMailboxIdentity !== (gmailBound ? "not_proven" : "not_applicable")) bad();
    return { ...item };
  });
  return {
    readMode: root.readMode,
    storeRoleConfigured: root.storeRoleConfigured,
    storeRoleAttestation: root.storeRoleAttestation,
    databaseOriginAttestation: root.databaseOriginAttestation,
    sourceBindings,
  };
}

function assertContentBoundary(value) {
  const root = plain(value);
  exactKeys(root, Object.keys(ACADEMIC_REFRESH_MCP_CONTENT_BOUNDARY));
  for (const [key, expected] of Object.entries(ACADEMIC_REFRESH_MCP_CONTENT_BOUNDARY)) {
    if (root[key] !== expected) bad();
  }
}

function projectAcademicRefresh(value) {
  const root = plain(value);
  if (root.version !== "academic-refresh-v1" || !["success", "failed"].includes(root.outcome)) bad();
  if (root.outcome === "failed") {
    exactKeys(root, ["version", "outcome", "failure"]);
    const failure = plain(root.failure);
    exactKeys(failure, ["code"]);
    if (!CORE_FAILURE_CODES.has(failure.code)) bad();
    return { version: root.version, outcome: root.outcome, failure: { code: failure.code } };
  }

  exactKeys(root, [
    "version", "outcome", "generatedAtUnix", "readSemantics", "sourceSnapshot", "coverage",
    "sourceHealthCompatibility", "sources", "currentAdmittedState", "safetyContext", "warnings",
  ]);
  const generatedAtUnix = nonNegativeInteger(root.generatedAtUnix);
  return {
    version: root.version,
    outcome: root.outcome,
    generatedAtUnix,
    readSemantics: projectReadSemantics(root.readSemantics),
    sourceSnapshot: projectSourceSnapshot(root.sourceSnapshot),
    coverage: projectCoverage(root.coverage),
    sourceHealthCompatibility: projectCompatibility(root.sourceHealthCompatibility),
    sources: projectSources(root.sources),
    currentAdmittedState: projectCurrentState(root.currentAdmittedState),
    safetyContext: projectSafetyContext(root.safetyContext),
    warnings: projectWarnings(root.warnings),
  };
}

function projectAcademicRefreshV2(value) {
  const root = plain(value);
  if (root.version !== "academic-refresh-v2" || !["success", "failed"].includes(root.outcome)) bad();
  if (root.outcome === "failed") {
    exactKeys(root, ["version", "outcome", "failure"]);
    const failure = plain(root.failure);
    exactKeys(failure, ["code"]);
    if (!CORE_FAILURE_CODES.has(failure.code)) bad();
    return { version: root.version, outcome: root.outcome, failure: { code: failure.code } };
  }

  exactKeys(root, [
    "version", "outcome", "generatedAtUnix", "readSemantics", "sourceSnapshot", "coverage",
    "sourceHealthCompatibility", "sources", "currentAdmittedState", "safetyContext", "warnings",
  ]);
  const generatedAtUnix = nonNegativeInteger(root.generatedAtUnix);
  return {
    version: root.version,
    outcome: root.outcome,
    generatedAtUnix,
    readSemantics: projectReadSemantics(root.readSemantics),
    sourceSnapshot: projectSourceSnapshot(root.sourceSnapshot),
    coverage: projectCoverage(root.coverage),
    sourceHealthCompatibility: projectCompatibility(root.sourceHealthCompatibility),
    sources: projectSources(root.sources),
    currentAdmittedState: projectCurrentStateV2(root.currentAdmittedState, generatedAtUnix),
    safetyContext: projectSafetyContext(root.safetyContext),
    warnings: projectWarnings(root.warnings),
  };
}

function projectReadSemantics(value) {
  const root = plain(value);
  exactKeys(root, [
    "mode", "providerAcquisitionPerformed", "checkpointComparisonPerformed", "temporalDeltaComputed",
    "noChangesClaimAllowed", "generatedAtUnixMeaning", "sourceLastVerifiedAtUnixMeaning",
  ]);
  const expected = {
    mode: "read_current_admitted_state",
    providerAcquisitionPerformed: false,
    checkpointComparisonPerformed: false,
    temporalDeltaComputed: false,
    noChangesClaimAllowed: false,
    generatedAtUnixMeaning: "evaluation_materialization_time",
    sourceLastVerifiedAtUnixMeaning: "provider_verification_time_when_available",
  };
  for (const [key, expectedValue] of Object.entries(expected)) if (root[key] !== expectedValue) bad();
  return { ...expected };
}

function projectSourceSnapshot(value) {
  const root = plain(value);
  exactKeys(root, ["readModelVersion", "briefVersion", "sourceHealthVersion"]);
  if (root.readModelVersion !== "morning-shadow-read-model-v5"
    || root.briefVersion !== "morning-shadow-v5"
    || root.sourceHealthVersion !== "morning-source-health-v1") bad();
  return { ...root };
}

function projectCoverage(value) {
  const root = plain(value);
  exactKeys(root, [
    "dimension", "state", "semanticAcademicCoverage", "gmailSemanticCoverage",
    "gmailForwardingTeamsCoverage", "globalAbsenceClaimAllowed", "sourceOrder",
    "freshVerifiedSources", "limitedSources",
  ]);
  if (root.dimension !== "admitted_read_health_view" || !COVERAGE_STATES.has(root.state)
    || root.semanticAcademicCoverage !== "not_proven"
    || root.gmailSemanticCoverage !== "not_proven"
    || root.gmailForwardingTeamsCoverage !== "not_proven"
    || root.globalAbsenceClaimAllowed !== false) bad();
  return {
    dimension: root.dimension,
    state: root.state,
    semanticAcademicCoverage: root.semanticAcademicCoverage,
    gmailSemanticCoverage: root.gmailSemanticCoverage,
    gmailForwardingTeamsCoverage: root.gmailForwardingTeamsCoverage,
    globalAbsenceClaimAllowed: false,
    sourceOrder: sourceIdArray(root.sourceOrder, true),
    freshVerifiedSources: sourceIdArray(root.freshVerifiedSources, false),
    limitedSources: sourceIdArray(root.limitedSources, false),
  };
}

function projectCompatibility(value) {
  const root = plain(value);
  exactKeys(root, ["version", "producerVersion", "olderConsumerDomainsWidened", "sources"]);
  if (root.version !== "academic-refresh-source-health-compatibility-v1"
    || root.producerVersion !== "morning-source-health-v1"
    || root.olderConsumerDomainsWidened !== false
    || !Array.isArray(root.sources) || root.sources.length !== 3) bad();
  return {
    version: root.version,
    producerVersion: root.producerVersion,
    olderConsumerDomainsWidened: false,
    sources: root.sources.map((record, index) => {
      const item = plain(record);
      exactKeys(item, [
        "sourceId", "academicRefreshV1", "morningBriefSourceHealthAdapterV1", "morningBriefReasoningProjectionV1",
      ]);
      if (item.sourceId !== SOURCE_IDS[index]) bad();
      return {
        sourceId: item.sourceId,
        academicRefreshV1: compatibilityResult(item.academicRefreshV1),
        morningBriefSourceHealthAdapterV1: compatibilityResult(item.morningBriefSourceHealthAdapterV1),
        morningBriefReasoningProjectionV1: compatibilityResult(item.morningBriefReasoningProjectionV1),
      };
    }),
  };
}

function compatibilityResult(value) {
  const root = plain(value);
  exactKeys(root, ["state", "reasonCodes"]);
  if (!COMPATIBILITY_STATES.has(root.state) || !Array.isArray(root.reasonCodes) || root.reasonCodes.length > 4) bad();
  const reasonCodes = root.reasonCodes.map((code) => {
    if (!COMPATIBILITY_REASONS.has(code)) bad();
    return code;
  });
  if ((root.state === "compatible") !== (reasonCodes.length === 0)) bad();
  return { state: root.state, reasonCodes };
}

function projectSources(value) {
  if (!Array.isArray(value) || value.length !== 3) bad();
  return value.map((record, index) => {
    const item = plain(record);
    exactKeys(item, [
      "sourceId", "status", "refreshAttempted", "refreshSucceeded", "lastVerifiedAtUnix",
      "ageSeconds", "freshnessState", "coverageClaim", "absenceClaimAllowed", "limitations",
    ]);
    if (item.sourceId !== SOURCE_IDS[index] || !SOURCE_STATUSES.has(item.status)
      || typeof item.refreshAttempted !== "boolean" || typeof item.refreshSucceeded !== "boolean"
      || !FRESHNESS_STATES.has(item.freshnessState) || item.absenceClaimAllowed !== false) bad();
    const coverageDomain = {
      moodle: "moodle_world_state_bounded_scopes",
      calendar: "calendar_world_state_bounded_scopes",
      gmail: "gmail_query_scope_only",
    }[item.sourceId];
    if (!(item.coverageClaim === null || item.coverageClaim === coverageDomain)) bad();
    return {
      sourceId: item.sourceId,
      status: item.status,
      refreshAttempted: item.refreshAttempted,
      refreshSucceeded: item.refreshSucceeded,
      lastVerifiedAtUnix: nullableNonNegativeInteger(item.lastVerifiedAtUnix),
      ageSeconds: nullableNonNegativeInteger(item.ageSeconds),
      freshnessState: item.freshnessState,
      coverageClaim: item.coverageClaim,
      absenceClaimAllowed: false,
      limitations: codeArray(item.limitations, 20),
    };
  });
}

function projectCurrentState(value) {
  const root = plain(value);
  exactKeys(root, ["moodle", "calendar", "gmail"]);
  const moodle = plain(root.moodle);
  exactKeys(moodle, ["urgentItems", "nextActions", "announcements", "signals"]);
  const calendar = plain(root.calendar);
  exactKeys(calendar, ["schedule", "referenceSchedule"]);
  const gmail = plain(root.gmail);
  exactKeys(gmail, ["mode", "semanticContentAvailable", "semanticRecognitionAuthorized", "semanticItems"]);
  if (gmail.mode !== "health_only" || gmail.semanticContentAvailable !== false
    || gmail.semanticRecognitionAuthorized !== false || !Array.isArray(gmail.semanticItems)
    || gmail.semanticItems.length !== 0) bad();
  return {
    moodle: {
      urgentItems: projectCollection(moodle.urgentItems, projectAction),
      nextActions: projectCollection(moodle.nextActions, projectAction),
      announcements: projectCollection(moodle.announcements, projectAnnouncement),
      signals: projectSignals(moodle.signals),
    },
    calendar: {
      schedule: projectSchedule(calendar.schedule),
      referenceSchedule: projectSchedule(calendar.referenceSchedule),
    },
    gmail: {
      mode: "health_only",
      semanticContentAvailable: false,
      semanticRecognitionAuthorized: false,
      semanticItems: [],
    },
  };
}

function projectCurrentStateV2(value, generatedAtUnix) {
  const root = plain(value);
  exactKeys(root, ["moodle", "calendar", "gmail"]);
  const moodle = plain(root.moodle);
  exactKeys(moodle, ["urgentItems", "nextActions", "announcements", "signals", "deadlineConflictReviews"]);
  const calendar = plain(root.calendar);
  exactKeys(calendar, ["schedule", "referenceSchedule"]);
  const gmail = plain(root.gmail);
  exactKeys(gmail, ["mode", "semanticContentAvailable", "semanticRecognitionAuthorized", "semanticItems"]);
  if (gmail.mode !== "health_only" || gmail.semanticContentAvailable !== false
    || gmail.semanticRecognitionAuthorized !== false || !Array.isArray(gmail.semanticItems)
    || gmail.semanticItems.length !== 0) bad();
  const deadlineConflictReviews = projectDeadlineConflictReviews(
    moodle.deadlineConflictReviews,
    generatedAtUnix,
  );
  const urgentItems = projectCollection(moodle.urgentItems, projectAction);
  const nextActions = projectCollection(moodle.nextActions, projectAction);
  validatePublicReviewActionRelations(deadlineConflictReviews, [urgentItems, nextActions]);

  return {
    moodle: {
      urgentItems,
      nextActions,
      announcements: projectCollection(moodle.announcements, projectAnnouncement),
      signals: projectSignals(moodle.signals),
      deadlineConflictReviews,
    },
    calendar: {
      schedule: projectSchedule(calendar.schedule),
      referenceSchedule: projectSchedule(calendar.referenceSchedule),
    },
    gmail: {
      mode: "health_only",
      semanticContentAvailable: false,
      semanticRecognitionAuthorized: false,
      semanticItems: [],
    },
  };
}

const DEADLINE_REVIEW_APPLICABILITY = new Set([
  "applicable_current_effective_deadline",
  "base_conflict_under_extension",
  "not_applicable_field_mismatch",
  "not_applicable_timestamp_mismatch",
  "not_applicable_invalid_hint",
  "not_applicable_ambiguous_hint",
  "not_applicable_within_calendar_tolerance",
  "not_applicable_invalid_current_deadline",
  "not_applicable_conflict_contract",
]);
const DEADLINE_REVIEW_ACTION_STATES = new Set(["action_required", "manual_check", "unknown"]);
const DEADLINE_REVIEW_TIMINGS = new Set(["overdue_open", "due_within_24h", "upcoming", "not_open_yet", "no_due_date"]);
const DEADLINE_REVIEW_KINDS = new Set(["due", "cutoff", "extension", null]);

function projectDeadlineConflictReviews(value, expectedGeneratedAtUnix) {
  const root = plain(value);
  exactKeys(root, [
    "available", "version", "policyId", "generatedAtUnix", "scope", "academicTimeZone",
    "total", "retained", "omitted", "truncated", "absenceClaimAllowed",
    "rawTemporalActionRequired", "planningApplicableReview", "remainderNotPlanningApplicable", "items",
  ]);
  if (root.available !== true
    || root.version !== "academic-deadline-review-v1"
    || root.policyId !== "academic-deadline-review-policy-v1"
    || root.scope !== "existing_detector_evidence_among_outstanding_assignments_current_local_snapshot"
    || root.academicTimeZone !== "Europe/Vilnius"
    || root.absenceClaimAllowed !== false
    || root.generatedAtUnix !== expectedGeneratedAtUnix
    || typeof root.truncated !== "boolean"
    || !Array.isArray(root.items)
    || root.items.length > 24) bad();
  const total = nonNegativeInteger(root.total);
  if (total > 512) bad();
  const retained = nonNegativeInteger(root.retained);
  const omitted = nonNegativeInteger(root.omitted);
  const expectedRetained = Math.min(total, 24);
  if (retained !== root.items.length
    || retained !== expectedRetained
    || omitted !== total - expectedRetained
    || root.truncated !== (total > 24)) bad();

  const raw = projectDeadlineReviewCounts(root.rawTemporalActionRequired);
  const applicable = projectDeadlineReviewCounts(root.planningApplicableReview);
  const remainder = projectDeadlineReviewCounts(root.remainderNotPlanningApplicable);
  if (raw.overdue > 512 || raw.dueWithin24Hours > 512
    || applicable.overdue > 512 || applicable.dueWithin24Hours > 512
    || remainder.overdue > 512 || remainder.dueWithin24Hours > 512
    || raw.overdue + raw.dueWithin24Hours > 512
    || applicable.overdue > raw.overdue
    || applicable.dueWithin24Hours > raw.dueWithin24Hours
    || applicable.overdue + applicable.dueWithin24Hours > total
    || raw.overdue !== applicable.overdue + remainder.overdue
    || raw.dueWithin24Hours !== applicable.dueWithin24Hours + remainder.dueWithin24Hours) bad();

  const items = root.items.map(projectDeadlineReviewItem);
  const seen = new Set();
  for (const item of items) {
    const identity = `${String(item.courseId)}::${String(item.assignmentId)}`;
    if (seen.has(identity)) bad();
    seen.add(identity);
    if (item.planningApplicability === "applicable_current_effective_deadline") {
      if (!["due", "cutoff"].includes(item.deadlineKind)
        || !validPublicReviewUnix(item.effectiveDeadlineUnix)
        || item.detectionConfidence !== "high") bad();
    }
    if (item.planningApplicability === "base_conflict_under_extension") {
      if (item.deadlineKind !== "extension"
        || !validPublicReviewUnix(item.effectiveDeadlineUnix)
        || item.detectionConfidence !== "high") bad();
    }
  }

  const retainedKnown = countsFromPublicReviewItems(items);
  if (raw.overdue < retainedKnown.raw.overdue
    || raw.dueWithin24Hours < retainedKnown.raw.dueWithin24Hours
    || remainder.overdue < retainedKnown.remainder.overdue
    || remainder.dueWithin24Hours < retainedKnown.remainder.dueWithin24Hours
    || applicable.overdue < retainedKnown.applicable.overdue
    || applicable.dueWithin24Hours < retainedKnown.applicable.dueWithin24Hours) {
    bad();
  }

  if (!root.truncated) {
    if (applicable.overdue !== retainedKnown.applicable.overdue
      || applicable.dueWithin24Hours !== retainedKnown.applicable.dueWithin24Hours) bad();
  } else {
    const hiddenApplicableOverdue = applicable.overdue - retainedKnown.applicable.overdue;
    const hiddenApplicableDueWithin24Hours =
      applicable.dueWithin24Hours - retainedKnown.applicable.dueWithin24Hours;
    if (hiddenApplicableOverdue + hiddenApplicableDueWithin24Hours > omitted) bad();
  }
  return {
    available: true,
    version: root.version,
    policyId: root.policyId,
    generatedAtUnix: nonNegativeInteger(root.generatedAtUnix),
    scope: root.scope,
    academicTimeZone: root.academicTimeZone,
    total,
    retained,
    omitted,
    truncated: root.truncated,
    absenceClaimAllowed: false,
    rawTemporalActionRequired: raw,
    planningApplicableReview: applicable,
    remainderNotPlanningApplicable: remainder,
    items,
  };
}

function countsFromPublicReviewItems(items) {
  const counts = {
    raw: { overdue: 0, dueWithin24Hours: 0 },
    applicable: { overdue: 0, dueWithin24Hours: 0 },
    remainder: { overdue: 0, dueWithin24Hours: 0 },
  };
  for (const item of items) {
    if (item.actionState !== "action_required") continue;
    const key = item.rawTiming === "overdue_open"
      ? "overdue"
      : item.rawTiming === "due_within_24h"
        ? "dueWithin24Hours"
        : null;
    if (key === null) continue;

    counts.raw[key] += 1;
    if (item.planningApplicability === "applicable_current_effective_deadline") {
      counts.applicable[key] += 1;
    } else {
      counts.remainder[key] += 1;
    }
  }
  return counts;
}

function validPublicReviewUnix(value) {
  if (!Number.isSafeInteger(value) || value <= 0) return false;
  const milliseconds = value * 1000;
  return Number.isSafeInteger(milliseconds) && Number.isFinite(new Date(milliseconds).getTime());
}

function validatePublicReviewActionRelations(review, collections) {
  const reviewByIdentity = new Map(
    review.items.map((item) => [`${String(item.courseId)}::${String(item.assignmentId)}`, item]),
  );

  for (const collection of collections) {
    for (const action of collection.items) {
      if (action.kind !== "assignment") {
        if (action.sourceQueue === "conflict_review") bad();
        continue;
      }

      const identity = `${String(action.courseId)}::${String(action.id)}`;
      const record = reviewByIdentity.get(identity);

      if (!record) {
        if (!review.truncated && action.sourceConflictPresent === true) bad();
        if (action.sourceQueue === "conflict_review") bad();
        continue;
      }

      const expectedConflictQueue = record.planningApplicability === "applicable_current_effective_deadline";
      if (expectedConflictQueue !== (action.sourceQueue === "conflict_review")
        || action.actionState !== record.actionState
        || action.timing !== record.rawTiming
        || action.timestampUnix !== record.effectiveDeadlineUnix
        || action.effectiveDeadlineUnix !== record.effectiveDeadlineUnix
        || action.deadlineKind !== record.deadlineKind
        || action.sourceConflictPresent !== true) {
        bad();
      }
    }
  }
}

function projectDeadlineReviewCounts(value) {
  const root = plain(value);
  exactKeys(root, ["overdue", "dueWithin24Hours"]);
  return {
    overdue: nonNegativeInteger(root.overdue),
    dueWithin24Hours: nonNegativeInteger(root.dueWithin24Hours),
  };
}

function projectDeadlineReviewItem(value) {
  const root = plain(value);
  exactKeys(root, [
    "assignmentId", "courseId", "courseName", "name", "actionState", "rawTiming",
    "effectiveDeadlineUnix", "deadlineKind", "sourceConflictKind", "detectionConfidence",
    "planningApplicability", "reviewRequired", "winnerSelected", "urgencyAdjustmentAuthorized",
  ]);
  if (!DEADLINE_REVIEW_ACTION_STATES.has(root.actionState)
    || !DEADLINE_REVIEW_TIMINGS.has(root.rawTiming)
    || !DEADLINE_REVIEW_KINDS.has(root.deadlineKind)
    || root.sourceConflictKind !== "title_structured_deadline_conflict"
    || typeof root.detectionConfidence !== "string"
    || Buffer.byteLength(root.detectionConfidence, "utf8") > ACADEMIC_REFRESH_MCP_LIMITS.maxPublicStringUtf8Bytes
    || !DEADLINE_REVIEW_APPLICABILITY.has(root.planningApplicability)
    || root.reviewRequired !== true
    || root.winnerSelected !== false
    || root.urgencyAdjustmentAuthorized !== false) bad();
  return {
    assignmentId: publicScalarId(root.assignmentId),
    courseId: publicScalarId(root.courseId),
    courseName: publicTextOrNull(root.courseName),
    name: publicTextOrNull(root.name),
    actionState: root.actionState,
    rawTiming: root.rawTiming,
    effectiveDeadlineUnix: nullableInteger(root.effectiveDeadlineUnix),
    deadlineKind: root.deadlineKind,
    sourceConflictKind: root.sourceConflictKind,
    detectionConfidence: root.detectionConfidence,
    planningApplicability: root.planningApplicability,
    reviewRequired: true,
    winnerSelected: false,
    urgencyAdjustmentAuthorized: false,
  };
}

function projectCollection(value, projector) {
  const root = plain(value);
  exactKeys(root, ["available", "total", "retained", "truncated", "items"]);
  if (root.available !== true || typeof root.truncated !== "boolean"
    || !Array.isArray(root.items) || root.items.length > 24) bad();
  const total = nonNegativeInteger(root.total);
  const retained = nonNegativeInteger(root.retained);
  if (retained !== root.items.length || retained > total || root.truncated !== (total > retained)) bad();
  return { available: true, total, retained, truncated: root.truncated, items: root.items.map(projector) };
}

function projectAction(value) {
  const root = plain(value);
  const keys = [
    "kind", "id", "courseId", "courseName", "name", "actionState", "timing", "timestampUnix",
    "opensUnix", "effectiveDeadlineUnix", "deadlineKind", "completionState", "providerStatus",
    "sourceQueue", "sourceConflictPresent",
  ];
  exactKeys(root, keys);
  return {
    kind: publicTextOrNull(root.kind), id: publicScalarId(root.id), courseId: publicScalarId(root.courseId),
    courseName: publicTextOrNull(root.courseName), name: publicTextOrNull(root.name),
    actionState: publicTextOrNull(root.actionState), timing: publicTextOrNull(root.timing),
    timestampUnix: nullableInteger(root.timestampUnix), opensUnix: nullableInteger(root.opensUnix),
    effectiveDeadlineUnix: nullableInteger(root.effectiveDeadlineUnix),
    deadlineKind: publicTextOrNull(root.deadlineKind), completionState: publicTextOrNull(root.completionState),
    providerStatus: publicTextOrNull(root.providerStatus), sourceQueue: publicTextOrNull(root.sourceQueue),
    sourceConflictPresent: boolean(root.sourceConflictPresent),
  };
}

function projectAnnouncement(value) {
  const root = plain(value);
  exactKeys(root, ["id", "courseId", "courseName", "title", "name", "createdUnix", "modifiedUnix"]);
  return {
    id: publicScalarId(root.id), courseId: publicScalarId(root.courseId),
    courseName: publicTextOrNull(root.courseName), title: publicTextOrNull(root.title),
    name: publicTextOrNull(root.name), createdUnix: nullableInteger(root.createdUnix),
    modifiedUnix: nullableInteger(root.modifiedUnix),
  };
}

function projectSignals(value) {
  const root = plain(value);
  exactKeys(root, ["available", "activityCompletion", "courseUpdates"]);
  if (root.available !== true) bad();
  return {
    available: true,
    activityCompletion: numericRecordOrNull(root.activityCompletion, ["totalTracked", "incomplete", "complete", "passed", "failed"]),
    courseUpdates: numericRecordOrNull(root.courseUpdates, ["total", "coursesWithUpdates", "providerTimed", "within24Hours", "untimedSignals", "coverageGaps"]),
  };
}

function projectSchedule(value) {
  const root = plain(value);
  if (root.available === false) {
    exactKeys(root, ["available"]);
    return { available: false };
  }
  exactKeys(root, [
    "available", "timed", "allDay", "totalTimed", "totalAllDay", "totalConflicts",
    "timedTruncated", "allDayTruncated",
  ]);
  if (root.available !== true || !Array.isArray(root.timed) || !Array.isArray(root.allDay)
    || root.timed.length > 24 || root.allDay.length > 24
    || typeof root.timedTruncated !== "boolean" || typeof root.allDayTruncated !== "boolean") bad();
  return {
    available: true,
    timed: root.timed.map(projectCalendarItem),
    allDay: root.allDay.map(projectCalendarItem),
    totalTimed: nonNegativeInteger(root.totalTimed),
    totalAllDay: nonNegativeInteger(root.totalAllDay),
    totalConflicts: nonNegativeInteger(root.totalConflicts),
    timedTruncated: root.timedTruncated,
    allDayTruncated: root.allDayTruncated,
  };
}

function projectCalendarItem(value) {
  const root = plain(value);
  const keys = [
    "providerKey", "calendarId", "calendarName", "eventId", "summary", "location", "status",
    "transparency", "selfResponseStatus", "calendarRole", "allDay", "pointInTime", "startsUnix",
    "endsUnix", "startDate", "endDateExclusive", "timing", "blocking",
  ];
  exactKeys(root, keys);
  return {
    providerKey: publicTextOrNull(root.providerKey), calendarId: publicTextOrNull(root.calendarId),
    calendarName: publicTextOrNull(root.calendarName), eventId: publicTextOrNull(root.eventId),
    summary: publicTextOrNull(root.summary), location: publicTextOrNull(root.location),
    status: publicTextOrNull(root.status), transparency: publicTextOrNull(root.transparency),
    selfResponseStatus: publicTextOrNull(root.selfResponseStatus), calendarRole: publicTextOrNull(root.calendarRole),
    allDay: nullableBoolean(root.allDay), pointInTime: nullableBoolean(root.pointInTime),
    startsUnix: nullableInteger(root.startsUnix), endsUnix: nullableInteger(root.endsUnix),
    startDate: publicTextOrNull(root.startDate), endDateExclusive: publicTextOrNull(root.endDateExclusive),
    timing: publicTextOrNull(root.timing), blocking: nullableBoolean(root.blocking),
  };
}

function projectSafetyContext(value) {
  const root = plain(value);
  exactKeys(root, [
    "viewClass", "rds3ReasoningProjectionEquivalent", "selectedCandidateEnvelope",
    "contextPackSelectionPerformed", "contextPackAuthorityWidened",
    "contextPackWithheldPayloadReintroduced", "omittedEvidence",
  ]);
  if (root.viewClass !== "scoped_read_current_admitted_state"
    || root.rds3ReasoningProjectionEquivalent !== false
    || root.selectedCandidateEnvelope !== "content_only"
    || root.contextPackSelectionPerformed !== false
    || root.contextPackAuthorityWidened !== false
    || root.contextPackWithheldPayloadReintroduced !== false
    || !Array.isArray(root.omittedEvidence) || root.omittedEvidence.length !== 4) bad();
  const expected = [
    "morning.conflicts", "morning.limitations", "morning.cross_source_academic", "morning.manual_commitments",
  ];
  return {
    viewClass: root.viewClass,
    rds3ReasoningProjectionEquivalent: false,
    selectedCandidateEnvelope: root.selectedCandidateEnvelope,
    contextPackSelectionPerformed: false,
    contextPackAuthorityWidened: false,
    contextPackWithheldPayloadReintroduced: false,
    omittedEvidence: root.omittedEvidence.map((entry, index) => {
      const item = plain(entry);
      exactKeys(item, ["family", "state"]);
      if (item.family !== expected[index] || item.state !== "not_included_not_absent") bad();
      return { family: item.family, state: item.state };
    }),
  };
}

function projectWarnings(value) {
  if (!Array.isArray(value) || value.length > 61) bad();
  return value.map((entry) => {
    const item = plain(entry);
    exactKeys(item, ["sourceId", "code"]);
    if (!SOURCE_ID_SET.has(item.sourceId) || typeof item.code !== "string" || !SAFE_CODE.test(item.code)) bad();
    return { sourceId: item.sourceId, code: item.code };
  });
}

function numericRecordOrNull(value, keys) {
  if (value === null) return null;
  const root = plain(value);
  exactKeys(root, keys);
  return Object.fromEntries(keys.map((key) => [key, nullableInteger(root[key])]));
}

function sourceIdArray(value, exactAll) {
  if (!Array.isArray(value) || value.length > 3) bad();
  if (exactAll && (value.length !== 3 || value.some((item, index) => item !== SOURCE_IDS[index]))) bad();
  const seen = new Set();
  return value.map((item) => {
    if (!SOURCE_ID_SET.has(item) || seen.has(item)) bad();
    seen.add(item);
    return item;
  });
}

function codeArray(value, max) {
  if (!Array.isArray(value) || value.length > max) bad();
  const seen = new Set();
  return value.map((code) => {
    if (typeof code !== "string" || !SAFE_CODE.test(code) || seen.has(code)) bad();
    seen.add(code);
    return code;
  });
}

function exactKeys(value, expected) {
  const keys = Object.keys(value);
  if (keys.length !== expected.length || expected.some((key) => !Object.hasOwn(value, key))) bad();
}

function plain(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) bad();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) bad();
  return value;
}

function publicTextOrNull(value) {
  if (value === null) return null;
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > ACADEMIC_REFRESH_MCP_LIMITS.maxPublicStringUtf8Bytes) bad();
  return value;
}

function publicScalarId(value) {
  if (value === null) return null;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && Buffer.byteLength(value, "utf8") <= ACADEMIC_REFRESH_MCP_LIMITS.maxPublicStringUtf8Bytes) return value;
  bad();
}

function nonNegativeInteger(value) {
  if (!Number.isSafeInteger(value) || value < 0) bad();
  return value;
}

function nullableNonNegativeInteger(value) {
  return value === null ? null : nonNegativeInteger(value);
}

function nullableInteger(value) {
  if (value === null) return null;
  if (!Number.isSafeInteger(value)) bad();
  return value;
}

function boolean(value) {
  if (typeof value !== "boolean") bad();
  return value;
}

function nullableBoolean(value) {
  if (value === null) return null;
  return boolean(value);
}

function bad() {
  throw new AcademicRefreshMcpContractError("internal_transport_error");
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

// ---------------------------------------------------------------- wire v3 (H2.1)
// v3 = v2 unchanged + one bounded `gmailContentAssessment` block on successful core results only: the content
// assessment of the latest completed Gmail enumeration window. v2 stays available unchanged.
export const ACADEMIC_REFRESH_MCP_ADAPTER_V3_VERSION = "academic-refresh-mcp-adapter-v3";
export const ACADEMIC_REFRESH_MCP_WIRE_V3_VERSION = "academic-refresh-mcp-wire-v3";
const GMAIL_ASSESSMENTS = new Set(["complete", "limited", "unknown", "not_applicable"]);

export function projectGmailContentAssessment(value) {
  const root = plain(value);
  exactKeys(root, ["sourceId", "mode", "window", "assessment", "limitedMessages", "semanticCoverage", "absenceClaimAllowed"]);
  if (root.sourceId !== "gmail" || root.mode !== "health_only" || root.window !== "latest_completed_enumeration"
    || !GMAIL_ASSESSMENTS.has(root.assessment) || root.semanticCoverage !== "not_proven" || root.absenceClaimAllowed !== false) bad();
  const count = root.limitedMessages;
  if (root.assessment === "complete" ? count !== 0
    : root.assessment === "limited" ? !(Number.isSafeInteger(count) && count >= 1 && count <= 10_000)
      : count !== null) bad();
  return {
    sourceId: "gmail",
    mode: "health_only",
    window: "latest_completed_enumeration",
    assessment: root.assessment,
    limitedMessages: count,
    semanticCoverage: "not_proven",
    absenceClaimAllowed: false,
  };
}

export function gmailContentAssessmentOf(assessment, limitedMessages) {
  return projectGmailContentAssessment({
    sourceId: "gmail",
    mode: "health_only",
    window: "latest_completed_enumeration",
    assessment,
    limitedMessages,
    semanticCoverage: "not_proven",
    absenceClaimAllowed: false,
  });
}

/**
 * The Gmail content assessment admitted by the public v2 object it would be attached to: a disabled
 * Gmail binding admits only not_applicable; a bound one never admits not_applicable; complete and
 * limited need a represented, fresh_verified, fresh Gmail source whose limitation codes agree
 * (limited carries gmail_content_limited, complete does not). "unknown" is always admissible for a
 * bound Gmail.
 */
export function gmailContentAssessmentAdmissible(v2Object, gmailContentAssessment) {
  const binding = v2Object.runtimeBoundary.sourceBindings.find((entry) => entry.sourceId === "gmail");
  const source = v2Object.academicRefresh.sources.find((entry) => entry.sourceId === "gmail");
  const { assessment } = gmailContentAssessment;
  if (!binding || !source) return false;
  if (binding.mode === "disabled") return assessment === "not_applicable";
  if (assessment === "not_applicable") return false;
  if (assessment === "unknown") return true;
  if (binding.representation !== "represented" || source.status !== "fresh_verified" || source.freshnessState !== "fresh") {
    return false;
  }
  return source.limitations.includes("gmail_content_limited") === (assessment === "limited");
}

/**
 * Upgrade a validated v2 object to v3. Only a successful core result carries the Gmail content
 * assessment, and it must be admissible against that result; an adapter failure or a failed core
 * result keeps its v2 form under the v3 version and never carries the block.
 */
export function wireV3FromV2(v2Object, gmailContentAssessment) {
  const v2 = validatePublicWireObjectV2(v2Object);
  if (!(v2.kind === "academic_refresh" && v2.academicRefresh.outcome === "success")) {
    if (gmailContentAssessment !== null) bad();
    return deepFreeze({ ...structuredClone(v2), version: ACADEMIC_REFRESH_MCP_WIRE_V3_VERSION });
  }
  const assessment = projectGmailContentAssessment(gmailContentAssessment);
  if (!gmailContentAssessmentAdmissible(v2, assessment)) bad();
  return deepFreeze({
    ...structuredClone(v2),
    version: ACADEMIC_REFRESH_MCP_WIRE_V3_VERSION,
    gmailContentAssessment: assessment,
  });
}

export function buildAdapterFailureWireObjectV3(args) {
  return wireV3FromV2(buildAdapterFailureWireObjectV2(args), null);
}

export function validatePublicWireObjectV3(value) {
  const root = plain(value);
  if (root.version !== ACADEMIC_REFRESH_MCP_WIRE_V3_VERSION) bad();
  const core = root.kind === "academic_refresh" ? root.academicRefresh : null;
  if (core !== null && typeof core === "object" && core.outcome === "success") {
    exactKeys(root, ["version", "kind", "contentBoundary", "runtimeBoundary", "academicRefresh", "gmailContentAssessment"]);
    const { gmailContentAssessment, ...rest } = root;
    return wireV3FromV2({ ...rest, version: ACADEMIC_REFRESH_MCP_WIRE_V2_VERSION }, gmailContentAssessment);
  }
  // adapter failure or failed core result: the block is never part of it
  if (Object.hasOwn(root, "gmailContentAssessment")) bad();
  return wireV3FromV2({ ...root, version: ACADEMIC_REFRESH_MCP_WIRE_V2_VERSION }, null);
}

export function toolResultFromPublicObjectV3(value) {
  const publicObject = validatePublicWireObjectV3(value);
  const text = JSON.stringify(publicObject);
  const result = {
    isError: publicObject.kind === "adapter_failure"
      || (publicObject.kind === "academic_refresh" && publicObject.academicRefresh.outcome === "failed"),
    content: [{ type: "text", text }],
    structuredContent: publicObject,
  };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > ACADEMIC_REFRESH_MCP_LIMITS.maxToolResultUtf8Bytes) {
    throw new AcademicRefreshMcpContractError("response_limit_exceeded");
  }
  return result;
}

/**
 * `gmailContentAssessment` is given only for a successful core result. Omitted on success, it is
 * not_applicable for a disabled Gmail binding and unknown/null for a bound one (no evidence).
 */
export function buildAcademicWireObjectV3({ academicRefresh, runtimeBoundary, gmailContentAssessment = null }) {
  const v2 = buildAcademicWireObjectV2({ academicRefresh, runtimeBoundary });
  if (v2.academicRefresh.outcome !== "success") return wireV3FromV2(v2, gmailContentAssessment);
  const gmailBinding = v2.runtimeBoundary.sourceBindings.find((entry) => entry.sourceId === "gmail");
  return wireV3FromV2(
    v2,
    gmailContentAssessment ?? gmailContentAssessmentOf(gmailBinding.mode === "disabled" ? "not_applicable" : "unknown", null),
  );
}
