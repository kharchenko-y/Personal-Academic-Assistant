import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as z from "zod/v4";

import { ACADEMIC_FRESHNESS_POLICY } from "../src/freshness.js";
import { openStore } from "../src/store.js";
import {
  ACADEMIC_REFRESH_MCP_ADAPTER_V3_VERSION as ACADEMIC_REFRESH_MCP_ADAPTER_VERSION,
  ACADEMIC_REFRESH_MCP_ANNOTATIONS,
  ACADEMIC_REFRESH_MCP_CONTENT_BOUNDARY,
  ACADEMIC_REFRESH_MCP_FAILURE_CODES,
  ACADEMIC_REFRESH_MCP_LIMITS,
  ACADEMIC_REFRESH_MCP_TOOL_NAME,
  ACADEMIC_REFRESH_MCP_WIRE_V3_VERSION as ACADEMIC_REFRESH_MCP_WIRE_VERSION,
  AcademicRefreshMcpContractError,
  buildAcademicWireObjectV3 as buildAcademicWireObject,
  buildAdapterFailureWireObjectV3 as buildAdapterFailureWireObject,
  buildRuntimeBoundary,
  toolResultFromPublicObjectV3 as toolResultFromPublicObject,
  validatePublicWireObjectV3 as validatePublicWireObject,
} from "../src/mcp/academic-refresh-contract.js";
import {
  AcademicRefreshMcpConfigurationError,
  loadAcademicRefreshMcpConfig,
  parseAllowedHosts,
  workerRuntimeConfig,
} from "../src/mcp/academic-refresh-config.js";
import {
  AcademicRefreshMcpBindingError,
  executeAcademicRefreshRuntimeV3 as executeAcademicRefreshRuntime,
  validateConfiguredBindings,
} from "../src/mcp/academic-refresh-runtime.js";
import {
  createAcademicRefreshHttpServer,
  createAcademicRefreshMcpApp,
  installBoundedJsonRpcResponseBuffer,
  installServerTerminalErrorHandler,
  runRequestWorker,
} from "../src/mcp/academic-refresh-server.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORE_ROOT = path.resolve(HERE, "..");
const MCP_ROOT = path.join(CORE_ROOT, "src", "mcp");
const NOW = 1_789_700_000;
const KEY = "R82-KEY-".padEnd(32, "k");
const MOODLE = "moodle.test";
const CALENDAR = "calendar.test";
const GMAIL = "gmail.0123456789abcdef01234567";
const FORBIDDEN_SENTINELS = Object.freeze([
  "R82_RAW_PROVIDER_SECRET",
  "R82_RAW_ERROR_SECRET",
  "R82_DB_PATH_SECRET",
  "R82_ACCOUNT_SECRET",
]);

const GATE_DISPOSITIONS = Object.freeze({
  G1: "preserve supported source-health state or expose incompatibility",
  G2: "partial-source independence",
  G3: "tool exposure is independent from provider invocation",
  G4: "evaluation time never advances source verification time",
  G5: "gmail remains health-only",
  G6: "zero, not-observed, omitted, withheld and failure stay distinct",
  G7: "omitted safety evidence is not absence",
  G8: "no ContextPack refill or alternate selector",
  G9: "read-only store to bounded materializer to same object to core",
  G10: "request-scoped snapshot and bounded lifecycle",
  G11: "visible bounded repeated failure",
  G12: "binding and store identity nonproof is explicit",
  G13: "read-current never becomes temporal no-changes",
  G14: "no adapter semantic dedup or fuzzy merge",
  G15: "public allowlist and secret leakage resistance",
  G16: "transport determinism without upstream selector overclaim",
  G17: "terminal classes remain visibly distinguishable",
});

test("[G8,G9,G15] production MCP import graph is provider-free and uses the corrected post-build chain", () => {
  const names = [
    "academic-refresh-contract.js",
    "academic-refresh-config.js",
    "academic-refresh-runtime.js",
    "academic-refresh-worker.js",
    "academic-refresh-server.js",
  ];
  const sources = Object.fromEntries(names.map((name) => [
    name,
    readFileSync(path.join(MCP_ROOT, name), "utf8"),
  ]));
  const imports = Object.values(sources)
    .flatMap((source) => source.match(/^import .*$/gm) || [])
    .join("\n");

  for (const forbidden of [
    /vu-moodle-connector/i,
    /\/cli\//,
    /["']\.\.\/store\.js["']/,
    /node:child_process/,
    /oauth/i,
    /provider-client/i,
    /buildLocalMorningShadowReadModel/,
    /context-pack/i,
    /morning-brief-reasoning-projection/i,
  ]) {
    assert.doesNotMatch(imports, forbidden);
  }

  const runtime = sources["academic-refresh-runtime.js"];
  assert.doesNotMatch(runtime, /getProjectionScope\s*\(/);
  const materializeAt = runtime.indexOf("buildBoundedLocalMorningShadowReadModel");
  const validateAt = runtime.indexOf("validateConfiguredBindings(model, config)");
  const coreAt = runtime.indexOf("buildCore({ morningShadowReadModel: model })");
  assert.ok(materializeAt >= 0);
  assert.ok(validateAt > materializeAt);
  assert.ok(coreAt > validateAt);

  const worker = sources["academic-refresh-worker.js"];
  assert.match(worker, /executeAcademicRefreshRuntime/);
  const server = sources["academic-refresh-server.js"];
  assert.match(server, /new Worker\(/);
  assert.match(server, /env:\s*\{\}/);
  assert.match(server, /worker\.terminate\(\)/);
  assert.doesNotMatch(server, /Promise\.race\s*\(/);
  assert.doesNotMatch(server, /read-only-store|morning-shadow-materialization|academic-refresh\.js/);
  assert.match(server, /maxToolResultUtf8Bytes/, "parent transport must enforce the complete JSON-RPC response byte bound");
  assert.match(server, /(?:res|socket)[\s\S]{0,300}\.destroy\(/, "absolute deadline must terminate stalled response delivery");
  assert.equal(Object.values(sources).some((source) => source.includes("WITHHELD_BY_CONTEXT_PACK")), false);
});

test("[G9] exact admitted materialized object reaches Academic Refresh and runtime performs no raw binding preflight", () => {
  const config = runtimeConfig();
  const model = bindingModel(config);
  const fakeStore = {
    closeCount: 0,
    getProjectionScope() { throw new Error("raw binding preflight is forbidden"); },
    close() { this.closeCount += 1; },
  };
  let materializerStore = null;
  let coreObject = null;
  const result = executeAcademicRefreshRuntime({
    config,
    nowUnix: NOW,
    dependencies: {
      openReadOnlyStore(dbPath) {
        assert.equal(dbPath, config.dbPath);
        return fakeStore;
      },
      buildBoundedLocalMorningShadowReadModel(args) {
        materializerStore = args.store;
        assert.strictEqual(args.store, fakeStore);
        assert.equal(args.moodleAccount, MOODLE);
        assert.equal(args.calendarAccount, null);
        assert.equal(args.gmailAccount, null);
        assert.equal(args.manualAccount, null);
        assert.equal(args.horizonDays, 14);
        return model;
      },
      buildAcademicRefreshV2({ morningShadowReadModel }) {
        coreObject = morningShadowReadModel;
        return { version: "academic-refresh-v2", outcome: "failed", failure: { code: "invalid_input" } };
      },
    },
  });

  assert.strictEqual(materializerStore, fakeStore);
  assert.strictEqual(coreObject, model);
  assert.equal(fakeStore.closeCount, 1);
  assert.equal(result.kind, "academic_refresh");
  assert.equal(result.academicRefresh.outcome, "failed");
});

test("[G1,G2,G3,G4,G5,G7,G13,G17] unavailable state survives MCP wire without compatibility or authority widening", () => {
  const config = runtimeConfig({ calendarMode: "bound", calendarAccount: CALENDAR });
  const model = bindingModel(config);
  const core = academicSuccessFixture({
    calendar: {
      status: "refresh_unavailable",
      refreshAttempted: false,
      refreshSucceeded: false,
      lastVerifiedAtUnix: NOW - 120,
      ageSeconds: 120,
      freshnessState: "fresh",
      coverageClaim: "calendar_world_state_bounded_scopes",
      limitations: ["current_refresh_unavailable"],
    },
  });
  let same = null;
  const result = executeAcademicRefreshRuntime({
    config,
    nowUnix: NOW,
    dependencies: {
      openReadOnlyStore: () => ({ close() {} }),
      buildBoundedLocalMorningShadowReadModel: () => model,
      buildAcademicRefreshV2({ morningShadowReadModel }) {
        same = morningShadowReadModel;
        return core;
      },
    },
  });

  assert.strictEqual(same, model);
  assert.equal(result.kind, "academic_refresh");
  assert.deepEqual(
    result.runtimeBoundary.sourceBindings.map(({ sourceId, representation }) => ({ sourceId, representation })),
    [
      { sourceId: "moodle", representation: "represented" },
      { sourceId: "calendar", representation: "represented" },
      { sourceId: "gmail", representation: "disabled" },
    ],
  );
  const calendar = result.academicRefresh.sources.find((source) => source.sourceId === "calendar");
  assert.deepEqual(
    {
      status: calendar.status,
      refreshAttempted: calendar.refreshAttempted,
      refreshSucceeded: calendar.refreshSucceeded,
      lastVerifiedAtUnix: calendar.lastVerifiedAtUnix,
    },
    {
      status: "refresh_unavailable",
      refreshAttempted: false,
      refreshSucceeded: false,
      lastVerifiedAtUnix: NOW - 120,
    },
  );

  const compatibility = result.academicRefresh.sourceHealthCompatibility.sources
    .find((source) => source.sourceId === "calendar");
  assert.deepEqual(compatibility.academicRefreshV1, { state: "compatible", reasonCodes: [] });
  assert.deepEqual(compatibility.morningBriefSourceHealthAdapterV1, {
    state: "incompatible",
    reasonCodes: ["refresh_unavailable_not_attempted"],
  });
  assert.deepEqual(compatibility.morningBriefReasoningProjectionV1, {
    state: "incompatible",
    reasonCodes: [
      "upstream_diagnostics_incompatible",
      "source_status_not_admitted",
      "source_limitation_not_admitted",
    ],
  });

  assert.equal(result.academicRefresh.readSemantics.mode, "read_current_admitted_state");
  assert.equal(result.academicRefresh.readSemantics.providerAcquisitionPerformed, false);
  assert.equal(result.academicRefresh.readSemantics.temporalDeltaComputed, false);
  assert.equal(result.academicRefresh.readSemantics.noChangesClaimAllowed, false);
  assert.equal(result.academicRefresh.coverage.semanticAcademicCoverage, "not_proven");
  assert.equal(result.academicRefresh.coverage.gmailSemanticCoverage, "not_proven");
  assert.equal(result.academicRefresh.coverage.gmailForwardingTeamsCoverage, "not_proven");
  assert.equal(result.academicRefresh.coverage.globalAbsenceClaimAllowed, false);
  assert.deepEqual(result.contentBoundary, ACADEMIC_REFRESH_MCP_CONTENT_BOUNDARY);
  assert.equal(result.contentBoundary.providerDerivedInstructionAuthority, "none");
  assert.deepEqual(result.academicRefresh.currentAdmittedState.gmail, {
    mode: "health_only",
    semanticContentAvailable: false,
    semanticRecognitionAuthorized: false,
    semanticItems: [],
  });
  assert.deepEqual(
    result.academicRefresh.safetyContext.omittedEvidence,
    [
      { family: "morning.conflicts", state: "not_included_not_absent" },
      { family: "morning.limitations", state: "not_included_not_absent" },
      { family: "morning.cross_source_academic", state: "not_included_not_absent" },
      { family: "morning.manual_commitments", state: "not_included_not_absent" },
    ],
  );
  assert.equal(result.academicRefresh.safetyContext.contextPackSelectionPerformed, false);
  assert.equal(result.academicRefresh.safetyContext.contextPackAuthorityWidened, false);
  assert.equal(result.academicRefresh.safetyContext.contextPackWithheldPayloadReintroduced, false);
});

test("[G12,G15] startup config is explicit, finite, non-secret and does not repair ambiguous bindings", () => {
  const env = configEnv();
  const config = loadAcademicRefreshMcpConfig(env);
  assert.equal(config.calendarMode, "disabled");
  assert.equal(config.calendarAccount, null);
  assert.equal(config.gmailMode, "disabled");
  assert.equal(config.gmailAccount, null);
  assert.equal(config.horizonDays, 14);
  assert.deepEqual(Object.keys(workerRuntimeConfig(config)).sort(), [
    "bindingSetId", "calendarAccount", "calendarMode", "dbPath", "gmailAccount", "gmailMode",
    "horizonDays", "instanceId", "moodleAccount", "publicationRoot", "readSource", "runningSha", "storeRole",
  ]);
  // #181: the default read source is the live World State; a publication root is never implied.
  assert.equal(config.readSource, "live_world_state");
  assert.equal(config.publicationRoot, null);
  assert.equal(workerRuntimeConfig(config).readSource, "live_world_state");

  for (const patch of [
    { ACADEMIC_REFRESH_CALENDAR_MODE: undefined },
    { ACADEMIC_REFRESH_GMAIL_MODE: undefined },
    { ACADEMIC_REFRESH_CALENDAR_MODE: "disabled", ACADEMIC_REFRESH_CALENDAR_ACCOUNT: CALENDAR },
    { ACADEMIC_REFRESH_GMAIL_MODE: "disabled", ACADEMIC_REFRESH_GMAIL_ACCOUNT: GMAIL },
    { ACADEMIC_REFRESH_GMAIL_MODE: "bound", ACADEMIC_REFRESH_GMAIL_ACCOUNT: undefined, GMAIL_READONLY_CONNECTION_ID: GMAIL },
    { ACADEMIC_REFRESH_CALENDAR_MODE: "bound", ACADEMIC_REFRESH_CALENDAR_ACCOUNT: undefined, GOOGLE_CALENDAR_CONNECTION_ID: CALENDAR },
  ]) {
    assert.throws(
      () => loadAcademicRefreshMcpConfig({ ...env, ...patch }),
      AcademicRefreshMcpConfigurationError,
    );
  }

  assert.throws(
    () => loadAcademicRefreshMcpConfig({ ...env, JARVIS_ALLOW_NETWORK: "true" }),
    (error) => error.code === "network_mode_invalid",
  );
  assert.throws(
    () => loadAcademicRefreshMcpConfig({ ...env, JARVIS_ALLOW_WRITES: "true" }),
    (error) => error.code === "write_authority_invalid",
  );
  assert.throws(
    () => loadAcademicRefreshMcpConfig({ ...env, VU_MOODLE_TOKEN: FORBIDDEN_SENTINELS[0] }),
    (error) => error.code === "provider_credentials_present" && !String(error).includes(FORBIDDEN_SENTINELS[0]),
  );
  assert.throws(
    () => loadAcademicRefreshMcpConfig({ ...env, VU_MOODLE_TOKEN: "" }),
    (error) => error.code === "provider_credentials_present",
    "defined-empty provider credential keys are forbidden by authoritative #80 ratification",
  );

  assert.deepEqual(parseAllowedHosts("localhost,example.test"), ["localhost", "example.test"]);
  assert.throws(
    () => parseAllowedHosts("LOCALHOST"),
    AcademicRefreshMcpConfigurationError,
    "frozen #80 host domain is lowercase exact hostnames; uppercase config must not be silently normalized",
  );
  for (const impossibleHost of [".localhost", "localhost.", "foo..bar"]) {
    assert.throws(
      () => parseAllowedHosts(impossibleHost),
      AcademicRefreshMcpConfigurationError,
      `startup Host grammar must reject request-unreachable authority: ${impossibleHost}`,
    );
  }
});

test("[G12] public runtimeBoundary exposes nonproof instead of raw identity claims", () => {
  const disabled = buildRuntimeBoundary(runtimeConfig());
  assert.deepEqual(disabled, {
    readMode: "read_current_admitted_state",
    storeRoleConfigured: "test",
    storeRoleAttestation: "not_proven",
    databaseOriginAttestation: "not_proven",
    sourceBindings: [
      {
        sourceId: "moodle", mode: "bound", representation: "not_evaluated",
        identityAttestation: "configured_not_proven",
        currentCredentialCorrespondence: "not_applicable",
        providerMailboxIdentity: "not_applicable",
      },
      {
        sourceId: "calendar", mode: "disabled", representation: "disabled",
        identityAttestation: "not_applicable",
        currentCredentialCorrespondence: "not_applicable",
        providerMailboxIdentity: "not_applicable",
      },
      {
        sourceId: "gmail", mode: "disabled", representation: "disabled",
        identityAttestation: "not_applicable",
        currentCredentialCorrespondence: "not_applicable",
        providerMailboxIdentity: "not_applicable",
      },
    ],
  });

  const bound = buildRuntimeBoundary(runtimeConfig({
    calendarMode: "bound", calendarAccount: CALENDAR,
    gmailMode: "bound", gmailAccount: GMAIL,
  }));
  const gmail = bound.sourceBindings.find((entry) => entry.sourceId === "gmail");
  assert.equal(gmail.representation, "not_evaluated");
  assert.equal(gmail.currentCredentialCorrespondence, "not_proven");
  assert.equal(gmail.providerMailboxIdentity, "not_proven");
  assert.equal(JSON.stringify(bound).includes(MOODLE), false);
  assert.equal(JSON.stringify(bound).includes(CALENDAR), false);
  assert.equal(JSON.stringify(bound).includes(GMAIL), false);
});

test("[G6,G7,G10,G17] real read-only runtime preserves bounded zero and closes the request snapshot without DB mutation", () => {
  withWorldState(({ dbPath }) => {
    seedProjection(dbPath, { sourceType: "vu_moodle", sourceAccount: MOODLE, scope: "active_courses" });
    const before = durableStateFingerprint(dbPath);
    const result = executeAcademicRefreshRuntime({
      config: runtimeConfig({ dbPath }),
      nowUnix: Math.floor(Date.now() / 1000),
    });
    const after = durableStateFingerprint(dbPath);

    assert.deepEqual(after, before);
    assert.equal(result.kind, "academic_refresh");
    assert.equal(result.academicRefresh.outcome, "success");
    assert.deepEqual(
      result.runtimeBoundary.sourceBindings.map(({ sourceId, representation }) => ({ sourceId, representation })),
      [
        { sourceId: "moodle", representation: "represented" },
        { sourceId: "calendar", representation: "disabled" },
        { sourceId: "gmail", representation: "disabled" },
      ],
    );
    assert.equal(result.academicRefresh.currentAdmittedState.moodle.urgentItems.total, 0);
    assert.equal(result.academicRefresh.currentAdmittedState.moodle.urgentItems.retained, 0);
    assert.equal(result.academicRefresh.currentAdmittedState.moodle.urgentItems.truncated, false);
    assert.equal(result.academicRefresh.sources.find((source) => source.sourceId === "calendar").status, "not_connected");
    assert.equal(result.academicRefresh.sources.find((source) => source.sourceId === "gmail").status, "not_connected");
    assert.ok(result.academicRefresh.safetyContext.omittedEvidence
      .every((entry) => entry.state === "not_included_not_absent"));
  });
});

test("[G4,G10,G13] a second runtime request sees separately committed state and never advances lastVerifiedAt", () => {
  withWorldState(({ dbPath }) => {
    const updatedAt = new Date((Math.floor(Date.now() / 1000) - 60) * 1000).toISOString();
    seedProjection(dbPath, {
      sourceType: "vu_moodle", sourceAccount: MOODLE, scope: "active_courses", updatedAt,
    });
    const first = executeAcademicRefreshRuntime({
      config: runtimeConfig({ dbPath }),
      nowUnix: Math.floor(Date.now() / 1000),
    });
    const firstMoodle = first.academicRefresh.sources.find((source) => source.sourceId === "moodle");

    updateProjectionStatus(dbPath, {
      sourceType: "vu_moodle", sourceAccount: MOODLE, scope: "active_courses", status: "stale",
    });
    const second = executeAcademicRefreshRuntime({
      config: runtimeConfig({ dbPath }),
      nowUnix: Math.floor(Date.now() / 1000) + 1,
    });
    const secondMoodle = second.academicRefresh.sources.find((source) => source.sourceId === "moodle");

    assert.equal(secondMoodle.status, "stale_verified");
    assert.equal(secondMoodle.lastVerifiedAtUnix, firstMoodle.lastVerifiedAtUnix);
    assert.equal(second.academicRefresh.readSemantics.checkpointComparisonPerformed, false);
    assert.equal(second.academicRefresh.readSemantics.temporalDeltaComputed, false);
    assert.equal(second.academicRefresh.readSemantics.noChangesClaimAllowed, false);
  });
});

test("[G5,G15] bound Gmail remains health-only and hostile stored semantic text never enters public wire", () => {
  withWorldState(({ dbPath }) => {
    seedProjection(dbPath, { sourceType: "vu_moodle", sourceAccount: MOODLE, scope: "active_courses" });
    seedProjection(dbPath, { sourceType: "gmail", sourceAccount: GMAIL, scope: "academic_mail_receipts" });
    seedCurrentEntity(dbPath, {
      sourceType: "gmail",
      sourceAccount: GMAIL,
      scope: "academic_mail_receipts",
      entityType: "gmail_delivery_receipt",
      entityKey: "hostile-receipt",
      payload: {
        providerMessageId: "hostile",
        subject: "R82_GMAIL_SEMANTIC_SENTINEL",
        body: "R82_RAW_PROVIDER_SECRET",
      },
    });

    const result = executeAcademicRefreshRuntime({
      config: runtimeConfig({
        dbPath,
        gmailMode: "bound",
        gmailAccount: GMAIL,
      }),
      nowUnix: Math.floor(Date.now() / 1000),
    });
    assert.equal(result.kind, "academic_refresh");
    assert.deepEqual(result.academicRefresh.currentAdmittedState.gmail, {
      mode: "health_only",
      semanticContentAvailable: false,
      semanticRecognitionAuthorized: false,
      semanticItems: [],
    });
    assert.equal(result.contentBoundary.providerDerivedInstructionAuthority, "none");
    const encoded = JSON.stringify(result);
    assert.equal(encoded.includes("R82_GMAIL_SEMANTIC_SENTINEL"), false);
    assert.equal(encoded.includes("R82_RAW_PROVIDER_SECRET"), false);
    assert.equal(encoded.includes(GMAIL), false);
  });
});

test("[G12] missing/unrepresented/mismatched binding fails closed and never selects another account", () => {
  const config = runtimeConfig();
  assert.throws(
    () => validateConfiguredBindings(bindingModel(config, { moodleAccount: "other.account" }), config),
    (error) => error instanceof AcademicRefreshMcpBindingError && error.code === "source_binding_mismatch",
  );
  assert.throws(
    () => validateConfiguredBindings(bindingModel(config, { moodleProjectionStatus: "uninitialized" }), config),
    (error) => error instanceof AcademicRefreshMcpBindingError && error.code === "source_binding_uninitialized",
  );

  withWorldState(({ dbPath }) => {
    seedProjection(dbPath, {
      sourceType: "vu_moodle",
      sourceAccount: "other.account",
      scope: "active_courses",
    });
    const result = executeAcademicRefreshRuntime({
      config: runtimeConfig({ dbPath }),
      nowUnix: Math.floor(Date.now() / 1000),
    });
    assert.equal(result.kind, "adapter_failure");
    assert.deepEqual(result.failure, {
      stage: "binding",
      code: "source_binding_uninitialized",
      domainCode: null,
    });
    assert.deepEqual(
      result.runtimeBoundary.sourceBindings.map(({ sourceId, representation }) => ({ sourceId, representation })),
      [
        { sourceId: "moodle", representation: "unrepresented" },
        { sourceId: "calendar", representation: "disabled" },
        { sourceId: "gmail", representation: "disabled" },
      ],
    );
  });
});

test("[G6,G11,G15,G17] database failure is a bounded terminal class and structured/text forms cannot leak raw details", () => {
  withWorldState(({ dbPath }) => {
    const db = new DatabaseSync(dbPath);
    try { db.exec("PRAGMA user_version = 2"); } finally { db.close(); }

    const result = executeAcademicRefreshRuntime({
      config: runtimeConfig({ dbPath }),
      nowUnix: NOW,
    });
    assert.equal(result.kind, "adapter_failure");
    assert.deepEqual(result.failure, {
      stage: "database",
      code: "database_schema_invalid",
      domainCode: "database_schema_invalid",
    });
    assert.equal(
      result.runtimeBoundary.sourceBindings.find((source) => source.sourceId === "moodle").representation,
      "not_evaluated",
    );

    const tool = toolResultFromPublicObject(result);
    assert.equal(tool.isError, true);
    assert.deepEqual(JSON.parse(tool.content[0].text), tool.structuredContent);
    const encoded = JSON.stringify(tool);
    assert.equal(encoded.includes(dbPath), false);
    for (const sentinel of FORBIDDEN_SENTINELS) assert.equal(encoded.includes(sentinel), false);
  });
});

test("[G15] public wire is exact-key allowlisted and text is compact JSON of the same validated object", () => {
  const publicObject = buildAcademicWireObject({
    academicRefresh: academicSuccessFixture(),
    runtimeBoundary: buildRuntimeBoundary(runtimeConfig(), { representations: { moodle: "represented" } }),
  });
  const validated = validatePublicWireObject(publicObject);
  assert.deepEqual(Object.keys(validated), [
    "version", "kind", "contentBoundary", "runtimeBoundary", "academicRefresh", "gmailContentAssessment",
  ]);
  assert.deepEqual(validated.gmailContentAssessment, {
    sourceId: "gmail", mode: "health_only", window: "latest_completed_enumeration", assessment: "not_applicable",
    limitedMessages: null, semanticCoverage: "not_proven", absenceClaimAllowed: false,
  });
  assert.deepEqual(Object.keys(validated.academicRefresh), [
    "version", "outcome", "generatedAtUnix", "readSemantics", "sourceSnapshot", "coverage",
    "sourceHealthCompatibility", "sources", "currentAdmittedState", "safetyContext", "warnings",
  ]);
  const tool = toolResultFromPublicObject(validated);
  assert.equal(tool.isError, false);
  assert.deepEqual(JSON.parse(tool.content[0].text), tool.structuredContent);
  assert.equal(tool.content[0].text, JSON.stringify(tool.structuredContent));
  assert.ok(Buffer.byteLength(JSON.stringify(tool), "utf8") <= ACADEMIC_REFRESH_MCP_LIMITS.maxToolResultUtf8Bytes);

  const withExtra = structuredClone(academicSuccessFixture());
  withExtra.rawSecret = FORBIDDEN_SENTINELS[0];
  assert.throws(
    () => buildAcademicWireObject({
      academicRefresh: withExtra,
      runtimeBoundary: buildRuntimeBoundary(runtimeConfig(), { representations: { moodle: "represented" } }),
    }),
    AcademicRefreshMcpContractError,
  );

  const gmailExtra = structuredClone(academicSuccessFixture());
  gmailExtra.currentAdmittedState.gmail.subject = "R82_GMAIL_SEMANTIC_SENTINEL";
  assert.throws(
    () => buildAcademicWireObject({
      academicRefresh: gmailExtra,
      runtimeBoundary: buildRuntimeBoundary(runtimeConfig(), { representations: { moodle: "represented" } }),
    }),
    AcademicRefreshMcpContractError,
  );
});

test("[G3,G10,G15,G17] HTTP boundary enforces host/auth/body/method/concurrency and a pre-body absolute deadline", async (t) => {
  const config = serverConfig();
  const publicObject = buildAcademicWireObject({
    academicRefresh: academicSuccessFixture(),
    runtimeBoundary: buildRuntimeBoundary(config, { representations: { moodle: "represented" } }),
  });
  const logs = [];
  const app = createAcademicRefreshMcpApp({
    config,
    workerRunner: async () => publicObject,
    logger: () => {},
  });
  const server = createAcademicRefreshHttpServer(app);
  server.listen(0, "127.0.0.1");
  t.after(() => closeServer(server));
  await onceListening(server);
  const port = server.address().port;

  const health = await request({ port, method: "GET", pathname: "/healthz" });
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, {
    ok: true,
    service: "jarvis-academic-refresh",
    version: ACADEMIC_REFRESH_MCP_ADAPTER_VERSION,
  });
  assert.equal(JSON.stringify(health.json).includes("ready"), false);
  assert.equal(JSON.stringify(health.json).includes(config.dbPath), false);

  const badHost = await request({
    port, method: "GET", pathname: "/healthz", headers: { Host: "evil.example" },
  });
  assert.equal(badHost.status, 403);
  assert.equal(badHost.json.error.data.failureCode, "host_not_allowed");

  const noAuth = await request({
    port, method: "POST", pathname: "/mcp",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.json.error.data.failureCode, "authentication_required");

  const getMcp = await request({
    port, method: "GET", pathname: "/mcp",
    headers: { Authorization: `Bearer ${KEY}` },
  });
  assert.equal(getMcp.status, 405);
  assert.equal(getMcp.json.error.data.failureCode, "method_not_allowed");

  const exactBody = "{}" + " ".repeat(ACADEMIC_REFRESH_MCP_LIMITS.maxRequestBodyUtf8Bytes - 2);
  const atLimit = await request({
    port, method: "POST", pathname: "/mcp",
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
    },
    body: exactBody,
  });
  assert.notEqual(atLimit.status, 413);

  const overBody = exactBody + " ";
  const overLimit = await request({
    port, method: "POST", pathname: "/mcp",
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
    },
    body: overBody,
  });
  assert.equal(overLimit.status, 413);
  assert.equal(overLimit.json.error.data.failureCode, "request_body_too_large");

  const held = await Promise.all(Array.from({ length: ACADEMIC_REFRESH_MCP_LIMITS.maxActiveRequests }, () =>
    openHeldBodyRequest(port)));
  const fifth = await request({
    port, method: "POST", pathname: "/mcp",
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(fifth.status, 429);
  assert.equal(fifth.json.error.data.failureCode, "concurrency_limit_exceeded");
  for (const heldRequest of held) heldRequest.destroy();

  let clockCalls = 0;
  const deadlineApp = createAcademicRefreshMcpApp({
    config,
    workerRunner: async () => publicObject,
    nowMs: () => (clockCalls++ === 0 ? 0 : ACADEMIC_REFRESH_MCP_LIMITS.requestDeadlineMs + 1),
    logger: () => {},
  });
  const deadlineServer = createAcademicRefreshHttpServer(deadlineApp);
  deadlineServer.listen(0, "127.0.0.1");
  t.after(() => closeServer(deadlineServer));
  await onceListening(deadlineServer);
  const deadlinePort = deadlineServer.address().port;
  const deadline = await request({
    port: deadlinePort,
    method: "POST",
    pathname: "/mcp",
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(deadline.status, 504);
  assert.equal(deadline.json.error.data.failureCode, "request_deadline_exceeded");

  const logsEncoded = JSON.stringify(logs);
  assert.equal(logsEncoded.includes(KEY), false);
  assert.equal(logsEncoded.includes(config.dbPath), false);
  assert.equal(logsEncoded.includes(MOODLE), false);
});


test("[G12] pre-evidence, uninitialized and successful runtimeBoundary representations are truthful", () => {
  const config = runtimeConfig();
  assert.equal(
    buildRuntimeBoundary(config).sourceBindings.find((source) => source.sourceId === "moodle").representation,
    "not_evaluated",
  );

  const uninitializedModel = bindingModel(config, { moodleProjectionStatus: "uninitialized" });
  const bindingFailure = executeAcademicRefreshRuntime({
    config,
    nowUnix: NOW,
    dependencies: {
      openReadOnlyStore: () => ({ close() {} }),
      buildBoundedLocalMorningShadowReadModel: () => uninitializedModel,
      buildAcademicRefreshV2: () => assert.fail("core must not run after binding failure"),
    },
  });
  assert.equal(bindingFailure.kind, "adapter_failure");
  assert.equal(bindingFailure.failure.code, "source_binding_uninitialized");
  assert.equal(
    bindingFailure.runtimeBoundary.sourceBindings.find((source) => source.sourceId === "moodle").representation,
    "unrepresented",
  );

  const admittedModel = bindingModel(config);
  const success = executeAcademicRefreshRuntime({
    config,
    nowUnix: NOW,
    dependencies: {
      openReadOnlyStore: () => ({ close() {} }),
      buildBoundedLocalMorningShadowReadModel: () => admittedModel,
      buildAcademicRefreshV2: () => academicSuccessFixture(),
    },
  });
  assert.equal(success.kind, "academic_refresh");
  assert.equal(
    success.runtimeBoundary.sourceBindings.find((source) => source.sourceId === "moodle").representation,
    "represented",
  );
});

test("[G11,G15,G17] read-only store close failure cannot be presented as successful current read", () => {
  const closeSecret = "R82_CLOSE_SECRET";
  const config = runtimeConfig();
  const result = executeAcademicRefreshRuntime({
    config,
    nowUnix: NOW,
    dependencies: {
      openReadOnlyStore: () => ({
        close() { throw new Error(closeSecret); },
      }),
      buildBoundedLocalMorningShadowReadModel: () => bindingModel(config),
      buildAcademicRefreshV2: () => academicSuccessFixture(),
    },
  });
  assert.equal(result.kind, "adapter_failure");
  assert.ok(ACADEMIC_REFRESH_MCP_FAILURE_CODES.includes(result.failure.code));
  assert.equal(JSON.stringify(result).includes(closeSecret), false);
});

test("[G10,G15,G17] authoritative transport gates use dedicated finite codes before tool execution", async (t) => {
  const config = serverConfig();
  let workerCalls = 0;
  const publicObject = buildAcademicWireObject({
    academicRefresh: academicSuccessFixture(),
    runtimeBoundary: buildRuntimeBoundary(config, { representations: { moodle: "represented" } }),
  });
  const app = createAcademicRefreshMcpApp({
    config,
    workerRunner: async () => {
      workerCalls += 1;
      return publicObject;
    },
    logger: () => {},
  });
  const server = createAcademicRefreshHttpServer(app);
  server.listen(0, "127.0.0.1");
  t.after(() => closeServer(server));
  await onceListening(server);
  const port = server.address().port;

  for (const witness of [
    {
      name: "origin",
      headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", Origin: "https://evil.invalid" },
      body: mcpListBody(),
      code: "origin_not_allowed",
    },
    {
      name: "encoding",
      headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", "Content-Encoding": "gzip" },
      body: mcpListBody(),
      code: "content_encoding_not_allowed",
    },
    {
      name: "media",
      headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "text/plain" },
      body: mcpListBody(),
      code: "unsupported_media_type",
    },
  ]) {
    const response = await request({ port, method: "POST", pathname: "/mcp", headers: witness.headers, body: witness.body });
    assert.ok(response.status >= 400, witness.name);
    assert.equal(response.json?.error?.data?.failureCode, witness.code, witness.name);
  }

  const batch = await request({
    port,
    method: "POST",
    pathname: "/mcp",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }]),
  });
  assert.ok(batch.status >= 400);
  assert.equal(batch.json?.error?.data?.failureCode, "request_structure_invalid");

  const deep = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
  let cursor = deep.params;
  for (let index = 0; index < 33; index += 1) {
    cursor.next = {};
    cursor = cursor.next;
  }
  const structural = await request({
    port,
    method: "POST",
    pathname: "/mcp",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(deep),
  });
  assert.ok(structural.status >= 400);
  assert.equal(structural.json?.error?.data?.failureCode, "request_structure_invalid");
  assert.equal(workerCalls, 0);
});

test("[G12,G15] raw Host grammar and header-count bounds fail closed without URL normalization", async (t) => {
  const config = serverConfig();
  const app = createAcademicRefreshMcpApp({
    config,
    workerRunner: async () => assert.fail("worker unreachable"),
    logger: () => {},
  });
  const server = createAcademicRefreshHttpServer(app);
  server.listen(0, "127.0.0.1");
  t.after(() => closeServer(server));
  await onceListening(server);
  const port = server.address().port;

  const malformedHost = await request({
    port,
    method: "GET",
    pathname: "/healthz",
    headers: { Host: "127.0.0.1?normalized-away=true" },
  });
  assert.equal(malformedHost.status, 403);
  assert.equal(malformedHost.json?.error?.data?.failureCode, "host_not_allowed");

  const headers = {
    Authorization: `Bearer ${KEY}`,
    "Content-Type": "application/json",
  };
  for (let index = 0; index < 65; index += 1) headers[`X-R82-${index}`] = "x";
  const tooMany = await request({
    port,
    method: "POST",
    pathname: "/mcp",
    headers,
    body: mcpListBody(),
  });
  assert.ok(tooMany.status >= 400);
  assert.equal(tooMany.json?.error?.data?.failureCode, "request_headers_too_large");

  const duplicate = await rawHttpRequest(port, [
    "POST /mcp HTTP/1.1",
    "Host: 127.0.0.1",
    `Authorization: Bearer ${KEY}`,
    `Authorization: Bearer ${KEY}`,
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(mcpListBody(), "utf8")}`,
    "Connection: close",
    "",
    mcpListBody(),
  ]);
  assert.ok(duplicate.status >= 400);
  assert.equal(duplicate.text.includes(KEY), false);
});

test("[G3,G10,G15,G17] real Node parser exposes the complete 65-header authority set before Worker admission", async (t) => {
  const config = serverConfig();
  let workerCalls = 0;
  const publicObject = buildAcademicWireObject({
    academicRefresh: academicSuccessFixture(),
    runtimeBoundary: buildRuntimeBoundary(config, { representations: { moodle: "represented" } }),
  });
  const app = createAcademicRefreshMcpApp({
    config,
    workerRunner: async () => {
      workerCalls += 1;
      return publicObject;
    },
    logger: () => {},
  });
  const server = createAcademicRefreshHttpServer(app);
  server.listen(0, "127.0.0.1");
  t.after(() => closeServer(server));
  await onceListening(server);
  const port = server.address().port;
  const body = mcpCallBody(643);

  const first64 = [
    ...Array.from({ length: 57 }, (_, index) => `X-R82-Prefix-${index}: x`),
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(body, "utf8")}`,
    "Accept: application/json, text/event-stream",
    "MCP-Protocol-Version: 2025-06-18",
    "Connection: close",
    "Host: 127.0.0.1",
    `Authorization: Bearer ${KEY}`,
  ];
  assert.equal(first64.length, 64);

  const sixtyFive = await rawHttpRequest(port, [
    "POST /mcp HTTP/1.1",
    ...first64,
    "X-R82-Header-65: x",
    "",
    body,
  ]);
  assert.equal(sixtyFive.status, 431);
  assert.match(sixtyFive.text, /"failureCode":"request_headers_too_large"/);
  assert.equal(workerCalls, 0, "header #65 must remain visible to userland admission");

  const duplicateAfterCutoff = await rawHttpRequest(port, [
    "POST /mcp HTTP/1.1",
    ...first64,
    "Authorization: Bearer R82_RAW_PROVIDER_SECRET",
    "",
    body,
  ]);
  assert.equal(duplicateAfterCutoff.status, 431);
  assert.match(duplicateAfterCutoff.text, /"failureCode":"request_headers_too_large"/);
  assert.equal(workerCalls, 0, "sensitive duplicate after header #64 must remain visible");
  assert.equal(duplicateAfterCutoff.text.includes("R82_RAW_PROVIDER_SECRET"), false);

  const exact64 = await rawHttpRequest(port, [
    "POST /mcp HTTP/1.1",
    ...first64,
    "",
    body,
  ]);
  assert.equal(exact64.status, 200);
  assert.equal(workerCalls, 1, "late Host/Authorization at #63/#64 must remain authoritative");
  assert.match(exact64.text, /"configured_not_proven"/);
});

test("[G3,G10,G15,G17] real Node parser bounds incomplete headers with production policy <=15s and no Worker reachability", async (t) => {
  const config = serverConfig();
  let workerCalls = 0;
  const app = createAcademicRefreshMcpApp({
    config,
    workerRunner: async () => {
      workerCalls += 1;
      return buildAcademicWireObject({
        academicRefresh: academicSuccessFixture(),
        runtimeBoundary: buildRuntimeBoundary(config, { representations: { moodle: "represented" } }),
      });
    },
    logger: () => {},
  });

  const productionServer = createAcademicRefreshHttpServer(app);
  assert.ok(productionServer.headersTimeout > 0
    && productionServer.headersTimeout <= ACADEMIC_REFRESH_MCP_LIMITS.requestDeadlineMs);
  assert.ok(productionServer.requestTimeout > 0
    && productionServer.requestTimeout <= ACADEMIC_REFRESH_MCP_LIMITS.requestDeadlineMs);
  assert.ok(productionServer.connectionsCheckingInterval > 0
    && productionServer.connectionsCheckingInterval <= ACADEMIC_REFRESH_MCP_LIMITS.requestDeadlineMs);

  const server = createAcademicRefreshHttpServer(app, {
    headersTimeoutMs: 250,
    requestTimeoutMs: 250,
    connectionsCheckingIntervalMs: 25,
  });
  server.listen(0, "127.0.0.1");
  t.after(() => closeServer(server));
  await onceListening(server);

  const startedAtMs = Date.now();
  const response = await rawIncompleteHeaderRequest(server.address().port, [
    "POST /mcp HTTP/1.1",
    "Host: 127.0.0.1",
    `Authorization: Bearer ${KEY}`,
    "Content-Type: application/json",
    "X-R82-Stalled: partial",
  ].join("\r\n"));
  const elapsedMs = Date.now() - startedAtMs;

  assert.ok(elapsedMs < 3_000, `incomplete-header parser path remained open for ${elapsedMs} ms`);
  assert.equal(response.status, 408);
  assert.equal(workerCalls, 0);
  for (const sentinel of [KEY, config.dbPath, MOODLE]) {
    assert.equal(response.text.includes(sentinel), false);
  }
});

test("[G10,G15] production parser cadence is exactly 14_000 / 14_000 / 1_000 without wall-clock overclaim", () => {
  const config = serverConfig();
  const app = createAcademicRefreshMcpApp({
    config,
    workerRunner: async () => assert.fail("worker unreachable"),
    logger: () => {},
  });
  const server = createAcademicRefreshHttpServer(app);

  assert.deepEqual({
    headers: ACADEMIC_REFRESH_MCP_LIMITS.parserHeadersTimeoutMs,
    request: ACADEMIC_REFRESH_MCP_LIMITS.parserRequestTimeoutMs,
    checking: ACADEMIC_REFRESH_MCP_LIMITS.parserConnectionsCheckingIntervalMs,
  }, {
    headers: 14_000,
    request: 14_000,
    checking: 1_000,
  });
  assert.deepEqual({
    headers: server.headersTimeout,
    request: server.requestTimeout,
    checking: server.connectionsCheckingInterval,
  }, {
    headers: 14_000,
    request: 14_000,
    checking: 1_000,
  });
});

test("[G3,G10,G15,G17] real Expect 100-continue terminates before application admission without interim 100", async (t) => {
  const config = serverConfig();
  let workerCalls = 0;
  const app = createAcademicRefreshMcpApp({
    config,
    workerRunner: async () => {
      workerCalls += 1;
      return buildAcademicWireObject({
        academicRefresh: academicSuccessFixture(),
        runtimeBoundary: buildRuntimeBoundary(config, { representations: { moodle: "represented" } }),
      });
    },
    logger: () => {},
  });
  const server = createAcademicRefreshHttpServer(app);
  server.listen(0, "127.0.0.1");
  t.after(() => closeServer(server));
  await onceListening(server);

  const body = mcpCallBody(704);
  const response = await rawHttpRequest(server.address().port, [
    "POST /mcp HTTP/1.1",
    "Host: 127.0.0.1",
    `Authorization: Bearer ${KEY}`,
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(body, "utf8")}`,
    "Expect: 100-continue",
    "Connection: close",
    "",
    body,
  ]);

  assert.equal(response.status, 417);
  assert.equal(response.text.includes("HTTP/1.1 100"), false);
  assert.equal(response.text.includes("100 Continue"), false);
  assert.equal(workerCalls, 0, "Expect handling must terminate before the Worker/database boundary");
  for (const sentinel of [KEY, config.dbPath, MOODLE]) {
    assert.equal(response.text.includes(sentinel), false);
  }
});

test("[G10,G15,G17] staged writeHeader and informational methods cannot bypass bounded commitment", () => {
  const harness = independentStagedResponseHarness();
  let queuedCommit = null;
  installBoundedJsonRpcResponseBuffer(harness.res, {
    commitScheduler(fn) { queuedCommit = fn; },
  });

  harness.res.writeHead(201, { "X-R82-Head": "staged" });
  harness.res.writeHeader(202, { "X-R82-Alias": "staged" });
  harness.res.flushHeaders();
  harness.res.writeContinue();
  harness.res.writeProcessing();
  harness.res.writeEarlyHints({ link: "</r82.css>; rel=preload; as=style" });
  harness.res.write("accepted");
  harness.res.end("-body");

  assert.equal(harness.events.length, 0, "no underlying response method may commit while staged");
  assert.equal(harness.res.headersSent, false);
  assert.equal(harness.headers.get("x-r82-head"), "staged");
  assert.equal(harness.headers.get("x-r82-alias"), "staged");
  assert.equal(typeof queuedCommit, "function");

  queuedCommit();

  assert.equal(harness.res.statusCode, 202);
  assert.deepEqual(harness.events.map((event) => event.type), ["write", "end"]);
  assert.equal(Buffer.concat(harness.events
    .filter((event) => event.chunk)
    .map((event) => event.chunk)).toString("utf8"), "accepted-body");
  for (const bypass of [
    "writeHead", "writeHeader", "flushHeaders", "writeContinue", "writeProcessing", "writeEarlyHints",
  ]) {
    assert.equal(harness.events.some((event) => event.type === bypass), false, `${bypass} bypassed staging`);
  }
});

test("[G10,G15,G17] staged destroy(error) emits sanitized fallback without partial output or false success", () => {
  const harness = independentStagedResponseHarness();
  installBoundedJsonRpcResponseBuffer(harness.res, { commitScheduler: () => {} });

  harness.res.write("R82_PARTIAL_MCP_OUTPUT");
  harness.res.destroy(new Error("R82_RAW_ERROR_SECRET"));

  const wire = Buffer.concat(harness.events
    .filter((event) => event.chunk)
    .map((event) => event.chunk)).toString("utf8");
  assert.equal(harness.res.statusCode, 500);
  assert.equal(JSON.parse(wire).error.data.failureCode, "internal_transport_error");
  assert.equal(wire.includes("R82_PARTIAL_MCP_OUTPUT"), false);
  assert.equal(wire.includes("R82_RAW_ERROR_SECRET"), false);
  assert.equal(harness.events.some((event) => event.type === "destroy"), false);
  assert.equal(harness.res.destroyed, false, "healthy response must not be converted into a socket destroy");
  assert.equal(harness.res.socket.destroyed, false, "healthy socket must remain intact after sanitized fallback");
});

test("[G10,G15,G17] stale queued commit preserves sanitized fallback selected by staged destroy(error)", () => {
  const harness = independentStagedResponseHarness();
  let queuedCommit = null;
  installBoundedJsonRpcResponseBuffer(harness.res, {
    commitScheduler(fn) { queuedCommit = fn; },
  });

  harness.res.write("R82_PARTIAL_STAGED_PAYLOAD");
  harness.res.end("-TAIL");
  assert.equal(typeof queuedCommit, "function");
  assert.equal(harness.events.length, 0, "staged end must only schedule commitment");

  harness.res.destroy(new Error("R82_RAW_ERROR_SECRET"));

  const fallbackBeforeCommit = Buffer.concat(harness.events
    .filter((event) => event.chunk)
    .map((event) => event.chunk)).toString("utf8");
  assert.equal(harness.res.statusCode, 500);
  assert.equal(JSON.parse(fallbackBeforeCommit).error.data.failureCode, "internal_transport_error");
  assert.equal(fallbackBeforeCommit.includes("R82_PARTIAL_STAGED_PAYLOAD"), false);
  assert.equal(fallbackBeforeCommit.includes("R82_RAW_ERROR_SECRET"), false);
  assert.equal(harness.res.destroyed, false);
  assert.equal(harness.res.socket.destroyed, false);
  assert.equal(harness.events.some((event) => event.type === "destroy"), false);

  const before = harness.events.map((event) => ({
    type: event.type,
    chunk: event.chunk ? event.chunk.toString("utf8") : null,
  }));
  queuedCommit();
  const after = harness.events.map((event) => ({
    type: event.type,
    chunk: event.chunk ? event.chunk.toString("utf8") : null,
  }));

  assert.deepEqual(after, before, "stale queued commit must not override the selected fallback");
  const finalWire = Buffer.concat(harness.events
    .filter((event) => event.chunk)
    .map((event) => event.chunk)).toString("utf8");
  assert.equal(finalWire, fallbackBeforeCommit);
  assert.equal(finalWire.includes("R82_PARTIAL_STAGED_PAYLOAD"), false);
  assert.equal(finalWire.includes("R82_RAW_ERROR_SECRET"), false);
  assert.equal(harness.res.destroyed, false, "queued commit must not destroy a healthy response");
  assert.equal(harness.res.socket.destroyed, false, "queued commit must not destroy a healthy socket");
});

test("[G10,G12,G15,G16,G17] real MCP SDK/Hono path preserves normal output and replaces complete-response overflow", async (t) => {
  const config = serverConfig();
  const normalPublicObject = buildAcademicWireObject({
    academicRefresh: academicSuccessFixture(),
    runtimeBoundary: buildRuntimeBoundary(config, { representations: { moodle: "represented" } }),
  });
  const normalApp = createAcademicRefreshMcpApp({
    config,
    workerRunner: async () => normalPublicObject,
    logger: () => {},
  });
  const normalServer = createAcademicRefreshHttpServer(normalApp);
  normalServer.listen(0, "127.0.0.1");
  t.after(() => closeServer(normalServer));
  await onceListening(normalServer);

  const normal = await request({
    port: normalServer.address().port,
    method: "POST",
    pathname: "/mcp",
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: mcpCallBody(700),
  });
  assert.equal(normal.status, 200);
  assert.ok(normal.json?.result);
  assert.deepEqual(JSON.parse(normal.json.result.content[0].text), normal.json.result.structuredContent);
  assert.equal(normal.json.result.content[0].text, JSON.stringify(normal.json.result.structuredContent));
  assert.equal(normal.json.result.structuredContent.runtimeBoundary.storeRoleAttestation, "not_proven");
  assert.equal(normal.json.result.structuredContent.runtimeBoundary.databaseOriginAttestation, "not_proven");
  assert.equal(
    normal.json.result.structuredContent.runtimeBoundary.sourceBindings[0].identityAttestation,
    "configured_not_proven",
  );

  const largeId = "i".repeat(ACADEMIC_REFRESH_MCP_LIMITS.maxRequestStringUtf8Bytes);
  const oversizedPublicObject = buildNearLimitPublicObject(config, largeId);
  const innerResult = toolResultFromPublicObject(oversizedPublicObject);
  const innerBytes = Buffer.byteLength(JSON.stringify(innerResult), "utf8");
  const completeBytes = Buffer.byteLength(JSON.stringify({
    jsonrpc: "2.0",
    id: largeId,
    result: innerResult,
  }), "utf8");
  assert.ok(innerBytes <= ACADEMIC_REFRESH_MCP_LIMITS.maxToolResultUtf8Bytes);
  assert.ok(completeBytes > ACADEMIC_REFRESH_MCP_LIMITS.maxToolResultUtf8Bytes);

  const overflowApp = createAcademicRefreshMcpApp({
    config,
    workerRunner: async () => oversizedPublicObject,
    logger: () => {},
  });
  const overflowServer = createAcademicRefreshHttpServer(overflowApp);
  overflowServer.listen(0, "127.0.0.1");
  t.after(() => closeServer(overflowServer));
  await onceListening(overflowServer);

  const overflow = await request({
    port: overflowServer.address().port,
    method: "POST",
    pathname: "/mcp",
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: mcpCallBody(largeId),
  });
  assert.equal(overflow.status, 500);
  assert.equal(overflow.json?.error?.data?.failureCode, "response_limit_exceeded");
  assert.equal(overflow.text.includes("structuredContent"), false);
  assert.equal(overflow.text.includes("text/event-stream"), false);
  assert.ok(Buffer.byteLength(overflow.text, "utf8") < 4_096);
  for (const sentinel of [...FORBIDDEN_SENTINELS, KEY, config.dbPath, MOODLE, "node_modules", "Error:"]) {
    assert.equal(overflow.text.includes(sentinel), false, `overflow path leaked ${sentinel}`);
  }
});

test("[G10,G15,G17] real MCP SDK/Hono post-staging deadline discards staged body and framework output", async (t) => {
  const config = serverConfig();
  let clock = 0;
  let workerCalls = 0;
  const core = academicSuccessFixture();
  core.currentAdmittedState.moodle.urgentItems.items.push(largeAction(999, 64));
  core.currentAdmittedState.moodle.urgentItems.total = 1;
  core.currentAdmittedState.moodle.urgentItems.retained = 1;
  const stagedPublicObject = buildAcademicWireObject({
    academicRefresh: core,
    runtimeBoundary: buildRuntimeBoundary(config, { representations: { moodle: "represented" } }),
  });

  const app = createAcademicRefreshMcpApp({
    config,
    nowMs: () => clock,
    responseCommitScheduler(commit) {
      clock = ACADEMIC_REFRESH_MCP_LIMITS.requestDeadlineMs + 1;
      queueMicrotask(commit);
    },
    workerRunner: async () => {
      workerCalls += 1;
      return stagedPublicObject;
    },
    logger: () => {},
  });
  const server = createAcademicRefreshHttpServer(app);
  server.listen(0, "127.0.0.1");
  t.after(() => closeServer(server));
  await onceListening(server);

  const response = await request({
    port: server.address().port,
    method: "POST",
    pathname: "/mcp",
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: mcpCallBody(702),
  });
  assert.equal(response.status, 504);
  assert.equal(response.json?.error?.data?.failureCode, "request_deadline_exceeded");
  assert.equal(workerCalls, 1, "deadline must occur after real tool execution/staging");
  assert.equal(response.text.includes("structuredContent"), false);
  assert.equal(response.text.includes("R82_RAW_PROVIDER_SECRET"), false);
  for (const sentinel of [KEY, config.dbPath, MOODLE, "node_modules", "Error:", "stack"]) {
    assert.equal(response.text.includes(sentinel), false, `deadline path leaked ${sentinel}`);
  }
});

test("[G10,G15,G17] post-commit pre-finish absolute deadline forcibly terminates the physical response", () => {
  const serverSource = readFileSync(path.join(MCP_ROOT, "academic-refresh-server.js"), "utf8");
  assert.match(
    serverSource,
    /state\.responseBuffer\.failDeadline\(\)/,
    "absolute request timer must delegate to the staged response deadline boundary",
  );

  const harness = independentStagedResponseHarness();
  let queuedCommit = null;
  const responseBuffer = installBoundedJsonRpcResponseBuffer(harness.res, {
    deadlineAtMs: 15_000,
    nowMs: () => 1_000,
    commitScheduler(fn) { queuedCommit = fn; },
  });

  harness.res.write("R82_ACCEPTED_PHYSICAL_SUCCESS");
  harness.res.end("-TAIL");
  assert.equal(typeof queuedCommit, "function");
  assert.equal(harness.events.length, 0);

  queuedCommit();

  const physicallyCommitted = Buffer.concat(harness.events
    .filter((event) => event.chunk)
    .map((event) => event.chunk)).toString("utf8");
  assert.equal(physicallyCommitted, "R82_ACCEPTED_PHYSICAL_SUCCESS-TAIL");
  assert.equal(harness.res.headersSent, true);
  assert.equal(harness.res.writableFinished, false, "physical commit must still be unfinished at deadline");
  assert.equal(harness.res.destroyed, false);
  assert.equal(harness.res.socket.destroyed, false);

  responseBuffer.failDeadline();

  const finalWire = Buffer.concat(harness.events
    .filter((event) => event.chunk)
    .map((event) => event.chunk)).toString("utf8");
  const destroyEvents = harness.events.filter((event) => event.type === "destroy");
  assert.equal(finalWire, physicallyCommitted, "deadline after physical commit must not rewrite JSON");
  assert.equal(finalWire.includes("request_deadline_exceeded"), false);
  assert.equal(destroyEvents.length, 1);
  assert.equal(destroyEvents[0].error, undefined);
  assert.equal(harness.res.destroyed, true);
  assert.equal(harness.res.socket.destroyed, true);
});

test("[G9,G10,G12] real Worker and real SQLite complete the bounded chain and release the reader", async () => {
  const fixture = createIndependentLifecycleDbFixture();
  const config = runtimeConfig({ dbPath: fixture.dbPath });
  try {
    const result = await runRequestWorker({
      config: workerRuntimeConfig(config),
      nowUnix: fixture.nowUnix,
      deadlineAtMs: Date.now() + 10_000,
      signal: new AbortController().signal,
      nowMs: () => Date.now(),
    });

    assert.equal(result.kind, "academic_refresh");
    assert.equal(result.academicRefresh.version, "academic-refresh-v2");
    assert.equal(result.academicRefresh.readSemantics.mode, "read_current_admitted_state");
    assert.equal(result.academicRefresh.readSemantics.providerAcquisitionPerformed, false);
    assert.equal(
      result.runtimeBoundary.sourceBindings.find((entry) => entry.sourceId === "moodle").representation,
      "represented",
    );
    assertIndependentExclusiveDatabaseAvailable(fixture.dbPath);
  } finally {
    fixture.cleanup();
  }
});

test("[G10,G15,G17] in-flight real Worker termination keeps deadline authoritative until cleanup and releases SQLite", async () => {
  const fixture = createIndependentLifecycleDbFixture();
  const config = runtimeConfig({ dbPath: fixture.dbPath });
  const stateBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
  const lifecycleState = new Int32Array(stateBuffer);
  const controller = new AbortController();

  try {
    const pending = runRequestWorker({
      config: workerRuntimeConfig(config),
      nowUnix: fixture.nowUnix,
      deadlineAtMs: Date.now() + 10_000,
      signal: controller.signal,
      nowMs: () => Date.now(),
      testLifecycleControl: {
        stateBuffer,
        blockAfterStoreOpen: true,
      },
    });

    await waitForLifecycleState(
      () => Atomics.load(lifecycleState, 0) === 1,
      "real Worker did not expose the post-open SQLite checkpoint",
    );
    assertIndependentExclusiveDatabaseBusy(fixture.dbPath);

    controller.abort();

    let terminalError = null;
    try {
      await pending;
      assert.fail("terminated Worker must not resolve with a late success");
    } catch (error) {
      terminalError = error;
    }

    assert.equal(terminalError?.code, "request_deadline_exceeded");
    assert.equal(
      Atomics.load(lifecycleState, 1),
      0,
      "Worker must be terminated rather than naturally released past the test checkpoint",
    );
    assertIndependentExclusiveDatabaseAvailable(fixture.dbPath);
    await Promise.resolve();
    assertIndependentExclusiveDatabaseAvailable(fixture.dbPath);
  } finally {
    Atomics.store(lifecycleState, 1, 1);
    Atomics.notify(lifecycleState, 1);
    fixture.cleanup();
  }
});

test("[G10,G17] max-4 accounting keeps closed HTTP requests charged until Worker cleanup releases capacity", async (t) => {
  const config = serverConfig();
  const publicObject = buildAcademicWireObject({
    academicRefresh: academicSuccessFixture(),
    runtimeBoundary: buildRuntimeBoundary(config, { representations: { moodle: "represented" } }),
  });
  const pendingWorkers = [];
  let workerCalls = 0;
  let fastPath = false;

  const app = createAcademicRefreshMcpApp({
    config,
    workerRunner: async () => {
      workerCalls += 1;
      if (fastPath) return publicObject;
      return new Promise((resolve) => pendingWorkers.push(resolve));
    },
    logger: (record) => logs.push(record),
  });
  const server = createAcademicRefreshHttpServer(app);
  server.listen(0, "127.0.0.1");
  t.after(() => closeServer(server));
  await onceListening(server);
  const port = server.address().port;

  const clients = Array.from({ length: ACADEMIC_REFRESH_MCP_LIMITS.maxActiveRequests }, (_, index) =>
    startLifecycleAbortableRequest(port, index + 1));

  try {
    await waitForLifecycleState(
      () => workerCalls === ACADEMIC_REFRESH_MCP_LIMITS.maxActiveRequests,
      "four Worker-backed requests were not admitted",
    );

    for (const client of clients) client.abort();
    await Promise.allSettled(clients.map((client) => client.promise));

    const blocked = await lifecycleToolRequest(port, 901);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json?.error?.data?.failureCode, "concurrency_limit_exceeded");
    assert.equal(workerCalls, ACADEMIC_REFRESH_MCP_LIMITS.maxActiveRequests);

    fastPath = true;
    const releaseOne = pendingWorkers.shift();
    assert.equal(typeof releaseOne, "function");
    releaseOne(publicObject);

    let admitted = null;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const candidate = await lifecycleToolRequest(port, 902 + attempt);
      if (candidate.status === 200) {
        admitted = candidate;
        break;
      }
      assert.equal(candidate.status, 429);
      assert.equal(candidate.json?.error?.data?.failureCode, "concurrency_limit_exceeded");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(admitted, "capacity did not return after the controlled Worker cleanup settled");
    assert.equal(workerCalls, ACADEMIC_REFRESH_MCP_LIMITS.maxActiveRequests + 1);
  } finally {
    fastPath = true;
    for (const resolve of pendingWorkers.splice(0)) resolve(publicObject);
    for (const client of clients) client.abort();
    await Promise.allSettled(clients.map((client) => client.promise));
  }
});


test("[G3,G15,G16,G17] real locked SDK schema, version and unknown-method errors are Jarvis-sanitized", async (t) => {
  const config = serverConfig();
  const app = createAcademicRefreshMcpApp({ config, logger: () => {} });
  const server = createAcademicRefreshHttpServer(app);
  server.listen(0, "127.0.0.1");
  t.after(() => closeServer(server));
  await onceListening(server);
  const port = server.address().port;

  const schemaSentinel = "R82_SDK_SCHEMA_DIAGNOSTIC_SECRET";
  const schemaResponse = await reliabilityProtocolRequest(port, {
    jsonrpc: "2.0",
    id: "r82-schema",
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: { reflected: schemaSentinel }, version: "1.0.0" },
    },
  });
  assert.equal(schemaResponse.json?.jsonrpc, "2.0");
  assert.equal(schemaResponse.json?.id, "r82-schema");
  assert.equal(schemaResponse.json?.error?.code, -32603);
  assert.deepEqual(schemaResponse.json?.error?.data, { failureCode: "internal_transport_error" });
  for (const sentinel of [schemaSentinel, "Zod", "AJV", "invalid_type", "expected", "path"]) {
    assert.equal(schemaResponse.text.includes(sentinel), false, "schema diagnostic leaked: " + sentinel);
  }

  const versionSentinel = "R82_UNSUPPORTED_PROTOCOL_SECRET";
  const versionResponse = await reliabilityProtocolRequest(port, {
    jsonrpc: "2.0",
    id: "r82-version",
    method: "tools/list",
    params: {},
  }, { protocolVersion: versionSentinel });
  assert.equal(versionResponse.json?.jsonrpc, "2.0");
  assert.equal(versionResponse.json?.id, null);
  assert.equal(versionResponse.json?.error?.code, -32000);
  assert.deepEqual(versionResponse.json?.error?.data, { failureCode: "request_structure_invalid" });
  assert.equal(versionResponse.text.includes(versionSentinel), false);

  const methodSentinel = "r82_unsupported_method_secret";
  const methodResponse = await reliabilityProtocolRequest(port, {
    jsonrpc: "2.0",
    id: "r82-method",
    method: "jarvis/" + methodSentinel,
    params: {},
  });
  assert.equal(methodResponse.json?.jsonrpc, "2.0");
  assert.equal(methodResponse.json?.id, "r82-method");
  assert.equal(methodResponse.json?.error?.code, -32601);
  assert.deepEqual(methodResponse.json?.error?.data, { failureCode: "method_not_allowed" });
  assert.equal(methodResponse.text.includes(methodSentinel), false);
  assert.ok(Buffer.byteLength(methodResponse.text, "utf8") < 1_024);
});

test("[G15,G16,G17] real locked SDK internal handler exception is sanitized at physical commitment", async (t) => {
  const rawSentinel = "R82_REAL_SDK_INTERNAL_SECRET";
  const server = await createReliabilityThrowingSdkServer(rawSentinel);
  t.after(() => closeServer(server));

  const response = await reliabilityProtocolRequest(server.address().port, {
    jsonrpc: "2.0",
    id: 805,
    method: "jarvis/reliability-internal",
    params: {},
  });

  assert.equal(response.json?.jsonrpc, "2.0");
  assert.equal(response.json?.id, 805);
  assert.equal(response.json?.error?.code, -32603);
  assert.equal(response.json?.error?.message, "Internal transport error");
  assert.deepEqual(response.json?.error?.data, { failureCode: "internal_transport_error" });
  for (const sentinel of [rawSentinel, "stack", "cause", "node_modules", "Error:"]) {
    assert.equal(response.text.includes(sentinel), false, "internal SDK path leaked: " + sentinel);
  }
  assert.ok(Buffer.byteLength(response.text, "utf8") < ACADEMIC_REFRESH_MCP_LIMITS.maxToolResultUtf8Bytes);
});

test("[G3,G12,G15,G16] valid initialize, list and tool success survive the SDK sanitizer", async (t) => {
  const config = serverConfig();
  let workerCalls = 0;
  const successWire = reliabilitySuccessWire(config);
  const app = createAcademicRefreshMcpApp({
    config,
    logger: () => {},
    workerRunner: async () => {
      workerCalls += 1;
      return successWire;
    },
  });
  const server = createAcademicRefreshHttpServer(app);
  server.listen(0, "127.0.0.1");
  t.after(() => closeServer(server));
  await onceListening(server);
  const port = server.address().port;

  const initialize = await reliabilityProtocolRequest(port, {
    jsonrpc: "2.0",
    id: 806,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "r82-reliability", version: "1.0.0" },
    },
  });
  assert.equal(initialize.json?.jsonrpc, "2.0");
  assert.equal(initialize.json?.id, 806);
  assert.ok(initialize.json?.result);
  assert.equal(initialize.json?.error, undefined);

  const list = await reliabilityProtocolRequest(port, {
    jsonrpc: "2.0",
    id: 807,
    method: "tools/list",
    params: {},
  });
  assert.equal(list.json?.jsonrpc, "2.0");
  assert.equal(list.json?.id, 807);
  assert.ok(list.json?.result?.tools?.some((tool) => tool.name === ACADEMIC_REFRESH_MCP_TOOL_NAME));
  assert.equal(list.json?.error, undefined);

  const tool = await request({
    port,
    method: "POST",
    pathname: "/mcp",
    headers: {
      Authorization: "Bearer " + KEY,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: mcpCallBody(808),
  });
  assert.equal(tool.status, 200);
  assert.equal(tool.json?.jsonrpc, "2.0");
  assert.equal(tool.json?.id, 808);
  assert.equal(tool.json?.error, undefined);
  assert.equal(tool.json?.result?.isError, false);
  assert.equal(tool.json?.result?.structuredContent?.academicRefresh?.outcome, "success");
  assert.deepEqual(JSON.parse(tool.json.result.content[0].text), tool.json.result.structuredContent);
  assert.equal(workerCalls, 1);

  const serverSource = readFileSync(path.join(MCP_ROOT, "academic-refresh-server.js"), "utf8");
  assert.match(serverSource, /sanitizeStagedJsonRpcResponse/);
  assert.match(serverSource, /body\.length > maxBytes/);
});

test("[G10,G15,G17] real occupied listener port fails with local sanitized process diagnostics", async () => {
  const occupied = net.createServer();
  await new Promise((resolve, reject) => {
    occupied.once("error", reject);
    occupied.listen(0, "127.0.0.1", resolve);
  });
  const port = occupied.address().port;

  try {
    const result = await runReliabilityMainProcess(reliabilityMainEnv(port));
    assert.notEqual(result.code, 0);
    assert.equal(result.signal, null);
    assert.equal(result.stdout.includes("jsonrpc"), false);
    assert.equal(result.stderr.includes("jsonrpc"), false);
    for (const sentinel of ["EADDRINUSE", "Error:", "stack", "syscall", "127.0.0.1", String(port)]) {
      assert.equal(result.stderr.includes(sentinel), false, "listener startup leaked: " + sentinel);
    }

    const records = parseReliabilityDiagnostics(result.stderr);
    assert.equal(records.some((record) => record.event === "mcp_server_started"), false);
    const failure = records.find((record) => record.event === "mcp_server_start_failed");
    assert.ok(failure);
    assert.equal(failure.terminalCode, "server_listen_failed");
    assert.equal(records.some((record) => Object.hasOwn(record, "jsonrpc")), false);
  } finally {
    await new Promise((resolve) => occupied.close(resolve));
  }
});

test("[G10,G15,G17] post-launch server error is finite, sanitized and closes the listener", async () => {
  const config = serverConfig();
  const records = [];
  let failureCalls = 0;
  const app = createAcademicRefreshMcpApp({ config, logger: () => {} });
  const server = createAcademicRefreshHttpServer(app);
  const terminal = installServerTerminalErrorHandler(server, {
    config,
    logger: (record) => records.push(record),
    onFailure: () => { failureCalls += 1; },
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  assert.equal(terminal.markStarted(), true);

  server.emit("error", Object.assign(new Error("R82_RUNTIME_SERVER_SECRET"), {
    code: "R82_RAW_RUNTIME_CODE",
    syscall: "R82_RAW_SYSCALL",
    address: "R82_RAW_ADDRESS",
    port: 65534,
  }));

  await waitForLifecycleState(() => !server.listening, "terminal server error did not close listener");
  assert.equal(await canConnectToLocalPort(port), false);
  assert.equal(failureCalls, 1);
  assert.equal(terminal.isTerminal(), true);
  assert.equal(records.length, 1);
  assert.equal(records[0].event, "mcp_server_terminal_error");
  assert.equal(records[0].terminalCode, "server_runtime_error");
  const serialized = JSON.stringify(records);
  for (const sentinel of [
    "R82_RUNTIME_SERVER_SECRET", "R82_RAW_RUNTIME_CODE", "R82_RAW_SYSCALL", "R82_RAW_ADDRESS", "65534",
  ]) {
    assert.equal(serialized.includes(sentinel), false, "post-launch server diagnostic leaked: " + sentinel);
  }
  assert.equal(serialized.includes("jsonrpc"), false);
});

test("[G10,G12,G15,G17] recovery diagnostics classify HTTP-200 failures independently from completion", async (t) => {
  const config = serverConfig();
  let mode = "adapter";
  let clock = 200_000;
  const records = [];
  const app = createAcademicRefreshMcpApp({
    config,
    nowMs: () => clock++,
    logger: (record) => records.push(record),
    workerRunner: async () => {
      if (mode === "adapter") return reliabilityAdapterFailureWire(config);
      if (mode === "core") return reliabilityCoreFailureWire(config);
      return reliabilitySuccessWire(config);
    },
  });

  const diagnostics = app.locals.academicRefreshRecoveryDiagnostics;
  const initial = diagnostics.snapshot();
  assert.deepEqual(initial, {
    latestEvaluationClass: "unknown",
    latestAdapterStage: null,
    latestAdapterCode: null,
    latestCoreFailureCode: null,
    latestResponseCompletion: "unknown",
    lastSuccessfulEvaluation: null,
    lastSuccessfulResponseCompletion: null,
    consecutiveFailures: 0,
    latestFailureClass: null,
    operatorDisposition: "none",
  });

  const server = createAcademicRefreshHttpServer(app);
  server.listen(0, "127.0.0.1");
  t.after(() => closeServer(server));
  await onceListening(server);
  const port = server.address().port;

  const adapter = await lifecycleToolRequest(port, 820);
  assert.equal(adapter.status, 200);
  assert.equal(adapter.json?.result?.isError, true);
  assert.equal(adapter.json?.result?.structuredContent?.kind, "adapter_failure");
  let snapshot = diagnostics.snapshot();
  assert.equal(snapshot.latestEvaluationClass, "adapter_failure");
  assert.equal(snapshot.latestAdapterStage, "database");
  assert.equal(snapshot.latestAdapterCode, "database_unavailable");
  assert.equal(snapshot.latestResponseCompletion, "completed");
  assert.equal(snapshot.lastSuccessfulEvaluation, null);
  assert.ok(Number.isSafeInteger(snapshot.lastSuccessfulResponseCompletion));
  assert.equal(snapshot.consecutiveFailures, 1);

  mode = "core";
  const core = await lifecycleToolRequest(port, 821);
  assert.equal(core.status, 200);
  assert.equal(core.json?.result?.isError, true);
  assert.equal(core.json?.result?.structuredContent?.kind, "academic_refresh");
  assert.equal(core.json?.result?.structuredContent?.academicRefresh?.outcome, "failed");
  snapshot = diagnostics.snapshot();
  assert.equal(snapshot.latestEvaluationClass, "core_failure");
  assert.equal(snapshot.latestCoreFailureCode, "invalid_input");
  assert.equal(snapshot.latestResponseCompletion, "completed");
  assert.equal(snapshot.lastSuccessfulEvaluation, null);
  assert.equal(snapshot.consecutiveFailures, 2);

  await lifecycleToolRequest(port, 822);
  snapshot = diagnostics.snapshot();
  assert.equal(snapshot.consecutiveFailures, 3);
  assert.equal(snapshot.operatorDisposition, "operator_review_required");

  for (let index = 0; index < 7; index += 1) {
    await lifecycleToolRequest(port, 830 + index);
  }
  snapshot = diagnostics.snapshot();
  assert.equal(snapshot.consecutiveFailures, 8);
  assert.equal(snapshot.latestFailureClass, "core_failure");
  assert.equal(snapshot.operatorDisposition, "operator_review_required");

  mode = "success";
  const success = await lifecycleToolRequest(port, 840);
  assert.equal(success.status, 200);
  assert.equal(success.json?.result?.isError, false);
  snapshot = diagnostics.snapshot();
  assert.equal(snapshot.latestEvaluationClass, "success");
  assert.equal(snapshot.latestResponseCompletion, "completed");
  assert.equal(snapshot.consecutiveFailures, 0);
  assert.equal(snapshot.latestFailureClass, null);
  assert.equal(snapshot.operatorDisposition, "none");
  assert.ok(Number.isSafeInteger(snapshot.lastSuccessfulEvaluation));
  assert.ok(Number.isSafeInteger(snapshot.lastSuccessfulResponseCompletion));
  assert.notEqual(snapshot.lastSuccessfulEvaluation, snapshot.lastSuccessfulResponseCompletion);
  assert.ok(snapshot.lastSuccessfulEvaluation < snapshot.lastSuccessfulResponseCompletion);

  const snapshotKeys = [
    "latestEvaluationClass", "latestAdapterStage", "latestAdapterCode", "latestCoreFailureCode",
    "latestResponseCompletion", "lastSuccessfulEvaluation", "lastSuccessfulResponseCompletion",
    "consecutiveFailures", "latestFailureClass", "operatorDisposition",
  ];
  assert.deepEqual(Object.keys(snapshot).sort(), [...snapshotKeys].sort());
  assert.equal(JSON.stringify(snapshot).includes(config.dbPath), false);
  assert.equal(JSON.stringify(snapshot).includes(KEY), false);
  assert.equal(JSON.stringify(snapshot).includes(MOODLE), false);

  const recoveryRoute = await request({ port, method: "GET", pathname: "/recovery" });
  const diagnosticsRoute = await request({ port, method: "GET", pathname: "/diagnostics" });
  assert.equal(recoveryRoute.status, 404);
  assert.equal(diagnosticsRoute.status, 404);

  const serverSource = readFileSync(path.join(MCP_ROOT, "academic-refresh-server.js"), "utf8");
  assert.doesNotMatch(serverSource, /app\.(?:get|post)\(["']\/(?:recovery|diagnostics)/);
  assert.doesNotMatch(serverSource, /node:fs|writeFile|appendFile|setInterval|provider-client|oauth|\/connectors\//i);

  const allowedLogKeys = new Set([
    "event", "adapterVersion", "wireVersion", "academicRefreshVersion", "runningSha",
    "storeRoleConfigured", "storeRoleAttestation", "bindingSetId", "terminalCode",
    "evaluationClass", "adapterStage", "adapterCode", "coreFailureCode", "responseCompletion",
    "lastSuccessfulEvaluation", "lastSuccessfulResponseCompletion", "consecutiveFailures",
    "latestFailureClass", "operatorDisposition", "durationMs", "activeRequests",
  ]);
  for (const record of records) {
    for (const key of Object.keys(record)) assert.equal(allowedLogKeys.has(key), true, key);
  }

  const freshApp = createAcademicRefreshMcpApp({ config, logger: () => {} });
  assert.deepEqual(freshApp.locals.academicRefreshRecoveryDiagnostics.snapshot(), initial);
});

test("[G10,G17] client disconnect does not fabricate response completion while later evaluation remains visible", async (t) => {
  const config = serverConfig();
  let workerCalls = 0;
  let resolveWorker = null;
  let clock = 300_000;
  const app = createAcademicRefreshMcpApp({
    config,
    nowMs: () => clock++,
    logger: () => {},
    workerRunner: async () => {
      workerCalls += 1;
      return new Promise((resolve) => { resolveWorker = resolve; });
    },
  });
  const server = createAcademicRefreshHttpServer(app);
  server.listen(0, "127.0.0.1");
  t.after(() => closeServer(server));
  await onceListening(server);

  const client = startLifecycleAbortableRequest(server.address().port, 850);
  try {
    await waitForLifecycleState(() => workerCalls === 1, "disconnect witness did not reach Worker");
    client.abort();

    await waitForLifecycleState(
      () => app.locals.academicRefreshRecoveryDiagnostics.snapshot().latestResponseCompletion
        === "connection_closed_before_completion",
      "client close was not recorded before Worker completion",
    );

    let snapshot = app.locals.academicRefreshRecoveryDiagnostics.snapshot();
    assert.equal(snapshot.lastSuccessfulResponseCompletion, null);
    assert.equal(snapshot.latestEvaluationClass, "unknown");

    resolveWorker(reliabilitySuccessWire(config));
    await Promise.allSettled([client.promise]);
    await waitForLifecycleState(
      () => app.locals.academicRefreshRecoveryDiagnostics.snapshot().latestEvaluationClass === "success",
      "later Worker evaluation did not remain observable",
    );

    snapshot = app.locals.academicRefreshRecoveryDiagnostics.snapshot();
    assert.equal(snapshot.latestEvaluationClass, "success");
    assert.ok(Number.isSafeInteger(snapshot.lastSuccessfulEvaluation));
    assert.equal(snapshot.latestResponseCompletion, "connection_closed_before_completion");
    assert.equal(snapshot.lastSuccessfulResponseCompletion, null);
  } finally {
    resolveWorker?.(reliabilitySuccessWire(config));
    await Promise.allSettled([client.promise]);
  }
});

test("[G10] Worker lifetime rejects already-expired work without opening a fallback path", async () => {
  await assert.rejects(
    runRequestWorker({
      config: workerRuntimeConfig(serverConfig()),
      nowUnix: NOW,
      deadlineAtMs: 1,
      signal: new AbortController().signal,
      nowMs: () => 2,
    }),
    (error) => error.code === "request_deadline_exceeded",
  );
});

test("[G16] frozen transport limits, annotations, versions and G1-G17 map remain complete", () => {
  assert.equal(ACADEMIC_REFRESH_MCP_ADAPTER_VERSION, "academic-refresh-mcp-adapter-v3");
  assert.equal(ACADEMIC_REFRESH_MCP_WIRE_VERSION, "academic-refresh-mcp-wire-v3");
  assert.equal(ACADEMIC_REFRESH_MCP_TOOL_NAME, "jarvis_academic_refresh");
  assert.deepEqual(ACADEMIC_REFRESH_MCP_ANNOTATIONS, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.deepEqual(
    {
      body: ACADEMIC_REFRESH_MCP_LIMITS.maxRequestBodyUtf8Bytes,
      active: ACADEMIC_REFRESH_MCP_LIMITS.maxActiveRequests,
      deadline: ACADEMIC_REFRESH_MCP_LIMITS.requestDeadlineMs,
      headers: ACADEMIC_REFRESH_MCP_LIMITS.maxRequestHeaderUtf8Bytes,
      headerCount: ACADEMIC_REFRESH_MCP_LIMITS.maxRequestHeaderCount,
      jsonDepth: ACADEMIC_REFRESH_MCP_LIMITS.maxRequestJsonDepth,
      jsonNodes: ACADEMIC_REFRESH_MCP_LIMITS.maxRequestJsonNodes,
      objectKeys: ACADEMIC_REFRESH_MCP_LIMITS.maxRequestObjectKeys,
      arrayLength: ACADEMIC_REFRESH_MCP_LIMITS.maxRequestArrayLength,
      stringBytes: ACADEMIC_REFRESH_MCP_LIMITS.maxRequestStringUtf8Bytes,
      keyBytes: ACADEMIC_REFRESH_MCP_LIMITS.maxRequestKeyUtf8Bytes,
      result: ACADEMIC_REFRESH_MCP_LIMITS.maxToolResultUtf8Bytes,
      horizon: ACADEMIC_REFRESH_MCP_LIMITS.fixedHorizonDays,
    },
    {
      body: 65_536, active: 4, deadline: 15_000, headers: 16_384, headerCount: 64,
      jsonDepth: 32, jsonNodes: 2_048, objectKeys: 128, arrayLength: 256,
      stringBytes: 16_384, keyBytes: 256, result: 524_288, horizon: 14,
    },
  );
  for (const code of [
    "origin_not_allowed",
    "content_encoding_not_allowed",
    "unsupported_media_type",
    "request_headers_too_large",
    "request_structure_invalid",
  ]) {
    assert.ok(ACADEMIC_REFRESH_MCP_FAILURE_CODES.includes(code));
  }
  assert.deepEqual(Object.keys(GATE_DISPOSITIONS), Array.from({ length: 17 }, (_, index) => `G${index + 1}`));
});

function runtimeConfig(overrides = {}) {
  return {
    dbPath: path.join(tmpdir(), "R82_DB_PATH_SECRET.sqlite"),
    moodleAccount: MOODLE,
    calendarMode: "disabled",
    calendarAccount: null,
    gmailMode: "disabled",
    gmailAccount: null,
    storeRole: "test",
    runningSha: "unknown",
    instanceId: "r82",
    bindingSetId: "0123456789abcdef01234567",
    horizonDays: 14,
    ...overrides,
  };
}

function serverConfig(overrides = {}) {
  return {
    ...runtimeConfig(),
    mcpKey: KEY,
    allowedHosts: ["127.0.0.1"],
    port: 31_337,
    ...overrides,
  };
}

function configEnv(overrides = {}) {
  return {
    JARVIS_OPERATION_MODE: "halt",
    JARVIS_ALLOW_NETWORK: "false",
    JARVIS_DB_PATH: path.resolve(tmpdir(), "r82-config.sqlite"),
    ACADEMIC_REFRESH_MOODLE_ACCOUNT: MOODLE,
    ACADEMIC_REFRESH_CALENDAR_MODE: "disabled",
    ACADEMIC_REFRESH_GMAIL_MODE: "disabled",
    ACADEMIC_REFRESH_MCP_KEY: KEY,
    ACADEMIC_REFRESH_ALLOWED_HOSTS: "localhost,example.test",
    ACADEMIC_REFRESH_PORT: "31337",
    ACADEMIC_REFRESH_STORE_ROLE: "test",
    ...overrides,
  };
}

// Canonical Moodle fixture lineage: upstream ACADEMIC_FRESHNESS_POLICY plus local-read-model grades scope.
function bindingModel(config, overrides = {}) {
  const moodleAccount = overrides.moodleAccount ?? config.moodleAccount;
  const status = overrides.moodleProjectionStatus ?? "verified";
  const academicIdentities = Object.fromEntries([
    ...Object.entries(ACADEMIC_FRESHNESS_POLICY.sources).map(([name, entry]) => [
      name,
      { sourceType: "vu_moodle", sourceAccount: moodleAccount, scope: entry.scope },
    ]),
    [
      "grades",
      { sourceType: "vu_moodle", sourceAccount: moodleAccount, scope: "active_grade_items" },
    ],
  ]);
  const academicProjections = Object.fromEntries(
    Object.keys(academicIdentities).map((name) => [name, { status }]),
  );

  return {
    version: "morning-shadow-read-model-v5",
    moodleAccount,
    calendarAccount: config.calendarMode === "bound" ? config.calendarAccount : null,
    gmailAccount: config.gmailMode === "bound" ? config.gmailAccount : null,
    manualAccount: null,
    academic: {
      identities: academicIdentities,
      projections: academicProjections,
    },
    calendar: config.calendarMode === "bound"
      ? {
          account: config.calendarAccount,
          identities: {
            registry: { sourceType: "google_calendar", sourceAccount: config.calendarAccount, scope: "calendar_registry" },
            occurrences: { sourceType: "google_calendar", sourceAccount: config.calendarAccount, scope: "calendar_occurrences" },
          },
          projections: { registry: { status: "verified" }, occurrences: { status: "uninitialized" } },
        }
      : null,
    gmail: config.gmailMode === "bound"
      ? {
          identity: { sourceType: "gmail", sourceAccount: config.gmailAccount, scope: "academic_mail_receipts" },
          projection: { status: "verified" },
        }
      : null,
    manual: null,
  };
}

function academicSuccessFixture(overrides = {}) {
  const sourceOverrides = {
    moodle: {
      status: "fresh_verified",
      refreshAttempted: false,
      refreshSucceeded: false,
      lastVerifiedAtUnix: NOW - 30,
      ageSeconds: 30,
      freshnessState: "fresh",
      coverageClaim: "moodle_world_state_bounded_scopes",
      limitations: [],
    },
    calendar: {
      status: "not_connected",
      refreshAttempted: false,
      refreshSucceeded: false,
      lastVerifiedAtUnix: null,
      ageSeconds: null,
      freshnessState: "uninitialized",
      coverageClaim: null,
      limitations: ["source_not_connected"],
    },
    gmail: {
      status: "not_connected",
      refreshAttempted: false,
      refreshSucceeded: false,
      lastVerifiedAtUnix: null,
      ageSeconds: null,
      freshnessState: "uninitialized",
      coverageClaim: null,
      limitations: ["source_not_connected"],
    },
    ...overrides,
  };
  const sources = ["moodle", "calendar", "gmail"].map((sourceId) => ({
    sourceId,
    ...sourceOverrides[sourceId],
    absenceClaimAllowed: false,
  }));
  const limitedSources = sources.filter((source) =>
    source.status !== "fresh_verified" || source.limitations.length > 0).map((source) => source.sourceId);
  const freshVerifiedSources = sources.filter((source) =>
    source.status === "fresh_verified" && source.limitations.length === 0).map((source) => source.sourceId);

  return {
    version: "academic-refresh-v2",
    outcome: "success",
    generatedAtUnix: NOW,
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
      state: limitedSources.length === 0 ? "complete" : "partial",
      semanticAcademicCoverage: "not_proven",
      gmailSemanticCoverage: "not_proven",
      gmailForwardingTeamsCoverage: "not_proven",
      globalAbsenceClaimAllowed: false,
      sourceOrder: ["moodle", "calendar", "gmail"],
      freshVerifiedSources,
      limitedSources,
    },
    sourceHealthCompatibility: {
      version: "academic-refresh-source-health-compatibility-v1",
      producerVersion: "morning-source-health-v1",
      olderConsumerDomainsWidened: false,
      sources: sources.map((source) => compatibilityFixture(source)),
    },
    sources,
    currentAdmittedState: {
      moodle: {
        urgentItems: emptyCollection(),
        nextActions: emptyCollection(),
        announcements: emptyCollection(),
        signals: { available: true, activityCompletion: null, courseUpdates: null },
        deadlineConflictReviews: emptyDeadlineReviewPublic(),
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
    warnings: [],
  };
}

function emptyDeadlineReviewPublic() {
  return {
    available: true,
    version: "academic-deadline-review-v1",
    policyId: "academic-deadline-review-policy-v1",
    generatedAtUnix: NOW,
    scope: "existing_detector_evidence_among_outstanding_assignments_current_local_snapshot",
    academicTimeZone: "Europe/Vilnius",
    total: 0,
    retained: 0,
    omitted: 0,
    truncated: false,
    absenceClaimAllowed: false,
    rawTemporalActionRequired: { overdue: 0, dueWithin24Hours: 0 },
    planningApplicableReview: { overdue: 0, dueWithin24Hours: 0 },
    remainderNotPlanningApplicable: { overdue: 0, dueWithin24Hours: 0 },
    items: [],
  };
}

function compatibilityFixture(source) {
  if (source.status === "refresh_unavailable" && source.refreshAttempted === false) {
    return {
      sourceId: source.sourceId,
      academicRefreshV1: { state: "compatible", reasonCodes: [] },
      morningBriefSourceHealthAdapterV1: {
        state: "incompatible",
        reasonCodes: ["refresh_unavailable_not_attempted"],
      },
      morningBriefReasoningProjectionV1: {
        state: "incompatible",
        reasonCodes: [
          "upstream_diagnostics_incompatible",
          "source_status_not_admitted",
          "source_limitation_not_admitted",
        ],
      },
    };
  }
  return {
    sourceId: source.sourceId,
    academicRefreshV1: { state: "compatible", reasonCodes: [] },
    morningBriefSourceHealthAdapterV1: { state: "compatible", reasonCodes: [] },
    morningBriefReasoningProjectionV1: { state: "compatible", reasonCodes: [] },
  };
}

function emptyCollection() {
  return { available: true, total: 0, retained: 0, truncated: false, items: [] };
}

function withWorldState(run) {
  const directory = mkdtempSync(path.join(tmpdir(), "jarvis-r82-"));
  const dbPath = path.join(directory, "world-state.sqlite");
  const store = openStore(dbPath);
  store.close();
  try { run({ directory, dbPath }); }
  finally { rmSync(directory, { recursive: true, force: true }); }
}

function seedProjection(dbPath, {
  sourceType,
  sourceAccount,
  scope,
  status = "verified",
  updatedAt = new Date((Math.floor(Date.now() / 1000) - 60) * 1000).toISOString(),
}) {
  const db = new DatabaseSync(dbPath);
  const runId = `r82-${sourceType}-${scope}-${Math.random().toString(16).slice(2)}`;
  try {
    db.exec("PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE");
    db.prepare(`
      INSERT INTO automation_run
        (id, trigger_name, source_type, source_account, scope, operation_mode, status,
         started_at, finished_at, error_code, stats_json)
      VALUES (?, ?, ?, ?, ?, 'read_only', 'verified', ?, ?, NULL, '{}')
    `).run(runId, "r82", sourceType, sourceAccount, scope, updatedAt, updatedAt);
    db.prepare(`
      INSERT OR REPLACE INTO projection_scope
        (source_type, source_account, scope, status, last_complete_run_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(sourceType, sourceAccount, scope, status, runId, updatedAt);
    db.prepare(`
      INSERT OR REPLACE INTO source_checkpoint
        (source_type, source_account, scope, cursor_json, last_complete_run_id, updated_at)
      VALUES (?, ?, ?, '{}', ?, ?)
    `).run(sourceType, sourceAccount, scope, runId, updatedAt);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally { db.close(); }
}

function updateProjectionStatus(dbPath, { sourceType, sourceAccount, scope, status }) {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(`
      UPDATE projection_scope SET status = ?
      WHERE source_type = ? AND source_account = ? AND scope = ?
    `).run(status, sourceType, sourceAccount, scope);
  } finally { db.close(); }
}

function seedCurrentEntity(dbPath, {
  sourceType, sourceAccount, scope, entityType, entityKey, payload,
}) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA foreign_keys = OFF");
    db.prepare(`
      INSERT OR REPLACE INTO current_entity
        (source_type, source_account, scope, entity_type, entity_key, content_hash,
         payload_json, evidence_json, first_observed_at, last_verified_at,
         last_event_id, last_run_id, verification_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, 1, 'r82-hostile', 'verified')
    `).run(
      sourceType, sourceAccount, scope, entityType, entityKey,
      "r82-invalid-hash", JSON.stringify(payload),
      new Date((NOW - 60) * 1000).toISOString(),
      new Date((NOW - 60) * 1000).toISOString(),
    );
  } finally { db.close(); }
}

function durableStateFingerprint(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = [
      "automation_run", "observation_event", "source_checkpoint", "current_entity",
      "projection_scope", "scope_commit", "scope_commit_member", "replay_control", "ingestion_lock",
    ];
    return {
      userVersion: Number(db.prepare("PRAGMA user_version").get().user_version),
      rows: Object.fromEntries(tables.map((table) => [
        table,
        db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count,
      ])),
      projections: db.prepare(`
        SELECT source_type, source_account, scope, status, last_complete_run_id, updated_at
        FROM projection_scope ORDER BY source_type, source_account, scope
      `).all(),
      checkpoints: db.prepare(`
        SELECT source_type, source_account, scope, cursor_json, last_complete_run_id, updated_at
        FROM source_checkpoint ORDER BY source_type, source_account, scope
      `).all(),
    };
  } finally { db.close(); }
}

function onceListening(server) {
  if (server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
}

function closeServer(server) {
  if (!server?.listening) return Promise.resolve();
  return new Promise((resolve) => server.close(resolve));
}

function mcpListBody() {
  return JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
}

function mcpCallBody(id = 1) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: ACADEMIC_REFRESH_MCP_TOOL_NAME, arguments: {} },
  });
}

function buildNearLimitPublicObject(config, responseId) {
  const core = academicSuccessFixture();
  const collections = [
    core.currentAdmittedState.moodle.urgentItems,
    core.currentAdmittedState.moodle.nextActions,
  ];
  let sequence = 0;

  const buildWire = () => buildAcademicWireObject({
    academicRefresh: core,
    runtimeBoundary: buildRuntimeBoundary(config, { representations: { moodle: "represented" } }),
  });
  const innerFits = () => {
    try {
      toolResultFromPublicObject(buildWire());
      return true;
    } catch (error) {
      if (error instanceof AcademicRefreshMcpContractError && error.code === "response_limit_exceeded") return false;
      throw error;
    }
  };
  const completeOverflows = () => {
    const result = toolResultFromPublicObject(buildWire());
    return Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: responseId, result }), "utf8")
      > ACADEMIC_REFRESH_MCP_LIMITS.maxToolResultUtf8Bytes;
  };

  for (const collection of collections) {
    while (collection.items.length < 24) {
      collection.items.push(largeAction(sequence, 800));
      collection.total = collection.items.length;
      collection.retained = collection.items.length;
      if (innerFits()) {
        sequence += 1;
        continue;
      }

      collection.items.pop();
      collection.total = collection.items.length;
      collection.retained = collection.items.length;

      let low = 1;
      let high = 800;
      let best = null;
      while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        collection.items.push(largeAction(sequence, middle));
        collection.total = collection.items.length;
        collection.retained = collection.items.length;
        const fits = innerFits();
        collection.items.pop();
        collection.total = collection.items.length;
        collection.retained = collection.items.length;
        if (fits) {
          best = middle;
          low = middle + 1;
        } else {
          high = middle - 1;
        }
      }
      if (best !== null) {
        collection.items.push(largeAction(sequence, best));
        collection.total = collection.items.length;
        collection.retained = collection.items.length;
      }
      assert.equal(completeOverflows(), true,
        "near-limit independent fixture must overflow only after the complete JSON-RPC envelope is added");
      return buildWire();
    }
  }
  throw new Error("R82 near-limit fixture could not reach the complete response boundary");
}

function largeAction(index, textLength) {
  const prefix = "R82_RAW_PROVIDER_SECRET_";
  const text = (prefix + "x".repeat(Math.max(0, textLength))).slice(0, textLength);
  return {
    kind: text,
    id: `r82-action-${index}`,
    courseId: "r82-course",
    courseName: text,
    name: text,
    actionState: text,
    timing: text,
    timestampUnix: NOW,
    opensUnix: NOW,
    effectiveDeadlineUnix: NOW + 60,
    deadlineKind: text,
    completionState: text,
    providerStatus: text,
    sourceQueue: text,
    sourceConflictPresent: false,
  };
}

function independentStagedResponseHarness() {
  const events = [];
  const headers = new Map();
  const res = {
    destroyed: false,
    headersSent: false,
    writableFinished: false,
    socket: { destroyed: false },
    statusCode: 200,
    statusMessage: "OK",
    write(chunk) {
      events.push({ type: "write", chunk: Buffer.from(chunk) });
      this.headersSent = true;
      return true;
    },
    end(chunk, encoding, callback) {
      if (typeof chunk === "function") {
        callback = chunk;
        chunk = undefined;
        encoding = undefined;
      } else if (typeof encoding === "function") {
        callback = encoding;
        encoding = undefined;
      }
      events.push({
        type: "end",
        chunk: chunk === undefined || chunk === null
          ? null
          : Buffer.from(chunk, typeof encoding === "string" ? encoding : undefined),
      });
      this.headersSent = true;
      if (typeof callback === "function") callback();
      return this;
    },
    writeHead(statusCode) {
      events.push({ type: "writeHead", statusCode });
      this.statusCode = statusCode;
      this.headersSent = true;
      return this;
    },
    writeHeader(statusCode) {
      events.push({ type: "writeHeader", statusCode });
      this.statusCode = statusCode;
      this.headersSent = true;
      return this;
    },
    flushHeaders() {
      events.push({ type: "flushHeaders" });
      this.headersSent = true;
    },
    writeContinue(callback) {
      events.push({ type: "writeContinue" });
      if (typeof callback === "function") callback();
    },
    writeProcessing(callback) {
      events.push({ type: "writeProcessing" });
      if (typeof callback === "function") callback();
    },
    writeEarlyHints(_hints, callback) {
      events.push({ type: "writeEarlyHints" });
      if (typeof callback === "function") callback();
    },
    destroy(error) {
      events.push({ type: "destroy", error });
      this.destroyed = true;
      this.socket.destroyed = true;
      return this;
    },
    removeHeader(name) { headers.delete(String(name).toLowerCase()); },
    setHeader(name, value) { headers.set(String(name).toLowerCase(), value); },
    getHeader(name) { return headers.get(String(name).toLowerCase()); },
    getHeaderNames() { return [...headers.keys()]; },
  };
  return { res, events, headers };
}


function reliabilityAdapterFailureWire(config) {
  return buildAdapterFailureWireObject({
    runtimeBoundary: buildRuntimeBoundary(config),
    stage: "database",
    code: "database_unavailable",
    domainCode: "database_read_failed",
  });
}

function reliabilityCoreFailureWire(config) {
  return buildAcademicWireObject({
    runtimeBoundary: buildRuntimeBoundary(config, { representations: { moodle: "represented" } }),
    academicRefresh: {
      version: "academic-refresh-v2",
      outcome: "failed",
      failure: { code: "invalid_input" },
    },
  });
}

function reliabilitySuccessWire(config) {
  return buildAcademicWireObject({
    runtimeBoundary: buildRuntimeBoundary(config, { representations: { moodle: "represented" } }),
    academicRefresh: academicSuccessFixture(),
  });
}

function reliabilityProtocolRequest(port, body, { protocolVersion = "2025-06-18" } = {}) {
  return request({
    port,
    method: "POST",
    pathname: "/mcp",
    headers: {
      Authorization: "Bearer " + KEY,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": protocolVersion,
    },
    body: JSON.stringify(body),
  });
}

async function createReliabilityThrowingSdkServer(rawSentinel) {
  const requestSchema = z.object({
    method: z.literal("jarvis/reliability-internal"),
    params: z.object({}).optional(),
  });
  const sdkServer = new McpServer({
    name: "r82-reliability-sdk",
    version: "1.0.0",
  });
  sdkServer.server.setRequestHandler(requestSchema, async () => {
    throw new Error(rawSentinel);
  });

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    try {
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      installBoundedJsonRpcResponseBuffer(res);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await sdkServer.connect(transport);
      await transport.handleRequest(req, res, parsed);
    } catch {
      if (!res.writableEnded && !res.destroyed) res.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server;
}

function reliabilityMainEnv(port) {
  const env = { ...process.env };
  for (const key of [
    "VU_MOODLE_TOKEN",
    "GOOGLE_CALENDAR_ACCESS_TOKEN", "GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET",
    "GOOGLE_CALENDAR_REFRESH_TOKEN", "GMAIL_READONLY_ACCESS_TOKEN", "GMAIL_OAUTH_CLIENT_ID",
    "GMAIL_OAUTH_CLIENT_SECRET", "GMAIL_READONLY_REFRESH_TOKEN", "GMAIL_ACCESS_TOKEN",
    "GMAIL_REFRESH_TOKEN", "GOOGLE_GMAIL_ACCESS_TOKEN", "GOOGLE_GMAIL_REFRESH_TOKEN",
    "JARVIS_EXTERNAL_WRITE_AUTHORIZED", "JARVIS_ALLOW_WRITES", "JARVIS_ALLOW_EXTERNAL_WRITES",
  ]) delete env[key];
  return {
    ...env,
    ...configEnv({
      JARVIS_DB_PATH: path.resolve(tmpdir(), "r82-listener-failure.sqlite"),
      ACADEMIC_REFRESH_PORT: String(port),
      ACADEMIC_REFRESH_ALLOWED_HOSTS: "localhost,127.0.0.1",
    }),
  };
}

function runReliabilityMainProcess(env, timeoutMs = 5_000) {
  const script = path.join(CORE_ROOT, "src", "mcp", "academic-refresh-server.js");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("R82 main-process witness timeout"));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function parseReliabilityDiagnostics(stderr) {
  return stderr.split(/\r?\n/)
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));
}

function canConnectToLocalPort(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    setTimeout(() => finish(false), 500).unref?.();
  });
}

function createIndependentLifecycleDbFixture() {
  const directory = mkdtempSync(path.join(tmpdir(), "jarvis-r82-lifecycle-"));
  const dbPath = path.join(directory, "world-state.sqlite");
  const nowUnix = Math.floor(Date.now() / 1000);

  const store = openStore(dbPath);
  store.close();
  seedProjection(dbPath, {
    sourceType: "vu_moodle",
    sourceAccount: MOODLE,
    scope: "active_courses",
    status: "verified",
    updatedAt: new Date((nowUnix - 60) * 1000).toISOString(),
  });

  const journal = new DatabaseSync(dbPath, { timeout: 1_000 });
  try {
    journal.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    journal.exec("PRAGMA journal_mode=DELETE");
  } finally {
    journal.close();
  }

  return {
    dbPath,
    nowUnix,
    cleanup() {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function assertIndependentExclusiveDatabaseBusy(dbPath) {
  const db = new DatabaseSync(dbPath, { timeout: 50 });
  let busy = false;
  try {
    db.exec("BEGIN EXCLUSIVE");
    db.exec("ROLLBACK");
  } catch (error) {
    busy = /busy|locked/i.test(String(error?.message || error));
    try { db.exec("ROLLBACK"); } catch {}
  } finally {
    db.close();
  }
  assert.equal(busy, true, "real Worker must hold an observable SQLite reader before termination");
}

function assertIndependentExclusiveDatabaseAvailable(dbPath) {
  const db = new DatabaseSync(dbPath, { timeout: 1_000 });
  try {
    db.exec("BEGIN EXCLUSIVE");
    db.exec("ROLLBACK");
  } finally {
    db.close();
  }
}

async function waitForLifecycleState(predicate, message, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

function startLifecycleAbortableRequest(port, id) {
  let req = null;
  const body = mcpCallBody(id);
  const promise = new Promise((resolve, reject) => {
    req = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/mcp",
      method: "POST",
      headers: {
        Host: "127.0.0.1",
        Authorization: "Bearer " + KEY,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
        "Content-Length": Buffer.byteLength(body, "utf8"),
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        text: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    req.end(body);
  });
  promise.catch(() => {});
  return {
    promise,
    abort() {
      req?.destroy();
    },
  };
}

function lifecycleToolRequest(port, id) {
  const body = mcpCallBody(id);
  return request({
    port,
    method: "POST",
    pathname: "/mcp",
    headers: {
      Authorization: "Bearer " + KEY,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body,
  });
}

function rawIncompleteHeaderRequest(port, partialHeaders, timeoutMs = 3_000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const chunks = [];
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const text = chunks.join("");
      const firstLine = text.split("\r\n", 1)[0] || "";
      const match = /^HTTP\/1\.[01] (\d{3})/.exec(firstLine);
      const boundary = text.indexOf("\r\n\r\n");
      const body = boundary === -1 ? "" : text.slice(boundary + 4);
      let json = null;
      try { json = JSON.parse(body); } catch {}
      resolve({ status: match ? Number(match[1]) : 0, text, body, json });
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(Object.assign(new Error("R82 incomplete-header witness exceeded"), { code: "R82_TIMEOUT" }));
    }, timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(partialHeaders));
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", settle);
    socket.on("close", settle);
    socket.on("error", (error) => {
      if (error.code === "ECONNRESET") settle();
      else {
        clearTimeout(timer);
        reject(error);
      }
    });
  });
}

function rawHttpRequest(port, lines) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const chunks = [];
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(lines.join("\r\n")));
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("error", reject);
    socket.on("end", () => {
      const text = chunks.join("");
      const firstLine = text.split("\r\n", 1)[0] || "";
      const match = /^HTTP\/1\.[01] (\d{3})/.exec(firstLine);
      resolve({ status: match ? Number(match[1]) : 0, text });
    });
  });
}

function request({
  port,
  method,
  pathname,
  headers = {},
  body = null,
}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: pathname,
      method,
      headers: { Host: "127.0.0.1", ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function openHeldBodyRequest(port) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/mcp",
      method: "POST",
      headers: {
        Host: "127.0.0.1",
        Authorization: `Bearer ${KEY}`,
        "Content-Type": "application/json",
        "Content-Length": "128",
      },
    });
    req.on("error", (error) => {
      if (error.code !== "ECONNRESET") reject(error);
    });
    req.write("{");
    setTimeout(() => resolve(req), 25);
  });
}
