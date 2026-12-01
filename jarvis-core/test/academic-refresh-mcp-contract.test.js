import test from "node:test";
import assert from "node:assert/strict";
import {
  ACADEMIC_REFRESH_MCP_CONTENT_BOUNDARY,
  AcademicRefreshMcpContractError,
  buildAcademicWireObject,
  buildAdapterFailureWireObject,
  buildRuntimeBoundary,
  toolResultFromPublicObject,
  validatePublicWireObject,
} from "../src/mcp/academic-refresh-contract.js";
import {
  AcademicRefreshMcpConfigurationError,
  loadAcademicRefreshMcpConfig,
  parseAllowedHosts,
} from "../src/mcp/academic-refresh-config.js";

function config(overrides = {}) {
  return {
    storeRole: "test",
    calendarMode: "disabled",
    gmailMode: "disabled",
    ...overrides,
  };
}

function coreSuccess() {
  const compatible = { state: "compatible", reasonCodes: [] };
  const source = (sourceId, coverageClaim) => ({
    sourceId,
    status: "fresh_verified",
    refreshAttempted: false,
    refreshSucceeded: false,
    lastVerifiedAtUnix: 9_900,
    ageSeconds: 100,
    freshnessState: "fresh",
    coverageClaim,
    absenceClaimAllowed: false,
    limitations: [],
  });
  return {
    version: "academic-refresh-v1",
    outcome: "success",
    generatedAtUnix: 10_000,
    readSemantics: {
      mode: "read_current_admitted_state",
      providerAcquisitionPerformed: false,
      checkpointComparisonPerformed: false,
      temporalDeltaComputed: false,
      noChangesClaimAllowed: false,
      generatedAtUnixMeaning: "evaluation_materialization_time",
      sourceLastVerifiedAtUnixMeaning: "provider_verification_time_when_available",
    },
    sourceSnapshot: {
      readModelVersion: "morning-shadow-read-model-v5",
      briefVersion: "morning-shadow-v5",
      sourceHealthVersion: "morning-source-health-v1",
    },
    coverage: {
      dimension: "admitted_read_health_view",
      state: "complete",
      semanticAcademicCoverage: "not_proven",
      gmailSemanticCoverage: "not_proven",
      gmailForwardingTeamsCoverage: "not_proven",
      globalAbsenceClaimAllowed: false,
      sourceOrder: ["moodle", "calendar", "gmail"],
      freshVerifiedSources: ["moodle", "calendar", "gmail"],
      limitedSources: [],
    },
    sourceHealthCompatibility: {
      version: "academic-refresh-source-health-compatibility-v1",
      producerVersion: "morning-source-health-v1",
      olderConsumerDomainsWidened: false,
      sources: ["moodle", "calendar", "gmail"].map((sourceId) => ({
        sourceId,
        academicRefreshV1: compatible,
        morningBriefSourceHealthAdapterV1: compatible,
        morningBriefReasoningProjectionV1: compatible,
      })),
    },
    sources: [
      source("moodle", "moodle_world_state_bounded_scopes"),
      source("calendar", "calendar_world_state_bounded_scopes"),
      source("gmail", "gmail_query_scope_only"),
    ],
    currentAdmittedState: {
      moodle: {
        urgentItems: emptyCollection(),
        nextActions: emptyCollection(),
        announcements: emptyCollection(),
        signals: { available: true, activityCompletion: null, courseUpdates: null },
      },
      calendar: { schedule: { available: false }, referenceSchedule: { available: false } },
      gmail: {
        mode: "health_only",
        semanticContentAvailable: false,
        semanticRecognitionAuthorized: false,
        semanticItems: [],
      },
    },
    safetyContext: {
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
    },
    warnings: [{ sourceId: "gmail", code: "gmail_semantic_content_not_authorized" }],
  };
}

function emptyCollection() {
  return { available: true, total: 0, retained: 0, truncated: false, items: [] };
}

function baseEnv() {
  return {
    JARVIS_OPERATION_MODE: "halt",
    JARVIS_ALLOW_NETWORK: "false",
    JARVIS_DB_PATH: process.platform === "win32" ? "C:\\tmp\\jarvis.sqlite" : "/tmp/jarvis.sqlite",
    ACADEMIC_REFRESH_MOODLE_ACCOUNT: "emokymai.vu.lt",
    ACADEMIC_REFRESH_CALENDAR_MODE: "disabled",
    ACADEMIC_REFRESH_GMAIL_MODE: "disabled",
    ACADEMIC_REFRESH_MCP_KEY: "x".repeat(32),
    ACADEMIC_REFRESH_ALLOWED_HOSTS: "localhost,127.0.0.1",
    ACADEMIC_REFRESH_PORT: "3100",
    ACADEMIC_REFRESH_STORE_ROLE: "test",
  };
}

test("wire success preserves read-current and public G12 nonproof boundary", () => {
  const runtimeBoundary = buildRuntimeBoundary(config(), {
    representations: { moodle: "represented", calendar: "disabled", gmail: "disabled" },
  });
  const wire = buildAcademicWireObject({ academicRefresh: coreSuccess(), runtimeBoundary });
  assert.equal(wire.kind, "academic_refresh");
  assert.deepEqual(wire.contentBoundary, ACADEMIC_REFRESH_MCP_CONTENT_BOUNDARY);
  assert.equal(wire.runtimeBoundary.readMode, "read_current_admitted_state");
  assert.equal(wire.runtimeBoundary.storeRoleAttestation, "not_proven");
  assert.equal(wire.runtimeBoundary.databaseOriginAttestation, "not_proven");
  assert.deepEqual(wire.runtimeBoundary.sourceBindings.map((item) => [
    item.sourceId, item.mode, item.representation, item.identityAttestation,
  ]), [
    ["moodle", "bound", "represented", "configured_not_proven"],
    ["calendar", "disabled", "disabled", "not_applicable"],
    ["gmail", "disabled", "disabled", "not_applicable"],
  ]);
  assert.equal(wire.academicRefresh.coverage.semanticAcademicCoverage, "not_proven");
  assert.deepEqual(validatePublicWireObject(wire), wire);
});

test("structured and text tool forms derive from one validated public object", () => {
  const wire = buildAcademicWireObject({
    academicRefresh: coreSuccess(),
    runtimeBoundary: buildRuntimeBoundary(config(), {
    representations: { moodle: "represented", calendar: "disabled", gmail: "disabled" },
  }),
  });
  const result = toolResultFromPublicObject(wire);
  assert.equal(result.isError, false);
  assert.equal(result.content.length, 1);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.equal(result.content[0].text, JSON.stringify(result.structuredContent));
});

test("adapter failure is finite stage/code/domainCode and carries runtimeBoundary", () => {
  const wire = buildAdapterFailureWireObject({
    runtimeBoundary: buildRuntimeBoundary(config({ calendarMode: "bound", gmailMode: "bound" })),
    stage: "materialization",
    code: "morning_materialization_failed",
    domainCode: "morning_scope_row_limit_exceeded",
  });
  assert.deepEqual(wire.failure, {
    stage: "materialization",
    code: "morning_materialization_failed",
    domainCode: "morning_scope_row_limit_exceeded",
  });
  assert.equal(wire.runtimeBoundary.databaseOriginAttestation, "not_proven");
  assert.deepEqual(wire.runtimeBoundary.sourceBindings.map((item) => item.representation), [
    "not_evaluated", "not_evaluated", "not_evaluated",
  ]);
  assert.equal(toolResultFromPublicObject(wire).isError, true);
});

test("public boundary rejects future/extra core fields", () => {
  const core = coreSuccess();
  core.secretFutureField = "do not publish";
  assert.throws(
    () => buildAcademicWireObject({ academicRefresh: core, runtimeBoundary: buildRuntimeBoundary(config()) }),
    AcademicRefreshMcpContractError,
  );
});

test("startup requires explicit Calendar/Gmail mode declarations", () => {
  const env = baseEnv();
  delete env.ACADEMIC_REFRESH_GMAIL_MODE;
  assert.throws(() => loadAcademicRefreshMcpConfig(env), (error) =>
    error instanceof AcademicRefreshMcpConfigurationError && error.code === "mcp_configuration_invalid");
});

test("bound/disabled modes enforce exact non-secret account contract", () => {
  const bound = baseEnv();
  bound.ACADEMIC_REFRESH_CALENDAR_MODE = "bound";
  bound.ACADEMIC_REFRESH_CALENDAR_ACCOUNT = "calendar.primary";
  bound.ACADEMIC_REFRESH_GMAIL_MODE = "bound";
  bound.ACADEMIC_REFRESH_GMAIL_ACCOUNT = "gmail.0123456789abcdef01234567";
  const parsed = loadAcademicRefreshMcpConfig(bound);
  assert.equal(parsed.calendarAccount, "calendar.primary");
  assert.equal(parsed.gmailAccount, "gmail.0123456789abcdef01234567");

  const disabledConflict = baseEnv();
  disabledConflict.ACADEMIC_REFRESH_GMAIL_ACCOUNT = "gmail.0123456789abcdef01234567";
  assert.throws(() => loadAcademicRefreshMcpConfig(disabledConflict), (error) => error.code === "source_binding_invalid");

  const aliasInstead = baseEnv();
  aliasInstead.ACADEMIC_REFRESH_GMAIL_MODE = "bound";
  aliasInstead.GMAIL_READONLY_CONNECTION_ID = "local-alias";
  assert.throws(() => loadAcademicRefreshMcpConfig(aliasInstead), (error) => error.code === "source_binding_invalid");
});

test("startup rejects provider credentials, network mode and write authority", () => {
  const credential = baseEnv();
  credential.VU_MOODLE_TOKEN = "SECRET_SENTINEL";
  assert.throws(() => loadAcademicRefreshMcpConfig(credential), (error) => error.code === "provider_credentials_present");

  const network = baseEnv();
  network.JARVIS_ALLOW_NETWORK = "true";
  assert.throws(() => loadAcademicRefreshMcpConfig(network), (error) => error.code === "network_mode_invalid");

  const writes = baseEnv();
  writes.JARVIS_ALLOW_WRITES = "true";
  assert.throws(() => loadAcademicRefreshMcpConfig(writes), (error) => error.code === "write_authority_invalid");
});


test("runtimeBoundary admits unrepresented binding state without inventing identity proof", () => {
  const boundary = buildRuntimeBoundary(config({ calendarMode: "bound", gmailMode: "bound" }), {
    representations: { moodle: "represented", calendar: "unrepresented", gmail: "not_evaluated" },
  });
  assert.deepEqual(boundary.sourceBindings.map((item) => [item.sourceId, item.representation]), [
    ["moodle", "represented"],
    ["calendar", "unrepresented"],
    ["gmail", "not_evaluated"],
  ]);
  assert.equal(boundary.sourceBindings[2].currentCredentialCorrespondence, "not_proven");
  assert.equal(boundary.sourceBindings[2].providerMailboxIdentity, "not_proven");
});

test("provider credential key is rejected even when defined empty", () => {
  const env = baseEnv();
  env.GMAIL_OAUTH_CLIENT_SECRET = "";
  assert.throws(() => loadAcademicRefreshMcpConfig(env), (error) =>
    error instanceof AcademicRefreshMcpConfigurationError && error.code === "provider_credentials_present");
});


test("allowed-host authority accepts exact lowercase hostnames only", () => {
  assert.deepEqual(parseAllowedHosts("localhost,example.test"), ["localhost", "example.test"]);
  for (const value of ["LOCALHOST", "LocalHost", "EXAMPLE.test", " localhost", "localhost "]) {
    assert.throws(
      () => parseAllowedHosts(value),
      (error) => error instanceof AcademicRefreshMcpConfigurationError
        && error.code === "mcp_configuration_invalid",
    );
  }
});

test("startup rejects uppercase or mixed-case allowed-host configuration", () => {
  for (const value of ["LOCALHOST", "LocalHost", "localhost,Example.test"]) {
    const env = baseEnv();
    env.ACADEMIC_REFRESH_ALLOWED_HOSTS = value;
    assert.throws(
      () => loadAcademicRefreshMcpConfig(env),
      (error) => error instanceof AcademicRefreshMcpConfigurationError
        && error.code === "mcp_configuration_invalid",
    );
  }
});


test("allowed-host startup grammar rejects impossible dotted authorities", () => {
  for (const value of [".localhost", "localhost.", "foo..bar", "-foo.test", "foo-.test"]) {
    assert.throws(
      () => parseAllowedHosts(value),
      (error) => error instanceof AcademicRefreshMcpConfigurationError
        && error.code === "mcp_configuration_invalid",
    );
  }
  assert.deepEqual(parseAllowedHosts("foo.bar,localhost"), ["foo.bar", "localhost"]);
});
