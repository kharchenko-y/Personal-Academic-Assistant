import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as z from "zod/v4";
import {
  admitHeaders,
  createAcademicRefreshHttpServer,
  createAcademicRefreshMcpApp,
  executeAcademicRefreshTool,
  installBoundedJsonRpcResponseBuffer,
  installServerTerminalErrorHandler,
  runRequestWorker,
  validateRequestStructure,
} from "../src/mcp/academic-refresh-server.js";
import {
  ACADEMIC_REFRESH_MCP_LIMITS,
  buildAcademicWireObjectV3 as buildAcademicWireObject,
  buildAdapterFailureWireObjectV3 as buildAdapterFailureWireObject,
  buildRuntimeBoundary,
  toolResultFromPublicObjectV3 as toolResultFromPublicObject,
} from "../src/mcp/academic-refresh-contract.js";
import { workerRuntimeConfig } from "../src/mcp/academic-refresh-config.js";
import { openStore } from "../src/store.js";

function config(overrides = {}) {
  return {
    dbPath: process.platform === "win32" ? "C:\\tmp\\jarvis.sqlite" : "/tmp/jarvis.sqlite",
    moodleAccount: "emokymai.vu.lt",
    calendarMode: "disabled",
    calendarAccount: null,
    gmailMode: "disabled",
    gmailAccount: null,
    mcpKey: "k".repeat(32),
    allowedHosts: ["127.0.0.1", "localhost"],
    port: 3100,
    storeRole: "test",
    runningSha: "unknown",
    instanceId: "test",
    bindingSetId: "0123456789abcdef01234567",
    horizonDays: 14,
    ...overrides,
  };
}

function representedBoundary(cfg = config()) {
  return buildRuntimeBoundary(cfg, {
    representations: { moodle: "represented", calendar: "disabled", gmail: "disabled" },
  });
}

function coreFailureWire(cfg = config()) {
  return buildAcademicWireObject({
    runtimeBoundary: representedBoundary(cfg),
    academicRefresh: { version: "academic-refresh-v2", outcome: "failed", failure: { code: "invalid_input" } },
  });
}

function adapterFailureWire(cfg = config()) {
  return buildAdapterFailureWireObject({
    runtimeBoundary: buildRuntimeBoundary(cfg),
    stage: "database",
    code: "database_unavailable",
    domainCode: "database_read_failed",
  });
}

function coreSuccessWire(cfg = config()) {
  return buildAcademicWireObject({
    runtimeBoundary: representedBoundary(cfg),
    academicRefresh: largeAcademicRefresh(1),
  });
}

test("tool handler serializes structured/text from same validated public object", async () => {
  const cfg = config();
  const result = await executeAcademicRefreshTool({
    args: {},
    config: cfg,
    deadlineAtMs: 20_000,
    requestEvaluationUnix: 10,
    nowMs: () => 10_000,
    workerRunner: async () => coreFailureWire(cfg),
  });
  assert.equal(result.isError, true);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.equal(result.content[0].text, JSON.stringify(result.structuredContent));
  assert.equal(result.structuredContent.runtimeBoundary.databaseOriginAttestation, "not_proven");
  assert.equal(result.structuredContent.runtimeBoundary.sourceBindings[0].representation, "represented");
});

test("tool handler maps Worker/deadline failure to finite sanitized adapter failure", async () => {
  const cfg = config();
  const result = await executeAcademicRefreshTool({
    args: {},
    config: cfg,
    deadlineAtMs: 9_999,
    requestEvaluationUnix: 10,
    nowMs: () => 10_000,
    workerRunner: async () => { throw new Error("SECRET_STACK_SENTINEL"); },
  });
  const parsed = JSON.parse(result.content[0].text);
  assert.equal(result.isError, true);
  assert.deepEqual(parsed.failure, {
    stage: "deadline",
    code: "request_deadline_exceeded",
    domainCode: null,
  });
  assert.equal(parsed.runtimeBoundary.sourceBindings[0].representation, "not_evaluated");
  assert.equal(result.content[0].text.includes("SECRET_STACK_SENTINEL"), false);
});

test("/healthz is liveness/version only and never runs Worker", async () => {
  let workerCalls = 0;
  const cfg = config();
  const app = createAcademicRefreshMcpApp({
    config: cfg,
    workerRunner: async () => { workerCalls += 1; return coreFailureWire(cfg); },
    logger: () => {},
  });
  const server = await listen(app);
  try {
    const response = await fetch(server.url + "/healthz");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ok: true,
      service: "jarvis-academic-refresh",
      version: "academic-refresh-mcp-adapter-v3",
    });
    assert.equal(workerCalls, 0);
  } finally {
    await close(server.server);
  }
});

test("host and bearer rejection happen before tool/Worker execution", async () => {
  let workerCalls = 0;
  const cfg = config();
  const app = createAcademicRefreshMcpApp({
    config: cfg,
    workerRunner: async () => { workerCalls += 1; return coreFailureWire(cfg); },
    logger: () => {},
  });
  const server = await listen(app);
  try {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const wrongHost = await rawRequest(server.server.address().port, {
      host: "evil.test",
      authorization: "Bearer " + cfg.mcpKey,
      body,
    });
    assert.equal(wrongHost.status, 403);
    assert.equal(JSON.parse(wrongHost.body).error.data.failureCode, "host_not_allowed");

    const wrongAuth = await rawRequest(server.server.address().port, {
      host: "127.0.0.1",
      authorization: "Bearer wrong",
      body,
    });
    assert.equal(wrongAuth.status, 401);
    assert.equal(workerCalls, 0);
  } finally {
    await close(server.server);
  }
});

test("incoming Host authority is lowercase-exact with optional numeric port", async () => {
  let workerCalls = 0;
  const cfg = config();
  const app = createAcademicRefreshMcpApp({
    config: cfg,
    workerRunner: async () => { workerCalls += 1; return coreFailureWire(cfg); },
    logger: () => {},
  });
  const server = await listen(app);
  const port = server.server.address().port;
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  try {
    for (const host of ["LOCALHOST", "LocalHost:" + port]) {
      const response = await rawRequest(port, {
        host,
        authorization: "Bearer " + cfg.mcpKey,
        body,
      });
      assert.equal(response.status, 403);
      assert.equal(JSON.parse(response.body).error.data.failureCode, "host_not_allowed");
    }

    const lowercaseWithPort = await rawRequest(port, {
      host: "localhost:" + port,
      authorization: "Bearer " + cfg.mcpKey,
      body,
    });
    assert.notEqual(lowercaseWithPort.status, 403);
    assert.equal(workerCalls, 0);
  } finally {
    await close(server.server);
  }
});

test("Origin, compressed body and non-JSON media have distinct finite failures", async () => {
  const cfg = config();
  const app = createAcademicRefreshMcpApp({ config: cfg, logger: () => {} });
  const server = await listen(app);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  try {
    const origin = await rawRequest(server.server.address().port, {
      host: "127.0.0.1", authorization: "Bearer " + cfg.mcpKey, body,
      extraHeaders: { Origin: "https://example.test" },
    });
    assert.equal(origin.status, 403);
    assert.equal(JSON.parse(origin.body).error.data.failureCode, "origin_not_allowed");

    const encoded = await rawRequest(server.server.address().port, {
      host: "127.0.0.1", authorization: "Bearer " + cfg.mcpKey, body,
      extraHeaders: { "Content-Encoding": "gzip" },
    });
    assert.equal(encoded.status, 415);
    assert.equal(JSON.parse(encoded.body).error.data.failureCode, "content_encoding_not_allowed");

    const media = await rawRequest(server.server.address().port, {
      host: "127.0.0.1", authorization: "Bearer " + cfg.mcpKey, body,
      contentType: "text/plain",
    });
    assert.equal(media.status, 415);
    assert.equal(JSON.parse(media.body).error.data.failureCode, "unsupported_media_type");
  } finally {
    await close(server.server);
  }
});

test("duplicate sensitive headers and malformed Host grammar fail closed", () => {
  const cfg = config();
  const duplicate = admitHeaders({
    rawHeaders: ["Host", "127.0.0.1", "Authorization", "Bearer a", "authorization", "Bearer b"],
  }, cfg.allowedHosts);
  assert.equal(duplicate.code, "request_structure_invalid");

  const malformed = admitHeaders({
    rawHeaders: ["Host", "user@127.0.0.1"],
  }, cfg.allowedHosts);
  assert.equal(malformed.code, "host_not_allowed");

  const tooMany = [];
  for (let index = 0; index < 65; index += 1) tooMany.push("X-Test-" + index, "1");
  const overflow = admitHeaders({ rawHeaders: tooMany }, cfg.allowedHosts);
  assert.equal(overflow.code, "request_headers_too_large");
});

test("JSON structural preflight enforces depth, nodes, keys, arrays and strings", () => {
  assert.equal(validateRequestStructure({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }), true);

  let deep = {};
  let cursor = deep;
  for (let index = 0; index < 34; index += 1) {
    cursor.next = {};
    cursor = cursor.next;
  }
  assert.equal(validateRequestStructure(deep), false);

  assert.equal(validateRequestStructure({ values: Array.from({ length: 257 }, () => 1) }), false);
  assert.equal(validateRequestStructure({ text: "x".repeat(16_385) }), false);
  assert.equal(validateRequestStructure(Object.fromEntries(
    Array.from({ length: 129 }, (_, index) => ["k" + index, index]),
  )), false);
});

test("body overflow and invalid request structure are finite before MCP dispatch", async () => {
  let workerCalls = 0;
  const cfg = config();
  const app = createAcademicRefreshMcpApp({
    config: cfg,
    workerRunner: async () => { workerCalls += 1; return coreFailureWire(cfg); },
    logger: () => {},
  });
  const server = await listen(app);
  try {
    const overflow = await rawRequest(server.server.address().port, {
      host: "127.0.0.1",
      authorization: "Bearer " + cfg.mcpKey,
      body: JSON.stringify({ padding: "x".repeat(70_000) }),
    });
    assert.equal(overflow.status, 413);
    assert.equal(JSON.parse(overflow.body).error.data.failureCode, "request_body_too_large");

    const structural = await rawRequest(server.server.address().port, {
      host: "127.0.0.1",
      authorization: "Bearer " + cfg.mcpKey,
      body: JSON.stringify(Array.from({ length: 2 }, () => ({ jsonrpc: "2.0" }))),
    });
    assert.equal(structural.status, 400);
    assert.equal(JSON.parse(structural.body).error.data.failureCode, "request_structure_invalid");
    assert.equal(workerCalls, 0);
  } finally {
    await close(server.server);
  }
});

test("unknown tool arguments fail before Worker", async () => {
  let workerCalls = 0;
  const cfg = config();
  const app = createAcademicRefreshMcpApp({
    config: cfg,
    workerRunner: async () => { workerCalls += 1; return coreFailureWire(cfg); },
    logger: () => {},
  });
  const server = await listen(app);
  try {
    const request = await rawRequest(server.server.address().port, {
      host: "127.0.0.1",
      authorization: "Bearer " + cfg.mcpKey,
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "jarvis_academic_refresh", arguments: { account: "forbidden" } },
      }),
    });
    assert.equal(request.status, 400);
    assert.equal(JSON.parse(request.body).error.data.failureCode, "request_structure_invalid");
    assert.equal(workerCalls, 0);
  } finally {
    await close(server.server);
  }
});


test("real locked MCP SDK protocol errors are sanitized at the final response boundary", async () => {
  const cfg = config();
  const app = createAcademicRefreshMcpApp({ config: cfg, logger: () => {} });
  const server = await listen(app);
  const port = server.server.address().port;
  try {
    const schemaSentinel = "SDK_SCHEMA_SECRET_SENTINEL";
    const invalidSchema = await mcpProtocolRequest(port, cfg, {
      jsonrpc: "2.0",
      id: "schema-id",
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: { reflected: schemaSentinel }, version: "1.0.0" },
      },
    });
    const invalidEnvelope = JSON.parse(invalidSchema.body);
    assert.equal(invalidEnvelope.jsonrpc, "2.0");
    assert.equal(invalidEnvelope.id, "schema-id");
    assert.equal(invalidEnvelope.error.code, -32603);
    assert.equal(invalidEnvelope.error.data.failureCode, "internal_transport_error");
    assert.equal(invalidSchema.body.includes(schemaSentinel), false);
    assert.equal(invalidSchema.body.includes("Zod"), false);
    assert.equal(invalidSchema.body.includes("AJV"), false);

    const versionSentinel = "UNSUPPORTED_PROTOCOL_VERSION_SECRET_SENTINEL";
    const unsupportedVersion = await mcpProtocolRequest(port, cfg, {
      jsonrpc: "2.0",
      id: "version-id",
      method: "tools/list",
      params: {},
    }, { protocolVersion: versionSentinel });
    const versionEnvelope = JSON.parse(unsupportedVersion.body);
    assert.equal(versionEnvelope.jsonrpc, "2.0");
    assert.equal(versionEnvelope.id, null);
    assert.equal(versionEnvelope.error.code, -32000);
    assert.equal(versionEnvelope.error.data.failureCode, "request_structure_invalid");
    assert.equal(unsupportedVersion.body.includes(versionSentinel), false);

    const methodSentinel = "unsupported_method_secret_sentinel";
    const unknownMethod = await mcpProtocolRequest(port, cfg, {
      jsonrpc: "2.0",
      id: "method-id",
      method: "jarvis/" + methodSentinel,
      params: {},
    });
    const methodEnvelope = JSON.parse(unknownMethod.body);
    assert.equal(methodEnvelope.jsonrpc, "2.0");
    assert.equal(methodEnvelope.id, "method-id");
    assert.equal(methodEnvelope.error.code, -32601);
    assert.equal(methodEnvelope.error.data.failureCode, "method_not_allowed");
    assert.equal(unknownMethod.body.includes(methodSentinel), false);
    assert.ok(Buffer.byteLength(unknownMethod.body, "utf8") < 1_024);
  } finally {
    await close(server.server);
  }
});

test("real locked MCP SDK internal handler error is sanitized without raw exception text", async () => {
  const cfg = config();
  const rawSentinel = "SDK_INTERNAL_SECRET_SENTINEL";
  const server = await listenThrowingSdkHandler(rawSentinel);
  try {
    const response = await mcpProtocolRequest(server.server.address().port, cfg, {
      jsonrpc: "2.0",
      id: 41,
      method: "jarvis/internal-test",
      params: {},
    });
    const envelope = JSON.parse(response.body);
    assert.equal(envelope.jsonrpc, "2.0");
    assert.equal(envelope.id, 41);
    assert.equal(envelope.error.code, -32603);
    assert.equal(envelope.error.message, "Internal transport error");
    assert.deepEqual(envelope.error.data, { failureCode: "internal_transport_error" });
    assert.equal(response.body.includes(rawSentinel), false);
    assert.equal(response.body.includes("stack"), false);
    assert.equal(response.body.includes("cause"), false);
    assert.ok(Buffer.byteLength(response.body, "utf8") < ACADEMIC_REFRESH_MCP_LIMITS.maxToolResultUtf8Bytes);
  } finally {
    await close(server.server);
  }
});

test("successful initialize, tools/list and tool responses remain interoperable after sanitization", async () => {
  const cfg = config();
  let workerCalls = 0;
  const app = createAcademicRefreshMcpApp({
    config: cfg,
    logger: () => {},
    workerRunner: async () => {
      workerCalls += 1;
      return coreSuccessWire(cfg);
    },
  });
  const server = await listen(app);
  const port = server.server.address().port;
  try {
    const initialize = await mcpProtocolRequest(port, cfg, {
      jsonrpc: "2.0",
      id: 51,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "jarvis-test", version: "1.0.0" },
      },
    });
    const initializeEnvelope = JSON.parse(initialize.body);
    assert.equal(initializeEnvelope.jsonrpc, "2.0");
    assert.equal(initializeEnvelope.id, 51);
    assert.ok(initializeEnvelope.result);
    assert.equal(initializeEnvelope.error, undefined);

    const list = await mcpProtocolRequest(port, cfg, {
      jsonrpc: "2.0",
      id: 52,
      method: "tools/list",
      params: {},
    });
    const listEnvelope = JSON.parse(list.body);
    assert.equal(listEnvelope.jsonrpc, "2.0");
    assert.equal(listEnvelope.id, 52);
    assert.equal(listEnvelope.error, undefined);
    assert.ok(listEnvelope.result.tools.some((tool) => tool.name === "jarvis_academic_refresh"));

    const tool = await mcpToolRequest(port, cfg, 53);
    const toolEnvelope = JSON.parse(tool.body);
    assert.equal(toolEnvelope.jsonrpc, "2.0");
    assert.equal(toolEnvelope.id, 53);
    assert.equal(toolEnvelope.error, undefined);
    assert.equal(toolEnvelope.result.isError, false);
    assert.equal(toolEnvelope.result.structuredContent.academicRefresh.outcome, "success");
    assert.equal(workerCalls, 1);
  } finally {
    await close(server.server);
  }
});

test("main launch occupied-port failure is finite, sanitized and unsuccessful", async () => {
  const occupied = net.createServer();
  await new Promise((resolve, reject) => {
    occupied.once("error", reject);
    occupied.listen(0, "127.0.0.1", resolve);
  });
  const port = occupied.address().port;
  const dbPath = path.join(os.tmpdir(), "jarvis-mcp-listen-failure.sqlite");
  try {
    const result = await runAcademicRefreshMain(mainServerEnv(port, dbPath));
    assert.notEqual(result.code, 0);
    assert.equal(result.signal, null);
    assert.equal(result.stdout.includes("jsonrpc"), false);
    assert.equal(result.stderr.includes("jsonrpc"), false);
    assert.equal(result.stderr.includes("EADDRINUSE"), false);
    assert.equal(result.stderr.includes("Error:"), false);
    assert.equal(result.stderr.includes("syscall"), false);
    assert.equal(result.stderr.includes("127.0.0.1"), false);

    const records = parseDiagnosticRecords(result.stderr);
    assert.equal(records.some((record) => record.event === "mcp_server_started"), false);
    const failure = records.find((record) => record.event === "mcp_server_start_failed");
    assert.ok(failure);
    assert.equal(failure.terminalCode, "server_listen_failed");
  } finally {
    await new Promise((resolve) => occupied.close(resolve));
  }
});

test("post-launch server terminal errors fail closed with finite local diagnostics", async () => {
  const cfg = config();
  const records = [];
  let failures = 0;
  const app = createAcademicRefreshMcpApp({ config: cfg, logger: () => {} });
  const server = createAcademicRefreshHttpServer(app);
  const terminal = installServerTerminalErrorHandler(server, {
    config: cfg,
    logger: (record) => records.push(record),
    onFailure: () => { failures += 1; },
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  assert.equal(terminal.markStarted(), true);

  server.emit("error", Object.assign(new Error("RAW_RUNTIME_SERVER_SECRET"), {
    code: "RAW_RUNTIME_CODE",
    syscall: "RAW_SYSCALL",
  }));
  await waitFor(() => !server.listening);

  assert.equal(failures, 1);
  assert.equal(terminal.isTerminal(), true);
  assert.equal(records.length, 1);
  assert.deepEqual(records[0], {
    event: "mcp_server_terminal_error",
    adapterVersion: "academic-refresh-mcp-adapter-v3",
    wireVersion: "academic-refresh-mcp-wire-v3",
    academicRefreshVersion: "academic-refresh-v2",
    runningSha: cfg.runningSha,
    storeRoleConfigured: cfg.storeRole,
    storeRoleAttestation: "not_proven",
    bindingSetId: cfg.bindingSetId,
    terminalCode: "server_runtime_error",
    durationMs: 0,
    activeRequests: 0,
  });
  const serialized = JSON.stringify(records);
  assert.equal(serialized.includes("RAW_RUNTIME_SERVER_SECRET"), false);
  assert.equal(serialized.includes("RAW_RUNTIME_CODE"), false);
  assert.equal(serialized.includes("RAW_SYSCALL"), false);
});

test("process-local recovery diagnostics distinguish evaluation from response completion", async () => {
  const cfg = config();
  const records = [];
  let mode = "adapter_failure";
  const app = createAcademicRefreshMcpApp({
    config: cfg,
    logger: (record) => records.push(record),
    workerRunner: async () => {
      if (mode === "adapter_failure") return adapterFailureWire(cfg);
      if (mode === "core_failure") return coreFailureWire(cfg);
      return coreSuccessWire(cfg);
    },
  });

  const initial = app.locals.academicRefreshRecoveryDiagnostics.snapshot();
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

  const server = await listen(app);
  const port = server.server.address().port;
  try {
    const adapterResponse = await mcpToolRequest(port, cfg, 61);
    assert.equal(adapterResponse.status, 200);
    let snapshot = app.locals.academicRefreshRecoveryDiagnostics.snapshot();
    assert.equal(snapshot.latestEvaluationClass, "adapter_failure");
    assert.equal(snapshot.latestAdapterStage, "database");
    assert.equal(snapshot.latestAdapterCode, "database_unavailable");
    assert.equal(snapshot.consecutiveFailures, 1);
    assert.equal(snapshot.latestFailureClass, "adapter_failure");
    assert.ok(Number.isSafeInteger(snapshot.lastSuccessfulResponseCompletion));
    const adapterFailureCompletedAt = snapshot.lastSuccessfulResponseCompletion;
    const adapterLog = records.at(-1);
    assert.equal(adapterLog.evaluationClass, "adapter_failure");
    assert.equal(adapterLog.terminalCode, "database_unavailable");
    assert.notEqual(adapterLog.terminalCode, "completed");

    mode = "core_failure";
    for (let index = 0; index < 9; index += 1) {
      const response = await mcpToolRequest(port, cfg, 70 + index);
      assert.equal(response.status, 200);
    }
    snapshot = app.locals.academicRefreshRecoveryDiagnostics.snapshot();
    assert.equal(snapshot.latestEvaluationClass, "core_failure");
    assert.equal(snapshot.latestCoreFailureCode, "invalid_input");
    assert.equal(snapshot.consecutiveFailures, 8);
    assert.equal(snapshot.latestFailureClass, "core_failure");
    assert.equal(snapshot.operatorDisposition, "operator_review_required");
    assert.ok(snapshot.lastSuccessfulResponseCompletion >= adapterFailureCompletedAt);
    const coreLog = records.at(-1);
    assert.equal(coreLog.evaluationClass, "core_failure");
    assert.equal(coreLog.coreFailureCode, "invalid_input");
    assert.equal(coreLog.terminalCode, "core_failure");
    assert.notEqual(coreLog.terminalCode, "completed");

    mode = "success";
    const successResponse = await mcpToolRequest(port, cfg, 90);
    assert.equal(successResponse.status, 200);
    snapshot = app.locals.academicRefreshRecoveryDiagnostics.snapshot();
    assert.equal(snapshot.latestEvaluationClass, "success");
    assert.equal(snapshot.latestResponseCompletion, "completed");
    assert.equal(snapshot.consecutiveFailures, 0);
    assert.equal(snapshot.latestFailureClass, null);
    assert.equal(snapshot.operatorDisposition, "none");
    assert.ok(Number.isSafeInteger(snapshot.lastSuccessfulEvaluation));
    assert.ok(Number.isSafeInteger(snapshot.lastSuccessfulResponseCompletion));

    const allowedKeys = new Set([
      "event", "adapterVersion", "wireVersion", "academicRefreshVersion", "runningSha",
      "storeRoleConfigured", "storeRoleAttestation", "bindingSetId", "terminalCode",
      "evaluationClass", "adapterStage", "adapterCode", "coreFailureCode", "responseCompletion",
      "lastSuccessfulEvaluation", "lastSuccessfulResponseCompletion", "consecutiveFailures",
      "latestFailureClass", "operatorDisposition", "durationMs", "activeRequests",
    ]);
    for (const record of records) {
      for (const key of Object.keys(record)) assert.equal(allowedKeys.has(key), true, key);
    }
    const serialized = JSON.stringify(records);
    for (const sentinel of [cfg.dbPath, cfg.mcpKey, cfg.moodleAccount, "RAW_", "SECRET"]) {
      assert.equal(serialized.includes(sentinel), false);
    }

    const freshApp = createAcademicRefreshMcpApp({ config: cfg, logger: () => {} });
    const fresh = freshApp.locals.academicRefreshRecoveryDiagnostics.snapshot();
    assert.equal(fresh.latestEvaluationClass, "unknown");
    assert.equal(fresh.latestResponseCompletion, "unknown");
    assert.equal(fresh.lastSuccessfulEvaluation, null);
    assert.equal(fresh.lastSuccessfulResponseCompletion, null);
    assert.equal(fresh.consecutiveFailures, 0);
    assert.equal(fresh.latestFailureClass, null);
    assert.equal(fresh.operatorDisposition, "none");
  } finally {
    await close(server.server);
  }
});

test("disconnected accepted tool call records connection closure without claiming response completion", async () => {
  const cfg = config();
  const records = [];
  let workerCalls = 0;
  let resolveWorker;
  const app = createAcademicRefreshMcpApp({
    config: cfg,
    logger: (record) => records.push(record),
    workerRunner: async () => {
      workerCalls += 1;
      return new Promise((resolve) => { resolveWorker = resolve; });
    },
  });
  const server = await listen(app);
  const client = startAbortableMcpRequest(server.server.address().port, cfg, 101);
  try {
    await waitFor(() => workerCalls === 1);
    client.abort();
    await waitFor(() =>
      app.locals.academicRefreshRecoveryDiagnostics.snapshot().latestResponseCompletion
        === "connection_closed_before_completion");

    let snapshot = app.locals.academicRefreshRecoveryDiagnostics.snapshot();
    assert.equal(snapshot.lastSuccessfulResponseCompletion, null);
    const closureLog = records.find((record) =>
      record.responseCompletion === "connection_closed_before_completion");
    assert.ok(closureLog);
    assert.equal(closureLog.terminalCode, "connection_closed_before_completion");
    assert.equal(closureLog.lastSuccessfulResponseCompletion, null);

    resolveWorker(coreSuccessWire(cfg));
    await Promise.allSettled([client.promise]);
    await waitFor(() =>
      app.locals.academicRefreshRecoveryDiagnostics.snapshot().latestEvaluationClass === "success");
    snapshot = app.locals.academicRefreshRecoveryDiagnostics.snapshot();
    assert.ok(Number.isSafeInteger(snapshot.lastSuccessfulEvaluation));
    assert.equal(snapshot.lastSuccessfulResponseCompletion, null);
    assert.equal(snapshot.latestResponseCompletion, "connection_closed_before_completion");
  } finally {
    resolveWorker?.(coreSuccessWire(cfg));
    await Promise.allSettled([client.promise]);
    await close(server.server);
  }
});

test("complete JSON-RPC response buffer replaces overflow instead of truncating", () => {
  const ended = [];
  const headers = new Map();
  const res = {
    destroyed: false,
    headersSent: false,
    writableFinished: false,
    statusCode: 200,
    statusMessage: "OK",
    write(chunk) { ended.push(Buffer.from(chunk)); return true; },
    end(chunk, encoding, callback) {
      if (typeof chunk === "function") callback = chunk;
      else if (chunk !== undefined && chunk !== null) ended.push(Buffer.from(chunk, typeof encoding === "string" ? encoding : undefined));
      if (typeof callback === "function") callback();
      return this;
    },
    writeHead(statusCode) { this.statusCode = statusCode; this.headersSent = true; return this; },
    flushHeaders() { this.headersSent = true; },
    removeHeader(name) { headers.delete(String(name).toLowerCase()); },
    setHeader(name, value) { headers.set(String(name).toLowerCase(), value); },
    getHeader(name) { return headers.get(String(name).toLowerCase()); },
    getHeaderNames() { return [...headers.keys()]; },
    destroy() { this.destroyed = true; },
  };
  installBoundedJsonRpcResponseBuffer(res, { commitScheduler: (fn) => fn() });
  res.write("x".repeat(ACADEMIC_REFRESH_MCP_LIMITS.maxToolResultUtf8Bytes + 1));
  res.end();
  const body = Buffer.concat(ended).toString("utf8");
  assert.equal(res.statusCode, 500);
  assert.equal(JSON.parse(body).error.data.failureCode, "response_limit_exceeded");
  assert.ok(Buffer.byteLength(body, "utf8") < ACADEMIC_REFRESH_MCP_LIMITS.maxToolResultUtf8Bytes);
});

test("staged response owns writeHeader alias and informational methods until acceptance", () => {
  const harness = stagedResponseHarness();
  let commit = null;
  installBoundedJsonRpcResponseBuffer(harness.res, {
    commitScheduler(fn) { commit = fn; },
  });

  harness.res.writeHeader(202, { "X-Staged": "yes" });
  harness.res.flushHeaders();
  harness.res.writeContinue();
  harness.res.writeProcessing();
  harness.res.writeEarlyHints({ link: "</style.css>; rel=preload; as=style" });
  harness.res.write("body");
  harness.res.end("-tail");

  assert.equal(harness.events.length, 0);
  assert.equal(harness.res.headersSent, false);
  assert.equal(harness.headers.get("x-staged"), "yes");
  assert.equal(typeof commit, "function");

  commit();

  assert.deepEqual(harness.events.map((event) => event.type), ["write", "end"]);
  assert.equal(Buffer.concat(harness.events
    .filter((event) => event.chunk)
    .map((event) => event.chunk)).toString("utf8"), "body-tail");
  assert.equal(harness.events.some((event) => event.type === "writeContinue"), false);
  assert.equal(harness.events.some((event) => event.type === "writeProcessing"), false);
  assert.equal(harness.events.some((event) => event.type === "writeEarlyHints"), false);
});

test("staged framework destroy(error) discards partial output and emits sanitized terminal failure", () => {
  const harness = stagedResponseHarness();
  installBoundedJsonRpcResponseBuffer(harness.res, { commitScheduler: () => {} });

  harness.res.write("PARTIAL_SDK_PAYLOAD");
  harness.res.destroy(new Error("RAW_FRAMEWORK_SECRET_SENTINEL"));

  const wireBytes = Buffer.concat(harness.events
    .filter((event) => event.chunk)
    .map((event) => event.chunk)).toString("utf8");
  assert.equal(harness.res.statusCode, 500);
  assert.equal(wireBytes.includes("PARTIAL_SDK_PAYLOAD"), false);
  assert.equal(wireBytes.includes("RAW_FRAMEWORK_SECRET_SENTINEL"), false);
  assert.equal(JSON.parse(wireBytes).error.data.failureCode, "internal_transport_error");
  assert.equal(harness.events.some((event) => event.type === "destroy" && event.error), false);
});

test("stale queued commit cannot override sanitized staged destroy fallback", () => {
  const harness = stagedResponseHarness();
  let queuedCommit = null;
  installBoundedJsonRpcResponseBuffer(harness.res, {
    commitScheduler(fn) { queuedCommit = fn; },
  });

  harness.res.write("PARTIAL_STAGED_SDK_PAYLOAD");
  harness.res.end("-TAIL");
  assert.equal(typeof queuedCommit, "function");
  assert.equal(harness.events.length, 0);

  harness.res.destroy(new Error("RAW_FRAMEWORK_SECRET_SENTINEL"));

  const sanitizedBeforeQueuedCommit = Buffer.concat(harness.events
    .filter((event) => event.chunk)
    .map((event) => event.chunk)).toString("utf8");
  assert.equal(harness.res.statusCode, 500);
  assert.equal(JSON.parse(sanitizedBeforeQueuedCommit).error.data.failureCode, "internal_transport_error");
  assert.equal(sanitizedBeforeQueuedCommit.includes("PARTIAL_STAGED_SDK_PAYLOAD"), false);
  assert.equal(sanitizedBeforeQueuedCommit.includes("RAW_FRAMEWORK_SECRET_SENTINEL"), false);
  assert.equal(harness.events.some((event) => event.type === "destroy"), false);

  const eventsBeforeQueuedCommit = harness.events.map((event) => ({
    type: event.type,
    chunk: event.chunk ? event.chunk.toString("utf8") : null,
  }));
  queuedCommit();
  const eventsAfterQueuedCommit = harness.events.map((event) => ({
    type: event.type,
    chunk: event.chunk ? event.chunk.toString("utf8") : null,
  }));

  assert.deepEqual(eventsAfterQueuedCommit, eventsBeforeQueuedCommit);
  assert.equal(harness.events.some((event) => event.type === "destroy"), false);
});

test("staged destroy on an already failed socket closes deliberately without false JSON success", () => {
  const harness = stagedResponseHarness();
  installBoundedJsonRpcResponseBuffer(harness.res, { commitScheduler: () => {} });
  harness.res.socket.destroyed = true;

  harness.res.write("NEVER_COMMIT");
  harness.res.destroy(new Error("SOCKET_FAILURE_SECRET"));

  assert.deepEqual(harness.events.map((event) => event.type), ["destroy"]);
  assert.equal(harness.events[0].error, undefined);
});

test("real Node HTTP exposes >64 headers to userland and rejects before Worker", async () => {
  let workerCalls = 0;
  const cfg = config();
  const app = createAcademicRefreshMcpApp({
    config: cfg,
    workerRunner: async () => { workerCalls += 1; return coreFailureWire(cfg); },
    logger: () => {},
  });
  const server = await listen(app);
  const port = server.server.address().port;
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  try {
    const headers = [
      "Host: localhost",
      "Authorization: Bearer " + cfg.mcpKey,
      "Content-Type: application/json",
      "Content-Length: " + Buffer.byteLength(body, "utf8"),
      "Connection: close",
      ...Array.from({ length: 60 }, (_, index) => "X-Small-" + index + ": 1"),
    ];
    assert.equal(headers.length, 65);
    const response = await rawSocketHttpRequest(port, buildRawHttpRequest(headers, body));
    assert.equal(response.status, 431);
    assert.equal(JSON.parse(response.body).error.data.failureCode, "request_headers_too_large");
    assert.equal(workerCalls, 0);
  } finally {
    await close(server.server);
  }
});

test("real Node HTTP sees sensitive duplicate after header 64 and never reaches Worker", async () => {
  let workerCalls = 0;
  const cfg = config();
  const app = createAcademicRefreshMcpApp({
    config: cfg,
    workerRunner: async () => { workerCalls += 1; return coreFailureWire(cfg); },
    logger: () => {},
  });
  const server = await listen(app);
  const port = server.server.address().port;
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  try {
    const first64 = [
      ...Array.from({ length: 58 }, (_, index) => "X-Prefix-" + index + ": 1"),
      "Content-Type: application/json",
      "Content-Length: " + Buffer.byteLength(body, "utf8"),
      "Accept: application/json, text/event-stream",
      "Connection: close",
      "Host: localhost",
      "Authorization: Bearer " + cfg.mcpKey,
    ];
    assert.equal(first64.length, 64);
    const headers = [...first64, "Authorization: Bearer duplicate-after-64"];
    const response = await rawSocketHttpRequest(port, buildRawHttpRequest(headers, body));
    assert.equal(response.status, 431);
    assert.equal(JSON.parse(response.body).error.data.failureCode, "request_headers_too_large");
    assert.equal(workerCalls, 0);
  } finally {
    await close(server.server);
  }
});

test("real Node HTTP preserves late Host and Authorization authority at the 64-header boundary", async () => {
  let workerCalls = 0;
  const cfg = config();
  const app = createAcademicRefreshMcpApp({
    config: cfg,
    workerRunner: async () => { workerCalls += 1; return coreFailureWire(cfg); },
    logger: () => {},
  });
  const server = await listen(app);
  const port = server.server.address().port;
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  try {
    const headers = [
      ...Array.from({ length: 58 }, (_, index) => "X-Late-" + index + ": 1"),
      "Content-Type: application/json",
      "Content-Length: " + Buffer.byteLength(body, "utf8"),
      "Accept: application/json, text/event-stream",
      "Connection: close",
      "Host: localhost",
      "Authorization: Bearer " + cfg.mcpKey,
    ];
    assert.equal(headers.length, 64);
    const response = await rawSocketHttpRequest(port, buildRawHttpRequest(headers, body));
    assert.notEqual(response.status, 401);
    assert.notEqual(response.status, 403);
    assert.notEqual(response.status, 431);
    assert.equal(workerCalls, 0);
  } finally {
    await close(server.server);
  }
});

test("Expect 100-continue is rejected pre-application with no interim 100 and no Worker", async () => {
  let workerCalls = 0;
  const cfg = config();
  const app = createAcademicRefreshMcpApp({
    config: cfg,
    workerRunner: async () => { workerCalls += 1; return coreFailureWire(cfg); },
    logger: () => {},
  });
  const server = await listen(app);
  const port = server.server.address().port;
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  try {
    const response = await rawSocketHttpRequest(port, buildRawHttpRequest([
      "Host: localhost",
      "Authorization: Bearer " + cfg.mcpKey,
      "Content-Type: application/json",
      "Content-Length: " + Buffer.byteLength(body, "utf8"),
      "Expect: 100-continue",
      "Connection: close",
    ], body));
    assert.equal(response.status, 417);
    assert.equal(response.raw.includes("100 Continue"), false);
    assert.equal(response.body, "");
    assert.equal(workerCalls, 0);
  } finally {
    await close(server.server);
  }
});

test("real Node parser terminates incomplete headers under bounded test policy before Worker", async () => {
  let workerCalls = 0;
  const cfg = config();
  const app = createAcademicRefreshMcpApp({
    config: cfg,
    workerRunner: async () => { workerCalls += 1; return coreFailureWire(cfg); },
    logger: () => {},
  });
  const server = await listen(app, {
    headersTimeoutMs: 250,
    requestTimeoutMs: 250,
    connectionsCheckingIntervalMs: 25,
  });
  try {
    const response = await incompleteHeaderRequest(server.server.address().port, [
      "POST /mcp HTTP/1.1",
      "Host: localhost",
      "Authorization: Bearer " + cfg.mcpKey,
      "X-Stalled: partial",
    ].join("\r\n"));
    assert.match(response, /^HTTP\/1\.1 408 /);
    assert.equal(workerCalls, 0);
  } finally {
    await close(server.server);
  }
});

test("real MCP SDK/Hono tool response preserves status, structured/text equality and G12 nonproof", async () => {
  let workerCalls = 0;
  const cfg = config();
  const app = createAcademicRefreshMcpApp({
    config: cfg,
    workerRunner: async () => { workerCalls += 1; return coreFailureWire(cfg); },
    logger: () => {},
  });
  const server = await listen(app);
  try {
    const response = await mcpToolRequest(server.server.address().port, cfg, 1);
    assert.equal(response.status, 200);
    const envelope = JSON.parse(response.body);
    assert.equal(envelope.jsonrpc, "2.0");
    assert.equal(envelope.id, 1);
    assert.equal(envelope.result.isError, true);
    assert.deepEqual(JSON.parse(envelope.result.content[0].text), envelope.result.structuredContent);
    assert.equal(envelope.result.content[0].text, JSON.stringify(envelope.result.structuredContent));
    assert.equal(envelope.result.structuredContent.runtimeBoundary.storeRoleAttestation, "not_proven");
    assert.equal(envelope.result.structuredContent.runtimeBoundary.databaseOriginAttestation, "not_proven");
    assert.equal(workerCalls, 1);
  } finally {
    await close(server.server);
  }
});

test("real MCP SDK/Hono complete response overflow becomes finite failure with no partial SDK body", async () => {
  const cfg = config();
  const nearLimitWire = buildNearInnerLimitWire(cfg);
  const inner = toolResultFromPublicObject(nearLimitWire);
  const innerBytes = Buffer.byteLength(JSON.stringify(inner), "utf8");
  assert.ok(innerBytes <= ACADEMIC_REFRESH_MCP_LIMITS.maxToolResultUtf8Bytes);
  assert.ok(innerBytes > ACADEMIC_REFRESH_MCP_LIMITS.maxToolResultUtf8Bytes - 20_000);

  const app = createAcademicRefreshMcpApp({
    config: cfg,
    workerRunner: async () => nearLimitWire,
    logger: () => {},
  });
  const server = await listen(app);
  try {
    const response = await mcpToolRequest(server.server.address().port, cfg, "i".repeat(16_000));
    assert.equal(response.status, 500);
    const envelope = JSON.parse(response.body);
    assert.equal(envelope.error.data.failureCode, "response_limit_exceeded");
    assert.equal(response.body.includes("structuredContent"), false);
    assert.equal(response.body.includes("text/event-stream"), false);
    assert.ok(Buffer.byteLength(response.body, "utf8") < 4_096);
  } finally {
    await close(server.server);
  }
});

test("real MCP SDK/Hono deadline after header/body staging discards staged output", async () => {
  let clock = 0;
  let workerCalls = 0;
  const cfg = config();
  const app = createAcademicRefreshMcpApp({
    config: cfg,
    nowMs: () => clock,
    responseCommitScheduler(fn) {
      clock = ACADEMIC_REFRESH_MCP_LIMITS.requestDeadlineMs + 1;
      queueMicrotask(fn);
    },
    workerRunner: async () => { workerCalls += 1; return coreFailureWire(cfg); },
    logger: () => {},
  });
  const server = await listen(app);
  try {
    const response = await mcpToolRequest(server.server.address().port, cfg, 1);
    assert.equal(response.status, 504);
    const envelope = JSON.parse(response.body);
    assert.equal(envelope.error.data.failureCode, "request_deadline_exceeded");
    assert.equal(response.body.includes("invalid_input"), false);
    assert.equal(response.body.includes("structuredContent"), false);
    assert.equal(workerCalls, 1);
  } finally {
    await close(server.server);
  }
});

test("absolute deadline forcibly closes a physically committed but unfinished response", () => {
  const harness = stagedResponseHarness();
  let commit = null;
  const responseBuffer = installBoundedJsonRpcResponseBuffer(harness.res, {
    deadlineAtMs: 15_000,
    nowMs: () => 1_000,
    commitScheduler(fn) { commit = fn; },
  });

  harness.res.write("ACCEPTED_STAGED_SUCCESS");
  harness.res.end("-TAIL");
  assert.equal(typeof commit, "function");
  commit();

  assert.equal(harness.res.writableFinished, false);
  assert.equal(harness.events.some((event) => event.type === "destroy"), false);
  assert.equal(Buffer.concat(harness.events
    .filter((event) => event.chunk)
    .map((event) => event.chunk)).toString("utf8"), "ACCEPTED_STAGED_SUCCESS-TAIL");

  responseBuffer.failDeadline();

  const destroyEvents = harness.events.filter((event) => event.type === "destroy");
  assert.equal(destroyEvents.length, 1);
  assert.equal(destroyEvents[0].error, undefined);
  assert.equal(harness.res.destroyed, true);
  assert.equal(harness.res.socket.destroyed, true);
  assert.equal(harness.events.some((event) =>
    event.chunk?.toString("utf8").includes("request_deadline_exceeded")), false);
});

test("request resource slot remains occupied after HTTP close until Worker cleanup settles", async () => {
  const cfg = config();
  const pending = [];
  let workerCalls = 0;
  let immediate = false;
  const app = createAcademicRefreshMcpApp({
    config: cfg,
    workerRunner: async () => {
      workerCalls += 1;
      if (immediate) return coreFailureWire(cfg);
      return new Promise((resolve) => pending.push(resolve));
    },
    logger: () => {},
  });
  const server = await listen(app);
  const port = server.server.address().port;
  const clients = Array.from({ length: 4 }, (_, index) =>
    startAbortableMcpRequest(port, cfg, index + 1));
  try {
    await waitFor(() => workerCalls === 4);
    for (const client of clients) client.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const blocked = await mcpToolRequest(port, cfg, 99);
    assert.equal(blocked.status, 429);
    assert.equal(JSON.parse(blocked.body).error.data.failureCode, "concurrency_limit_exceeded");
    assert.equal(workerCalls, 4);

    immediate = true;
    for (const resolve of pending.splice(0)) resolve(coreFailureWire(cfg));
    await Promise.allSettled(clients.map((client) => client.promise));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const admitted = await mcpToolRequest(port, cfg, 100);
    assert.equal(admitted.status, 200);
    assert.equal(workerCalls, 5);
  } finally {
    for (const client of clients) client.abort();
    for (const resolve of pending.splice(0)) resolve(coreFailureWire(cfg));
    await close(server.server);
  }
});

test("real Worker + real SQLite completes bounded Academic Refresh and releases reader", async () => {
  const fixture = createRealWorldStateFixture();
  const cfg = config({ dbPath: fixture.dbPath });
  try {
    const result = await runRequestWorker({
      config: workerRuntimeConfig(cfg),
      nowUnix: fixture.nowUnix,
      deadlineAtMs: Date.now() + 10_000,
      nowMs: () => Date.now(),
    });
    assert.equal(result.kind, "academic_refresh");
    assert.equal(result.academicRefresh.version, "academic-refresh-v2");
    assertExclusiveDatabaseAvailable(fixture.dbPath);
  } finally {
    fixture.cleanup();
  }
});

test("in-flight real Worker SQLite termination preserves deadline until exit and releases DB resource", async () => {
  const fixture = createRealWorldStateFixture();
  const cfg = config({ dbPath: fixture.dbPath });
  const stateBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
  const state = new Int32Array(stateBuffer);
  const controller = new AbortController();
  try {
    const pendingWorker = runRequestWorker({
      config: workerRuntimeConfig(cfg),
      nowUnix: fixture.nowUnix,
      deadlineAtMs: Date.now() + 10_000,
      signal: controller.signal,
      nowMs: () => Date.now(),
      testLifecycleControl: {
        stateBuffer,
        blockAfterStoreOpen: true,
      },
    });

    await waitFor(() => Atomics.load(state, 0) === 1);
    assertExclusiveDatabaseBusy(fixture.dbPath);

    controller.abort();
    await assert.rejects(
      pendingWorker,
      (error) => error?.code === "request_deadline_exceeded",
    );

    assertExclusiveDatabaseAvailable(fixture.dbPath);
  } finally {
    Atomics.store(state, 1, 1);
    Atomics.notify(state, 1);
    fixture.cleanup();
  }
});

test("adapter failure object never carries raw exception/provider text", async () => {
  const cfg = config();
  const failure = buildAdapterFailureWireObject({
    runtimeBoundary: buildRuntimeBoundary(cfg),
    stage: "database",
    code: "database_unavailable",
    domainCode: "database_read_failed",
  });
  const result = await executeAcademicRefreshTool({
    args: {},
    config: cfg,
    deadlineAtMs: 20_000,
    requestEvaluationUnix: 10,
    nowMs: () => 10_000,
    workerRunner: async () => failure,
  });
  const serialized = JSON.stringify(result);
  for (const sentinel of ["SECRET", "stack", cfg.dbPath, cfg.moodleAccount]) {
    assert.equal(serialized.includes(sentinel), false);
  }
});

function createRealWorldStateFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-mcp-worker-"));
  const dbPath = path.join(dir, "world-state.sqlite");
  const nowUnix = 1_800_000_000;
  const observedAt = new Date(nowUnix * 1000).toISOString();
  const runId = "mcp-real-worker-run";
  const store = openStore(dbPath);
  try {
    store.startRun({
      id: runId,
      triggerName: "academic-refresh-mcp-real-worker-test",
      sourceType: "vu_moodle",
      sourceAccount: "emokymai.vu.lt",
      scope: "active_courses",
      operationMode: "read_only",
      startedAt: observedAt,
    });
    store.commitCompleteScope({
      runId,
      sourceType: "vu_moodle",
      sourceAccount: "emokymai.vu.lt",
      scope: "active_courses",
      observedAt,
      cursor: { complete: true },
      events: [],
    });
    store.finishRun({
      id: runId,
      status: "verified",
      finishedAt: observedAt,
      stats: { fixture: true },
    });
  } finally {
    store.close();
  }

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
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function assertExclusiveDatabaseBusy(dbPath) {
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
  assert.equal(busy, true, "real Worker should hold a SQLite read transaction before termination");
}

function assertExclusiveDatabaseAvailable(dbPath) {
  const db = new DatabaseSync(dbPath, { timeout: 1_000 });
  try {
    db.exec("BEGIN EXCLUSIVE");
    db.exec("ROLLBACK");
  } finally {
    db.close();
  }
}

function startAbortableMcpRequest(port, cfg, id) {
  let request;
  const promise = new Promise((resolve, reject) => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "jarvis_academic_refresh", arguments: {} },
    });
    request = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/mcp",
      method: "POST",
      headers: {
        Host: "localhost:" + port,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer " + cfg.mcpKey,
        "mcp-protocol-version": "2025-06-18",
        "content-length": Buffer.byteLength(body, "utf8"),
      },
    }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, body: text }));
    });
    request.on("error", reject);
    request.end(body);
  });
  promise.catch(() => {});
  return {
    promise,
    abort() {
      request?.destroy();
    },
  };
}

async function waitFor(predicate, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("timed out waiting for lifecycle state");
}

function rawRequest(port, {
  host,
  authorization,
  body,
  contentType = "application/json",
  extraHeaders = {},
}) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/mcp",
      method: "POST",
      headers: {
        Host: host,
        "content-type": contentType,
        authorization,
        "content-length": Buffer.byteLength(body, "utf8"),
        ...extraHeaders,
      },
    }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, body: text }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

function stagedResponseHarness() {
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
      } else if (typeof encoding === "function") {
        callback = encoding;
      }
      if (chunk !== undefined && chunk !== null) {
        events.push({ type: "end", chunk: Buffer.from(chunk, typeof encoding === "string" ? encoding : undefined) });
      } else {
        events.push({ type: "end", chunk: null });
      }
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

function buildRawHttpRequest(headers, body) {
  return [
    "POST /mcp HTTP/1.1",
    ...headers,
    "",
    body,
  ].join("\r\n");
}

function rawSocketHttpRequest(port, requestText, timeoutMs = 3_000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    let data = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("raw HTTP response timeout"));
    }, timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.end(requestText));
    socket.on("data", (chunk) => { data += chunk; });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(parseRawHttpResponse(data));
    });
  });
}

function incompleteHeaderRequest(port, partialHeaders, timeoutMs = 3_000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    let data = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("parser timeout witness exceeded"));
    }, timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(partialHeaders));
    socket.on("data", (chunk) => { data += chunk; });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

function parseRawHttpResponse(raw) {
  const boundary = raw.indexOf("\r\n\r\n");
  const head = boundary === -1 ? raw : raw.slice(0, boundary);
  const body = boundary === -1 ? "" : raw.slice(boundary + 4);
  const statusLine = head.split("\r\n")[0] || "";
  const match = /^HTTP\/1\.1 (\d{3}) /.exec(statusLine);
  return { status: match ? Number(match[1]) : null, body, raw };
}


function mcpProtocolRequest(port, cfg, bodyObject, {
  protocolVersion = "2025-06-18",
} = {}) {
  return rawRequest(port, {
    host: "localhost:" + port,
    authorization: "Bearer " + cfg.mcpKey,
    body: JSON.stringify(bodyObject),
    extraHeaders: {
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": protocolVersion,
    },
  });
}

function mcpToolRequest(port, cfg, id) {
  return rawRequest(port, {
    host: "localhost:" + port,
    authorization: "Bearer " + cfg.mcpKey,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "jarvis_academic_refresh", arguments: {} },
    }),
    extraHeaders: {
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
  });
}

function buildNearInnerLimitWire(cfg) {
  let low = 1;
  let high = 1_024;
  let best = null;
  let bestBytes = 0;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const wire = buildAcademicWireObject({
      runtimeBoundary: representedBoundary(cfg),
      academicRefresh: largeAcademicRefresh(mid),
    });
    try {
      const result = toolResultFromPublicObject(wire);
      const bytes = Buffer.byteLength(JSON.stringify(result), "utf8");
      if (bytes <= ACADEMIC_REFRESH_MCP_LIMITS.maxToolResultUtf8Bytes) {
        best = wire;
        bestBytes = bytes;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    } catch {
      high = mid - 1;
    }
  }
  assert.ok(best);
  assert.ok(bestBytes > ACADEMIC_REFRESH_MCP_LIMITS.maxToolResultUtf8Bytes - 20_000);
  return best;
}

function largeAcademicRefresh(paddingLength) {
  const text = "p".repeat(paddingLength);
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
  const calendarItem = (index) => ({
    providerKey: text,
    calendarId: text,
    calendarName: text,
    eventId: text,
    summary: text,
    location: text,
    status: text,
    transparency: text,
    selfResponseStatus: text,
    calendarRole: text,
    allDay: false,
    pointInTime: false,
    startsUnix: 10_000 + index,
    endsUnix: 10_100 + index,
    startDate: text,
    endDateExclusive: text,
    timing: text,
    blocking: true,
  });
  const schedule = () => ({
    available: true,
    timed: Array.from({ length: 24 }, (_, index) => calendarItem(index)),
    allDay: Array.from({ length: 24 }, (_, index) => ({ ...calendarItem(index), allDay: true })),
    totalTimed: 24,
    totalAllDay: 24,
    totalConflicts: 0,
    timedTruncated: false,
    allDayTruncated: false,
  });
  const empty = { available: true, total: 0, retained: 0, truncated: false, items: [] };
  return {
    version: "academic-refresh-v2",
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
        urgentItems: { ...empty },
        nextActions: { ...empty },
        announcements: { ...empty },
        signals: { available: true, activityCompletion: null, courseUpdates: null },
        deadlineConflictReviews: {
          available: true,
          version: "academic-deadline-review-v1",
          policyId: "academic-deadline-review-policy-v1",
          generatedAtUnix: 10_000,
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
        },
      },
      calendar: { schedule: schedule(), referenceSchedule: schedule() },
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


function mainServerEnv(port, dbPath) {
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
    JARVIS_OPERATION_MODE: "halt",
    JARVIS_ALLOW_NETWORK: "false",
    JARVIS_DB_PATH: dbPath,
    ACADEMIC_REFRESH_MOODLE_ACCOUNT: "emokymai.vu.lt",
    ACADEMIC_REFRESH_CALENDAR_MODE: "disabled",
    ACADEMIC_REFRESH_GMAIL_MODE: "disabled",
    ACADEMIC_REFRESH_MCP_KEY: "m".repeat(32),
    ACADEMIC_REFRESH_ALLOWED_HOSTS: "localhost,127.0.0.1",
    ACADEMIC_REFRESH_PORT: String(port),
    ACADEMIC_REFRESH_STORE_ROLE: "test",
  };
}

function runAcademicRefreshMain(env, timeoutMs = 5_000) {
  const script = fileURLToPath(new URL("../src/mcp/academic-refresh-server.js", import.meta.url));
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
      reject(new Error("academic refresh main process timeout"));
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

function parseDiagnosticRecords(stderr) {
  return stderr.split(/\r?\n/)
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));
}

async function listenThrowingSdkHandler(rawSentinel) {
  const requestSchema = z.object({
    method: z.literal("jarvis/internal-test"),
    params: z.object({}).optional(),
  });
  const sdkServer = new McpServer({
    name: "jarvis-sdk-sanitizer-test",
    version: "1.0.0",
  });
  sdkServer.server.setRequestHandler(requestSchema, async () => {
    throw new Error(rawSentinel);
  });

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    try {
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const parsedBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      installBoundedJsonRpcResponseBuffer(res);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await sdkServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch {
      if (!res.writableEnded && !res.destroyed) res.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { server };
}

async function listen(app, serverOptions = {}) {
  const server = createAcademicRefreshHttpServer(app, serverOptions);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return { server, url: "http://127.0.0.1:" + address.port };
}

function close(server) {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
