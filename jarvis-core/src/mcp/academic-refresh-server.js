import express from "express";
import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as z from "zod/v4";
import {
  ACADEMIC_REFRESH_MCP_ADAPTER_V3_VERSION as ACADEMIC_REFRESH_MCP_ADAPTER_VERSION,
  ACADEMIC_REFRESH_MCP_ANNOTATIONS,
  ACADEMIC_REFRESH_MCP_FAILURE_CODES,
  ACADEMIC_REFRESH_MCP_LIMITS,
  ACADEMIC_REFRESH_MCP_TOOL_NAME,
  ACADEMIC_REFRESH_MCP_WIRE_V3_VERSION as ACADEMIC_REFRESH_MCP_WIRE_VERSION,
  AcademicRefreshMcpContractError,
  buildAdapterFailureWireObjectV3 as buildAdapterFailureWireObject,
  buildRuntimeBoundary,
  toolResultFromPublicObjectV3 as toolResultFromPublicObject,
  validatePublicWireObjectV3 as validatePublicWireObject,
} from "./academic-refresh-contract.js";
import {
  AcademicRefreshMcpConfigurationError,
  loadAcademicRefreshMcpConfig,
  workerRuntimeConfig,
} from "./academic-refresh-config.js";
import { PublishedReaderPool, waitBounded } from "../publication/published-reader-pool.js";

const TOOL_DESCRIPTION = "Read the current admitted Jarvis academic state from local read-only World State. This tool does not contact Moodle, Gmail, Calendar, or any provider; does not perform a live refresh; does not compute temporal new/no-changes; Gmail is health-only; omitted safety families are not evidence of absence.";
const SENSITIVE_HEADERS = new Set(["host", "authorization", "origin", "content-type", "content-encoding"]);
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const JSON_MEDIA_TYPE = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const FAILURE_CODE_SET = new Set(ACADEMIC_REFRESH_MCP_FAILURE_CODES);
const SDK_JSON_RPC_ERROR_MAP = new Map([
  [-32000, Object.freeze({ message: "Request structure invalid", failureCode: "request_structure_invalid" })],
  [-32700, Object.freeze({ message: "Invalid request body", failureCode: "invalid_request_body" })],
  [-32600, Object.freeze({ message: "Invalid request body", failureCode: "invalid_request_body" })],
  [-32601, Object.freeze({ message: "Method not allowed", failureCode: "method_not_allowed" })],
  [-32602, Object.freeze({ message: "Request structure invalid", failureCode: "request_structure_invalid" })],
  [-32603, Object.freeze({ message: "Internal transport error", failureCode: "internal_transport_error" })],
]);
const RECOVERY_FAILURE_SATURATION = 8;
const PUBLISHED_CLEANUP_WORKER_DEADLINE_MS = 2_000;
const RECOVERY_PERSISTENT_FAILURE_THRESHOLD = 3;

export function createAcademicRefreshMcpApp({
  config,
  workerRunner: injectedWorkerRunner = null,
  nowMs = () => Date.now(),
  logger = defaultLogger,
  responseCommitScheduler = queueMicrotask,
} = {}) {
  // Published mode (#181) reads only admitted generations through pins; it never falls back to the
  // live database. The default live mode keeps the existing request worker unchanged.
  const workerRunner = injectedWorkerRunner
    ?? (config?.readSource === "published_generation" ? createPublishedRequestRunner() : runRequestWorker);
  const app = express();
  app.set("trust proxy", false);
  app.locals.academicRefreshPublishedReader = workerRunner.pool
    ? Object.freeze({ snapshot: () => workerRunner.pool.snapshot() })
    : null;
  let activeResources = 0;
  const recoveryDiagnostics = createRecoveryDiagnostics();
  app.locals.academicRefreshRecoveryDiagnostics = Object.freeze({
    snapshot: () => recoveryDiagnostics.snapshot(),
  });

  // The single absolute /mcp deadline begins before admission/body parsing.
  app.use("/mcp", (req, res, next) => {
    const startedAtMs = nowMs();
    const state = {
      startedAtMs,
      deadlineAtMs: startedAtMs + ACADEMIC_REFRESH_MCP_LIMITS.requestDeadlineMs,
      deadlineExpired: false,
      abortController: null,
      responseBuffer: null,
      resourceSlot: null,
      toolEvaluation: null,
    };
    req.academicRefreshRequest = state;
    const timer = setTimeout(() => {
      state.deadlineExpired = true;
      state.abortController?.abort();
      if (res.writableFinished || res.destroyed) return;
      if (state.responseBuffer) {
        state.responseBuffer.failDeadline();
      } else if (!res.headersSent) {
        sendHttpFailure(res, 504, -32005, "Request deadline exceeded", "request_deadline_exceeded");
      } else {
        res.destroy();
      }
    }, ACADEMIC_REFRESH_MCP_LIMITS.requestDeadlineMs);
    timer.unref?.();
    const clear = () => clearTimeout(timer);
    res.once("finish", clear);
    res.once("close", clear);
    next();
  });

  // Header/Host/Origin admission is shared by the only two routes.
  app.use((req, res, next) => {
    const failure = admitHeaders(req, config.allowedHosts);
    if (failure) {
      sendHttpFailure(res, failure.status, failure.rpcCode, failure.message, failure.code);
      return;
    }
    next();
  });

  app.get("/healthz", (_req, res) => res.status(200).json({
    ok: true,
    service: "jarvis-academic-refresh",
    version: ACADEMIC_REFRESH_MCP_ADAPTER_VERSION,
  }));

  app.use("/mcp", (req, res, next) => {
    if (req.method !== "POST") {
      sendHttpFailure(res, 405, -32000, "Method not allowed", "method_not_allowed");
      return;
    }
    if (!authorized(req.headers.authorization, config.mcpKey)) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="jarvis-academic-refresh"');
      sendHttpFailure(res, 401, -32001, "Authentication required", "authentication_required");
      return;
    }

    const encoding = rawHeaderValue(req, "content-encoding");
    if (encoding !== null && encoding.trim().toLowerCase() !== "identity") {
      sendHttpFailure(res, 415, -32008, "Content encoding not allowed", "content_encoding_not_allowed");
      return;
    }
    const contentType = rawHeaderValue(req, "content-type");
    if (contentType === null || !JSON_MEDIA_TYPE.test(contentType.trim())) {
      sendHttpFailure(res, 415, -32009, "Unsupported media type", "unsupported_media_type");
      return;
    }
    const contentLength = rawHeaderValue(req, "content-length");
    if (contentLength !== null && /^\d+$/.test(contentLength)
      && Number(contentLength) > ACADEMIC_REFRESH_MCP_LIMITS.maxRequestBodyUtf8Bytes) {
      sendHttpFailure(res, 413, -32003, "Request body too large", "request_body_too_large");
      return;
    }
    if (activeResources >= ACADEMIC_REFRESH_MCP_LIMITS.maxActiveRequests) {
      sendHttpFailure(res, 429, -32004, "Concurrency limit exceeded", "concurrency_limit_exceeded");
      return;
    }

    activeResources += 1;
    const slot = {
      httpDone: false,
      workerPending: false,
      released: false,
      maybeRelease() {
        if (this.released || !this.httpDone || this.workerPending) return;
        this.released = true;
        activeResources -= 1;
      },
    };
    req.academicRefreshRequest.resourceSlot = slot;
    const markHttpDone = () => {
      slot.httpDone = true;
      slot.maybeRelease();
    };
    res.once("finish", markHttpDone);
    res.once("close", markHttpDone);
    next();
  });

  app.use("/mcp", express.json({
    limit: ACADEMIC_REFRESH_MCP_LIMITS.maxRequestBodyUtf8Bytes,
    strict: true,
    type: "application/json",
  }));

  app.use("/mcp", (error, _req, res, next) => {
    if (!error) return next();
    if (res.headersSent) return;
    const tooLarge = error?.type === "entity.too.large" || error?.status === 413;
    sendHttpFailure(
      res,
      tooLarge ? 413 : 400,
      tooLarge ? -32003 : -32600,
      tooLarge ? "Request body too large" : "Invalid request body",
      tooLarge ? "request_body_too_large" : "invalid_request_body",
    );
  });

  app.use("/mcp", (req, res, next) => {
    if (!validateRequestStructure(req.body)) {
      sendHttpFailure(res, 400, -32011, "Request structure invalid", "request_structure_invalid");
      return;
    }
    if (!validJsonRpcEnvelope(req.body)) {
      sendHttpFailure(res, 400, -32600, "Invalid request body", "invalid_request_body");
      return;
    }
    if (req.body.method === "tools/call" && !validToolCall(req.body.params)) {
      sendHttpFailure(res, 400, -32011, "Request structure invalid", "request_structure_invalid");
      return;
    }
    next();
  });

  app.post("/mcp", async (req, res) => {
    const requestState = req.academicRefreshRequest;
    if (!requestState || requestState.deadlineExpired || nowMs() >= requestState.deadlineAtMs) {
      if (!res.headersSent) sendHttpFailure(res, 504, -32005, "Request deadline exceeded", "request_deadline_exceeded");
      else res.destroy();
      return;
    }

    const slot = requestState.resourceSlot;
    const accountedWorkerRunner = async (args) => {
      if (!slot || slot.released || slot.workerPending) throw workerFailure("internal_transport_error");
      slot.workerPending = true;
      try {
        return await workerRunner(args);
      } finally {
        slot.workerPending = false;
        slot.maybeRelease();
      }
    };

    const responseBuffer = installBoundedJsonRpcResponseBuffer(res, {
      deadlineAtMs: requestState.deadlineAtMs,
      nowMs,
      commitScheduler: responseCommitScheduler,
    });
    requestState.responseBuffer = responseBuffer;
    const abortController = new AbortController();
    requestState.abortController = abortController;
    const onAbort = () => abortController.abort();
    req.once("aborted", onAbort);
    res.once("close", () => { if (!res.writableFinished) onAbort(); });

    const acceptedToolCall = req.body.method === "tools/call";
    let responseDiagnosticRecorded = false;
    const recordAcceptedToolResponse = (responseCompletion) => {
      if (!acceptedToolCall || responseDiagnosticRecorded) return;
      responseDiagnosticRecorded = true;
      const atMs = diagnosticNowMs(nowMs);
      recoveryDiagnostics.recordResponseCompletion({
        responseCompletion,
        evaluation: requestState.toolEvaluation,
        atMs,
      });
      const snapshot = recoveryDiagnostics.snapshot();
      safeLog(logger, {
        event: "mcp_request_terminal",
        adapterVersion: ACADEMIC_REFRESH_MCP_ADAPTER_VERSION,
        wireVersion: ACADEMIC_REFRESH_MCP_WIRE_VERSION,
        academicRefreshVersion: "academic-refresh-v2",
        runningSha: config.runningSha,
        storeRoleConfigured: config.storeRole,
        storeRoleAttestation: "not_proven",
        bindingSetId: config.bindingSetId,
        terminalCode: acceptedToolTerminalCode(requestState.toolEvaluation, responseCompletion),
        evaluationClass: requestState.toolEvaluation?.evaluationClass || "unknown",
        adapterStage: requestState.toolEvaluation?.adapterStage ?? null,
        adapterCode: requestState.toolEvaluation?.adapterCode ?? null,
        coreFailureCode: requestState.toolEvaluation?.coreFailureCode ?? null,
        responseCompletion,
        lastSuccessfulEvaluation: snapshot.lastSuccessfulEvaluation,
        lastSuccessfulResponseCompletion: snapshot.lastSuccessfulResponseCompletion,
        consecutiveFailures: snapshot.consecutiveFailures,
        latestFailureClass: snapshot.latestFailureClass,
        operatorDisposition: snapshot.operatorDisposition,
        durationMs: Math.max(0, nowMs() - requestState.startedAtMs),
        activeRequests: activeResources,
      });
    };
    if (acceptedToolCall) {
      res.once("finish", () => recordAcceptedToolResponse("completed"));
      res.once("close", () => recordAcceptedToolResponse(
        res.writableFinished ? "completed" : "connection_closed_before_completion",
      ));
    }

    const mcpServer = createMcpServer({
      config,
      deadlineAtMs: requestState.deadlineAtMs,
      requestEvaluationUnix: Math.floor(requestState.startedAtMs / 1000),
      signal: abortController.signal,
      workerRunner: accountedWorkerRunner,
      nowMs,
      onToolEvaluation(evaluation) {
        requestState.toolEvaluation = evaluation;
        recoveryDiagnostics.recordEvaluation(evaluation, diagnosticNowMs(nowMs));
      },
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.writableEnded && !res.destroyed) {
        responseBuffer.replaceWithFailure(500, -32603, "Internal transport error", "internal_transport_error");
      }
    } finally {
      try { await transport.close(); } catch { /* sanitized terminal cleanup */ }
      try { await mcpServer.close(); } catch { /* sanitized terminal cleanup */ }
      if (!acceptedToolCall) {
        safeLog(logger, {
          event: "mcp_request_terminal",
          adapterVersion: ACADEMIC_REFRESH_MCP_ADAPTER_VERSION,
          wireVersion: ACADEMIC_REFRESH_MCP_WIRE_VERSION,
          academicRefreshVersion: "academic-refresh-v2",
          runningSha: config.runningSha,
          storeRoleConfigured: config.storeRole,
          storeRoleAttestation: "not_proven",
          bindingSetId: config.bindingSetId,
          terminalCode: res.statusCode >= 400 ? "transport_failure" : "completed",
          durationMs: Math.max(0, nowMs() - requestState.startedAtMs),
          activeRequests: activeResources,
        });
      }
    }
  });

  app.use((_req, res) => res.status(404).json({ error: { code: "not_found" } }));
  return app;
}

export function createAcademicRefreshHttpServer(app, {
  headersTimeoutMs = ACADEMIC_REFRESH_MCP_LIMITS.parserHeadersTimeoutMs,
  requestTimeoutMs = ACADEMIC_REFRESH_MCP_LIMITS.parserRequestTimeoutMs,
  connectionsCheckingIntervalMs = ACADEMIC_REFRESH_MCP_LIMITS.parserConnectionsCheckingIntervalMs,
} = {}) {
  assertParserTimeout("headersTimeoutMs", headersTimeoutMs, ACADEMIC_REFRESH_MCP_LIMITS.parserHeadersTimeoutMs);
  assertParserTimeout("requestTimeoutMs", requestTimeoutMs, ACADEMIC_REFRESH_MCP_LIMITS.parserRequestTimeoutMs);
  assertParserTimeout(
    "connectionsCheckingIntervalMs",
    connectionsCheckingIntervalMs,
    ACADEMIC_REFRESH_MCP_LIMITS.parserConnectionsCheckingIntervalMs,
  );
  const server = http.createServer({
    maxHeaderSize: ACADEMIC_REFRESH_MCP_LIMITS.maxRequestHeaderUtf8Bytes,
    headersTimeout: headersTimeoutMs,
    requestTimeout: requestTimeoutMs,
    connectionsCheckingInterval: connectionsCheckingIntervalMs,
  }, app);
  // Node 22.16 may truncate req.rawHeaders at maxHeadersCount. Keep parser byte-bounded,
  // expose the complete header set to userland, and enforce the exact <=64 count there.
  server.maxHeadersCount = 0;
  server.on("checkContinue", (_req, res) => rejectExpectation(res));
  server.on("checkExpectation", (_req, res) => rejectExpectation(res));
  server.on("clientError", (error, socket) => {
    if (!socket.writable) return;
    if (error?.code === "ERR_HTTP_REQUEST_TIMEOUT") {
      socket.end(
        "HTTP/1.1 408 Request Timeout\r\n"
        + "Connection: close\r\n"
        + "Content-Length: 0\r\n\r\n",
      );
      return;
    }
    const overflow = error?.code === "HPE_HEADER_OVERFLOW";
    const body = JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: overflow ? -32010 : -32011,
        message: overflow ? "Request headers too large" : "Request structure invalid",
        data: { failureCode: overflow ? "request_headers_too_large" : "request_structure_invalid" },
      },
      id: null,
    });
    const status = overflow ? "431 Request Header Fields Too Large" : "400 Bad Request";
    socket.end(
      "HTTP/1.1 " + status + "\r\n"
      + "Content-Type: application/json\r\n"
      + "Connection: close\r\n"
      + "Content-Length: " + Buffer.byteLength(body, "utf8") + "\r\n\r\n"
      + body,
    );
  });
  return server;
}

export function createMcpServer({
  config,
  deadlineAtMs,
  requestEvaluationUnix,
  signal,
  workerRunner,
  nowMs,
  onToolEvaluation = null,
}) {
  const server = new McpServer({
    name: "jarvis-academic-refresh",
    version: ACADEMIC_REFRESH_MCP_ADAPTER_VERSION,
  });
  server.registerTool(ACADEMIC_REFRESH_MCP_TOOL_NAME, {
    title: "Read current admitted academic state",
    description: TOOL_DESCRIPTION,
    inputSchema: z.object({}).strict(),
    annotations: ACADEMIC_REFRESH_MCP_ANNOTATIONS,
  }, async (args) => executeAcademicRefreshTool({
    args,
    config,
    deadlineAtMs,
    requestEvaluationUnix,
    signal,
    workerRunner,
    nowMs,
    onEvaluation: onToolEvaluation,
  }));
  return server;
}

export async function executeAcademicRefreshTool({
  args = {},
  config,
  deadlineAtMs,
  requestEvaluationUnix,
  signal,
  workerRunner = runRequestWorker,
  nowMs = () => Date.now(),
  onEvaluation = null,
} = {}) {
  if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== 0) {
    return boundedFailureResult(config, "transport", "request_structure_invalid", null, onEvaluation);
  }
  const remainingMs = deadlineAtMs - nowMs();
  if (remainingMs <= 0 || signal?.aborted) {
    return boundedFailureResult(config, "deadline", "request_deadline_exceeded", null, onEvaluation);
  }
  let publicObject;
  try {
    publicObject = await workerRunner({
      config: workerRuntimeConfig(config),
      nowUnix: requestEvaluationUnix,
      deadlineAtMs,
      signal,
      nowMs,
    });
    publicObject = validatePublicWireObject(publicObject);
  } catch (error) {
    const deadline = error?.code === "request_deadline_exceeded" || signal?.aborted;
    publicObject = buildAdapterFailureWireObject({
      runtimeBoundary: buildRuntimeBoundary(config),
      stage: deadline ? "deadline" : "transport",
      code: deadline ? "request_deadline_exceeded" : "internal_transport_error",
      domainCode: null,
    });
  }
  try {
    const result = toolResultFromPublicObject(publicObject);
    notifyToolEvaluation(onEvaluation, classifyToolEvaluation(publicObject));
    return result;
  } catch (error) {
    if (error instanceof AcademicRefreshMcpContractError && error.code === "response_limit_exceeded") {
      return boundedFailureResult(config, "serialization", "response_limit_exceeded", null, onEvaluation);
    }
    return boundedFailureResult(config, "serialization", "internal_transport_error", null, onEvaluation);
  }
}

export function runRequestWorker({
  config,
  nowUnix,
  deadlineAtMs,
  signal,
  nowMs = () => Date.now(),
  testLifecycleControl = null,
}) {
  const remainingMs = deadlineAtMs - nowMs();
  if (remainingMs <= 0) return Promise.reject(workerFailure("request_deadline_exceeded"));

  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./academic-refresh-worker.js", import.meta.url), {
      workerData: { config, nowUnix, testLifecycleControl },
      env: {},
    });
    let settled = false;
    let terminationSelected = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const settleNormal = (fn, value) => {
      if (settled || terminationSelected) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const settleTermination = (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(workerFailure(code));
    };
    const selectTermination = (code) => {
      if (settled || terminationSelected) return;
      terminationSelected = true;
      cleanup();
      Promise.resolve(worker.terminate()).then(
        () => settleTermination(code),
        () => settleTermination(code),
      );
    };

    const timer = setTimeout(
      () => selectTermination("request_deadline_exceeded"),
      remainingMs,
    );
    timer.unref?.();
    const onAbort = () => selectTermination("request_deadline_exceeded");
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) selectTermination("request_deadline_exceeded");

    worker.on("message", (message) => {
      if (terminationSelected) return;
      settleNormal(resolve, message);
    });
    worker.on("error", () => {
      if (terminationSelected) return;
      settleNormal(reject, workerFailure("internal_transport_error"));
    });
    worker.on("exit", (code) => {
      if (terminationSelected || settled) return;
      settleNormal(
        reject,
        workerFailure(code === 0 ? "internal_transport_error" : "internal_transport_error"),
      );
    });
  });
}

/**
 * Published-generation request runner (#181). Slots are reserved before the worker starts and
 * freed only by a proven-clear own pin plus the worker's exit, or by an exact-path cleanup of a
 * confirmed exit. When every slot is used, one single-flight cleanup-only worker runs inside the
 * request's own absolute deadline. The worker's `exit` is processed even after the reply was sent.
 */
export function createPublishedRequestRunner({
  pool = new PublishedReaderPool(),
  serverInstanceId = randomUUID().replaceAll("-", ""),
  createWorker = (url, options) => new Worker(url, options),
} = {}) {
  const readerUrl = new URL("./academic-refresh-worker.js", import.meta.url);
  const cleanupUrl = new URL("../publication/published-cleanup-worker.js", import.meta.url);

  const startCleanupWorker = (config) => (confirmed, deadlineAt) => {
    const worker = createWorker(cleanupUrl, {
      workerData: { root: config.publicationRoot, sid: serverInstanceId, confirmed, deadlineAt },
      env: {},
    });
    return new Promise((resolve) => {
      let report = null;
      const timer = setTimeout(() => { worker.terminate(); }, Math.max(0, deadlineAt - Date.now()));
      timer.unref?.();
      worker.on("message", (message) => {
        if (message?.type === "cleanup_report") report = message;
      });
      worker.on("error", () => {});
      worker.on("exit", () => {
        clearTimeout(timer);
        resolve(report);
      });
    });
  };

  const runner = async ({
    config, nowUnix, deadlineAtMs, signal, nowMs = () => Date.now(), testLifecycleControl = null,
  }) => {
    const remainingMs = () => deadlineAtMs - nowMs();
    if (remainingMs() <= 0 || signal?.aborted) throw workerFailure("request_deadline_exceeded");
    const wallDeadline = () => Date.now() + Math.max(0, remainingMs());
    let rid = pool.tryReserve();
    if (rid === null) {
      // The shared cleanup has its own short bound, independent of whichever request started it;
      // every joined request still leaves at its own absolute deadline.
      const outcome = await waitBounded(pool.runCleanup(Date.now() + PUBLISHED_CLEANUP_WORKER_DEADLINE_MS, startCleanupWorker(config)), {
        deadlineAt: deadlineAtMs, signal, now: nowMs,
      });
      if (outcome.status === "cancelled" || outcome.status === "deadline" || remainingMs() <= 0) {
        throw workerFailure("request_deadline_exceeded");
      }
      rid = pool.tryReserve();
      if (rid === null) {
        return buildAdapterFailureWireObject({
          runtimeBoundary: buildRuntimeBoundary(config),
          stage: "database",
          code: "database_unavailable",
          domainCode: "publication_reader_backlog",
        });
      }
    }

    let worker;
    try {
      worker = createWorker(readerUrl, {
        workerData: {
          config,
          nowUnix,
          published: {
            root: config.publicationRoot,
            sid: serverInstanceId,
            rid,
            confirmed: pool.confirmedBatch(),
            deadlineAt: wallDeadline(),
          },
          testLifecycleControl,
        },
        env: {},
      });
    } catch {
      pool.releaseUnstarted(rid);
      throw workerFailure("internal_transport_error");
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let terminationSelected = false;
      const onAbort = () => selectTermination();
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };
      const selectTermination = () => {
        if (settled || terminationSelected) return;
        terminationSelected = true;
        cleanup();
        Promise.resolve(worker.terminate()).then(
          () => settle(reject, workerFailure("request_deadline_exceeded")),
          () => settle(reject, workerFailure("request_deadline_exceeded")),
        );
      };
      const timer = setTimeout(selectTermination, Math.max(0, remainingMs()));
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });

      worker.on("message", (message) => {
        if (message?.type === "cleanup_report") pool.onCleanupReport(message);
        else if (message?.type === "own_pin_clear") pool.onOwnPinClear(rid);
        else if (message?.type === "result" && !terminationSelected) settle(resolve, message.result);
      });
      worker.on("error", () => {
        if (!terminationSelected) settle(reject, workerFailure("internal_transport_error"));
      });
      worker.on("exit", () => {
        pool.onExit(rid);
        if (!terminationSelected) settle(reject, workerFailure("internal_transport_error"));
      });
      if (signal?.aborted) selectTermination();
    });
  };
  runner.pool = pool;
  runner.serverInstanceId = serverInstanceId;
  return runner;
}

export function validateRequestStructure(root) {
  if (root === null || typeof root !== "object" || Array.isArray(root)) return false;
  const stack = [{ value: root, depth: 0 }];
  let visitedNodes = 0;
  while (stack.length > 0) {
    const { value, depth } = stack.pop();
    visitedNodes += 1;
    if (visitedNodes > ACADEMIC_REFRESH_MCP_LIMITS.maxRequestJsonNodes
      || depth > ACADEMIC_REFRESH_MCP_LIMITS.maxRequestJsonDepth) return false;
    if (typeof value === "string") {
      if (Buffer.byteLength(value, "utf8") > ACADEMIC_REFRESH_MCP_LIMITS.maxRequestStringUtf8Bytes) return false;
      continue;
    }
    if (value === null || typeof value !== "object") continue;
    if (Array.isArray(value)) {
      if (value.length > ACADEMIC_REFRESH_MCP_LIMITS.maxRequestArrayLength) return false;
      for (let index = value.length - 1; index >= 0; index -= 1) {
        stack.push({ value: value[index], depth: depth + 1 });
      }
      continue;
    }
    const keys = Object.keys(value);
    if (keys.length > ACADEMIC_REFRESH_MCP_LIMITS.maxRequestObjectKeys) return false;
    for (const key of keys) {
      if (Buffer.byteLength(key, "utf8") > ACADEMIC_REFRESH_MCP_LIMITS.maxRequestKeyUtf8Bytes) return false;
      stack.push({ value: value[key], depth: depth + 1 });
    }
  }
  return true;
}

export function admitHeaders(req, allowedHosts) {
  const rawHeaders = Array.isArray(req.rawHeaders) ? req.rawHeaders : [];
  if (rawHeaders.length % 2 !== 0 || rawHeaders.length / 2 > ACADEMIC_REFRESH_MCP_LIMITS.maxRequestHeaderCount) {
    return failure(431, -32010, "Request headers too large", "request_headers_too_large");
  }
  let bytes = 2;
  const sensitiveCounts = new Map();
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = String(rawHeaders[index]);
    const value = String(rawHeaders[index + 1]);
    bytes += Buffer.byteLength(name, "utf8") + 2 + Buffer.byteLength(value, "utf8") + 2;
    if (bytes > ACADEMIC_REFRESH_MCP_LIMITS.maxRequestHeaderUtf8Bytes) {
      return failure(431, -32010, "Request headers too large", "request_headers_too_large");
    }
    const normalized = name.toLowerCase();
    if (SENSITIVE_HEADERS.has(normalized)) {
      sensitiveCounts.set(normalized, (sensitiveCounts.get(normalized) || 0) + 1);
    }
  }
  if ([...sensitiveCounts.values()].some((count) => count > 1)) {
    return failure(400, -32011, "Request structure invalid", "request_structure_invalid");
  }

  const host = strictRequestHostname(rawHeaderValue(req, "host"));
  if (host === null || !allowedHosts.includes(host)) {
    return failure(403, -32002, "Host not allowed", "host_not_allowed");
  }
  const origin = rawHeaderValue(req, "origin");
  if (origin !== null && origin.trim() !== "") {
    return failure(403, -32007, "Origin not allowed", "origin_not_allowed");
  }
  return null;
}

function strictRequestHostname(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 300
    || /[\\/@?#\s]/.test(raw)) return null;
  const match = /^([a-z0-9.-]+)(?::([0-9]{1,5}))?$/.exec(raw);
  if (!match) return null;
  const hostname = match[1];
  const portText = match[2] || null;
  if (!validAuthorityHostname(hostname)) return null;
  if (portText !== null) {
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  }
  return hostname;
}

function validAuthorityHostname(hostname) {
  if (typeof hostname !== "string" || hostname.length === 0
    || Buffer.byteLength(hostname, "utf8") > ACADEMIC_REFRESH_MCP_LIMITS.maxAllowedHostUtf8Bytes) return false;
  const labels = hostname.split(".");
  return labels.length > 0 && labels.every((label) => HOST_LABEL.test(label));
}

function rawHeaderValue(req, name) {
  const target = name.toLowerCase();
  const rawHeaders = Array.isArray(req.rawHeaders) ? req.rawHeaders : [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (String(rawHeaders[index]).toLowerCase() === target) return String(rawHeaders[index + 1]);
  }
  return null;
}

export function installBoundedJsonRpcResponseBuffer(res, {
  maxBytes = ACADEMIC_REFRESH_MCP_LIMITS.maxToolResultUtf8Bytes,
  deadlineAtMs = Number.POSITIVE_INFINITY,
  nowMs = () => Date.now(),
  commitScheduler = queueMicrotask,
} = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1
    || typeof nowMs !== "function" || typeof commitScheduler !== "function") {
    throw new TypeError("invalid bounded response buffer options");
  }

  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);
  const originalWriteHead = res.writeHead.bind(res);
  const originalWriteHeader = typeof res.writeHeader === "function" ? res.writeHeader.bind(res) : null;
  const originalFlushHeaders = typeof res.flushHeaders === "function" ? res.flushHeaders.bind(res) : null;
  const originalWriteContinue = typeof res.writeContinue === "function" ? res.writeContinue.bind(res) : null;
  const originalWriteProcessing = typeof res.writeProcessing === "function" ? res.writeProcessing.bind(res) : null;
  const originalWriteEarlyHints = typeof res.writeEarlyHints === "function" ? res.writeEarlyHints.bind(res) : null;
  const originalDestroy = typeof res.destroy === "function" ? res.destroy.bind(res) : null;
  const originalSetHeader = res.setHeader.bind(res);
  const originalRemoveHeader = res.removeHeader.bind(res);
  const originalGetHeader = res.getHeader.bind(res);
  const originalGetHeaderNames = res.getHeaderNames.bind(res);

  const chunks = [];
  let totalBytes = 0;
  let overflow = false;
  let terminal = false;
  let physicalCommitStarted = false;
  let commitScheduled = false;
  let endCallback = null;

  function append(chunk, encoding) {
    if (chunk === undefined || chunk === null) return;
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk, typeof encoding === "string" ? encoding : undefined);
    totalBytes += buffer.length;
    if (totalBytes > maxBytes) {
      overflow = true;
      chunks.length = 0;
      return;
    }
    if (!overflow) chunks.push(buffer);
  }

  function restore() {
    res.write = originalWrite;
    res.end = originalEnd;
    res.writeHead = originalWriteHead;
    if (originalWriteHeader) res.writeHeader = originalWriteHeader;
    if (originalFlushHeaders) res.flushHeaders = originalFlushHeaders;
    if (originalWriteContinue) res.writeContinue = originalWriteContinue;
    if (originalWriteProcessing) res.writeProcessing = originalWriteProcessing;
    if (originalWriteEarlyHints) res.writeEarlyHints = originalWriteEarlyHints;
    if (originalDestroy) res.destroy = originalDestroy;
  }

  function clearHeaders() {
    for (const name of originalGetHeaderNames()) {
      try { originalRemoveHeader(name); } catch { /* headers are still staged */ }
    }
  }

  function deliberatelyClose() {
    terminal = true;
    chunks.length = 0;
    restore();
    if (originalDestroy) {
      try { originalDestroy(); } catch { /* socket is already terminal */ }
    }
  }

  function replaceWithFailure(status, rpcCode, message, failureCode) {
    if (terminal || res.destroyed || res.socket?.destroyed) return false;
    terminal = true;
    physicalCommitStarted = true;
    restore();
    clearHeaders();
    res.statusCode = status;
    originalSetHeader("content-type", "application/json; charset=utf-8");
    const body = JSON.stringify({
      jsonrpc: "2.0",
      error: { code: rpcCode, message, data: { failureCode } },
      id: null,
    });
    originalSetHeader("content-length", String(Buffer.byteLength(body, "utf8")));
    try {
      originalEnd(body);
      if (typeof endCallback === "function") queueMicrotask(endCallback);
      return true;
    } catch {
      deliberatelyClose();
      return false;
    }
  }

  function commitAccepted() {
    if (terminal) return;
    if (res.destroyed || res.socket?.destroyed) {
      deliberatelyClose();
      return;
    }
    if (nowMs() >= deadlineAtMs) {
      replaceWithFailure(504, -32005, "Request deadline exceeded", "request_deadline_exceeded");
      return;
    }
    if (overflow) {
      replaceWithFailure(500, -32006, "Response limit exceeded", "response_limit_exceeded");
      return;
    }
    let body = Buffer.concat(chunks);
    const sanitized = sanitizeStagedJsonRpcResponse(body, res.statusCode);
    if (!sanitized) {
      replaceWithFailure(500, -32603, "Internal transport error", "internal_transport_error");
      return;
    }
    body = sanitized.body;
    if (body.length > maxBytes) {
      replaceWithFailure(500, -32006, "Response limit exceeded", "response_limit_exceeded");
      return;
    }
    if (sanitized.changed) {
      try { originalRemoveHeader("transfer-encoding"); } catch { /* headers are still staged */ }
      originalSetHeader("content-length", String(body.length));
    }
    terminal = true;
    physicalCommitStarted = true;
    restore();
    try {
      if (body.length > 0) originalWrite(body);
      originalEnd();
      if (typeof endCallback === "function") queueMicrotask(endCallback);
    } catch {
      // A genuine socket failure after acceptance cannot be rewritten as JSON.
      // Close deliberately without propagating framework/error text.
      deliberatelyClose();
    }
  }

  function scheduleCommit(callback) {
    if (typeof callback === "function") endCallback = callback;
    if (commitScheduled || terminal) return;
    commitScheduled = true;
    commitScheduler(commitAccepted);
  }

  function stagedWriteHead(statusCode, statusMessage, headers) {
    if (terminal) return res;
    if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 999) {
      throw new RangeError("invalid status code");
    }
    res.statusCode = statusCode;
    let responseHeaders = headers;
    if (typeof statusMessage === "string") {
      res.statusMessage = statusMessage;
    } else {
      responseHeaders = statusMessage;
    }
    applyStagedHeaders(responseHeaders);
    return res;
  }

  res.writeHead = stagedWriteHead;
  res.writeHeader = stagedWriteHead;

  res.flushHeaders = function stagedFlushHeaders() {
    return undefined;
  };

  res.writeContinue = function stagedWriteContinue(callback) {
    if (typeof callback === "function") queueMicrotask(callback);
    return undefined;
  };

  res.writeProcessing = function stagedWriteProcessing(callback) {
    if (typeof callback === "function") queueMicrotask(callback);
    return undefined;
  };

  res.writeEarlyHints = function stagedWriteEarlyHints(_hints, callback) {
    if (typeof callback === "function") queueMicrotask(callback);
    return undefined;
  };

  res.write = function boundedWrite(chunk, encoding, callback) {
    if (terminal) return false;
    append(chunk, encoding);
    if (typeof callback === "function") queueMicrotask(callback);
    return !overflow;
  };

  res.end = function boundedEnd(chunk, encoding, callback) {
    if (terminal) return res;
    if (typeof chunk === "function") {
      callback = chunk;
      chunk = undefined;
      encoding = undefined;
    } else if (typeof encoding === "function") {
      callback = encoding;
      encoding = undefined;
    }
    append(chunk, encoding);
    scheduleCommit(callback);
    return res;
  };

  res.destroy = function stagedDestroy(error) {
    if (terminal) {
      if (originalDestroy) originalDestroy();
      return res;
    }
    chunks.length = 0;
    overflow = false;
    if (res.socket?.destroyed || res.destroyed) {
      deliberatelyClose();
      return res;
    }
    if (error !== undefined && error !== null) {
      if (!replaceWithFailure(500, -32603, "Internal transport error", "internal_transport_error")) {
        deliberatelyClose();
      }
      return res;
    }
    deliberatelyClose();
    return res;
  };

  function applyStagedHeaders(headers) {
    if (headers === undefined || headers === null) return;
    if (Array.isArray(headers)) {
      if (headers.length % 2 !== 0) throw new TypeError("invalid raw response headers");
      for (let index = 0; index < headers.length; index += 2) {
        appendStagedHeader(String(headers[index]), headers[index + 1]);
      }
      return;
    }
    if (typeof headers.entries === "function") {
      for (const [name, value] of headers.entries()) appendStagedHeader(name, value);
      return;
    }
    if (typeof headers !== "object") throw new TypeError("invalid response headers");
    for (const [name, value] of Object.entries(headers)) originalSetHeader(name, value);
  }

  function appendStagedHeader(name, value) {
    const existing = originalGetHeader(name);
    if (existing === undefined) {
      originalSetHeader(name, value);
    } else if (Array.isArray(existing)) {
      originalSetHeader(name, [...existing, value]);
    } else {
      originalSetHeader(name, [existing, value]);
    }
  }

  return {
    replaceWithFailure,
    failDeadline() {
      if (res.writableFinished || res.destroyed || res.socket?.destroyed) return;
      if (physicalCommitStarted) {
        deliberatelyClose();
        return;
      }
      replaceWithFailure(504, -32005, "Request deadline exceeded", "request_deadline_exceeded");
    },
  };
}

function rejectExpectation(res) {
  if (res.writableEnded || res.destroyed) return;
  res.statusCode = 417;
  res.setHeader("connection", "close");
  res.setHeader("content-length", "0");
  res.end();
}

function assertParserTimeout(name, value, maxValue) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maxValue) {
    throw new TypeError(name + " must be a positive integer <= frozen production bound");
  }
}

function boundedFailureResult(config, stage, code, domainCode, onEvaluation = null) {
  const publicObject = buildAdapterFailureWireObject({
    runtimeBoundary: buildRuntimeBoundary(config),
    stage,
    code,
    domainCode,
  });
  const result = toolResultFromPublicObject(publicObject);
  notifyToolEvaluation(onEvaluation, classifyToolEvaluation(publicObject));
  return result;
}

function classifyToolEvaluation(value) {
  const publicObject = validatePublicWireObject(value);
  if (publicObject.kind === "adapter_failure") {
    return Object.freeze({
      evaluationClass: "adapter_failure",
      adapterStage: publicObject.failure.stage,
      adapterCode: publicObject.failure.code,
      coreFailureCode: null,
    });
  }
  if (publicObject.academicRefresh.outcome === "failed") {
    return Object.freeze({
      evaluationClass: "core_failure",
      adapterStage: null,
      adapterCode: null,
      coreFailureCode: publicObject.academicRefresh.failure.code,
    });
  }
  return Object.freeze({
    evaluationClass: "success",
    adapterStage: null,
    adapterCode: null,
    coreFailureCode: null,
  });
}

function notifyToolEvaluation(callback, evaluation) {
  if (typeof callback !== "function") return;
  try { callback(evaluation); } catch { /* local observability cannot affect tool authority */ }
}

function createRecoveryDiagnostics() {
  const state = {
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
  };
  return Object.freeze({
    recordEvaluation(evaluation, atMs) {
      if (!validEvaluationDiagnostic(evaluation)) return;
      state.latestEvaluationClass = evaluation.evaluationClass;
      state.latestAdapterStage = evaluation.adapterStage;
      state.latestAdapterCode = evaluation.adapterCode;
      state.latestCoreFailureCode = evaluation.coreFailureCode;
      if (evaluation.evaluationClass === "success") {
        state.lastSuccessfulEvaluation = atMs;
        state.consecutiveFailures = 0;
        state.latestFailureClass = null;
        state.operatorDisposition = "none";
        return;
      }
      state.consecutiveFailures = Math.min(
        RECOVERY_FAILURE_SATURATION,
        state.consecutiveFailures + 1,
      );
      state.latestFailureClass = evaluation.evaluationClass;
      state.operatorDisposition = state.consecutiveFailures >= RECOVERY_PERSISTENT_FAILURE_THRESHOLD
        ? "operator_review_required"
        : "none";
    },
    recordResponseCompletion({ responseCompletion, evaluation, atMs }) {
      if (!["completed", "connection_closed_before_completion"].includes(responseCompletion)) return;
      state.latestResponseCompletion = responseCompletion;
      if (responseCompletion === "completed") {
        state.lastSuccessfulResponseCompletion = atMs;
      }
    },
    snapshot() {
      return Object.freeze({ ...state });
    },
  });
}

function validEvaluationDiagnostic(value) {
  if (!value || typeof value !== "object") return false;
  if (!["success", "adapter_failure", "core_failure"].includes(value.evaluationClass)) return false;
  if (value.evaluationClass === "success") {
    return value.adapterStage === null && value.adapterCode === null && value.coreFailureCode === null;
  }
  if (value.evaluationClass === "adapter_failure") {
    return typeof value.adapterStage === "string"
      && FAILURE_CODE_SET.has(value.adapterCode)
      && value.coreFailureCode === null;
  }
  return value.adapterStage === null
    && value.adapterCode === null
    && typeof value.coreFailureCode === "string"
    && /^[a-z0-9_.-]{1,96}$/.test(value.coreFailureCode);
}

function diagnosticNowMs(nowMs) {
  try {
    const value = nowMs();
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

function acceptedToolTerminalCode(evaluation, responseCompletion) {
  if (responseCompletion === "connection_closed_before_completion") return "connection_closed_before_completion";
  if (!evaluation) return "evaluation_unknown";
  if (evaluation.evaluationClass === "success") return "completed";
  if (evaluation.evaluationClass === "adapter_failure" && FAILURE_CODE_SET.has(evaluation.adapterCode)) {
    return evaluation.adapterCode;
  }
  if (evaluation.evaluationClass === "core_failure") return "core_failure";
  return "internal_transport_error";
}

function sanitizeStagedJsonRpcResponse(body, statusCode) {
  if (!Buffer.isBuffer(body)) return null;
  if (body.length === 0) return Object.freeze({ body, changed: false });
  let parsed;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    return statusCode >= 400 ? null : Object.freeze({ body, changed: false });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.jsonrpc !== "2.0") {
    return statusCode >= 400 ? null : Object.freeze({ body, changed: false });
  }
  if (!Object.hasOwn(parsed, "error")) return Object.freeze({ body, changed: false });
  if (Object.hasOwn(parsed, "result") || !parsed.error || typeof parsed.error !== "object" || Array.isArray(parsed.error)) {
    return null;
  }
  const mapped = Number.isInteger(parsed.error.code)
    ? SDK_JSON_RPC_ERROR_MAP.get(parsed.error.code)
    : null;
  const safe = mapped || SDK_JSON_RPC_ERROR_MAP.get(-32603);
  const code = mapped ? parsed.error.code : -32603;
  const id = validJsonRpcResponseId(parsed.id) ? parsed.id : null;
  const sanitizedBody = Buffer.from(JSON.stringify({
    jsonrpc: "2.0",
    error: {
      code,
      message: safe.message,
      data: { failureCode: safe.failureCode },
    },
    id,
  }), "utf8");
  return Object.freeze({ body: sanitizedBody, changed: true });
}

function validJsonRpcResponseId(value) {
  if (value === null) return true;
  if (Number.isSafeInteger(value)) return true;
  return typeof value === "string"
    && Buffer.byteLength(value, "utf8") <= ACADEMIC_REFRESH_MCP_LIMITS.maxRequestStringUtf8Bytes;
}

function validJsonRpcEnvelope(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) || body.jsonrpc !== "2.0"
    || typeof body.method !== "string") return false;
  const keys = Object.keys(body);
  if (keys.some((key) => !["jsonrpc", "id", "method", "params"].includes(key))) return false;
  if (body.method.startsWith("notifications/")) return true;
  return Object.hasOwn(body, "id");
}

function validToolCall(params) {
  if (!params || typeof params !== "object" || Array.isArray(params)
    || params.name !== ACADEMIC_REFRESH_MCP_TOOL_NAME) return false;
  const keys = Object.keys(params);
  if (keys.some((key) => !["name", "arguments", "_meta"].includes(key))) return false;
  const args = params.arguments;
  return args === undefined || (args && typeof args === "object" && !Array.isArray(args) && Object.keys(args).length === 0);
}

function authorized(header, key) {
  if (typeof header !== "string" || !header.startsWith("Bearer ") || header.indexOf("Bearer ", 1) !== -1) return false;
  const supplied = Buffer.from(header.slice(7));
  const expected = Buffer.from(key);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function sendHttpFailure(res, status, rpcCode, message, failureCode) {
  if (res.writableEnded || res.destroyed) return;
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code: rpcCode, message, data: { failureCode } },
    id: null,
  });
}

function failure(status, rpcCode, message, code) {
  return { status, rpcCode, message, code };
}

function workerFailure(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function safeLog(logger, record) {
  const allowed = {};
  for (const key of [
    "event", "adapterVersion", "wireVersion", "academicRefreshVersion", "runningSha",
    "storeRoleConfigured", "storeRoleAttestation", "bindingSetId", "terminalCode",
    "evaluationClass", "adapterStage", "adapterCode", "coreFailureCode", "responseCompletion",
    "lastSuccessfulEvaluation", "lastSuccessfulResponseCompletion", "consecutiveFailures",
    "latestFailureClass", "operatorDisposition", "durationMs", "activeRequests",
  ]) {
    if (Object.hasOwn(record, key)) allowed[key] = record[key];
  }
  try { logger(allowed); } catch { /* observability cannot affect authority */ }
}

function defaultLogger(record) {
  process.stderr.write(JSON.stringify(record) + "\n");
}

export function installServerTerminalErrorHandler(server, {
  config,
  logger = defaultLogger,
  onFailure = () => {},
} = {}) {
  let started = false;
  let terminal = false;
  const onError = () => {
    if (terminal) return;
    terminal = true;
    safeLog(logger, {
      event: started ? "mcp_server_terminal_error" : "mcp_server_start_failed",
      adapterVersion: ACADEMIC_REFRESH_MCP_ADAPTER_VERSION,
      wireVersion: ACADEMIC_REFRESH_MCP_WIRE_VERSION,
      academicRefreshVersion: "academic-refresh-v2",
      runningSha: config?.runningSha || "unknown",
      storeRoleConfigured: config?.storeRole || "unknown",
      storeRoleAttestation: "not_proven",
      bindingSetId: config?.bindingSetId || "unknown",
      terminalCode: started ? "server_runtime_error" : "server_listen_failed",
      durationMs: 0,
      activeRequests: 0,
    });
    try { onFailure(); } catch { /* terminal process disposition remains local */ }
    if (started && server.listening) {
      try { server.close(); } catch { /* terminal listener is already failing closed */ }
      try { server.closeAllConnections?.(); } catch { /* terminal listener is already failing closed */ }
    }
  };
  server.on("error", onError);
  return Object.freeze({
    markStarted() {
      if (terminal) return false;
      started = true;
      return true;
    },
    isTerminal() {
      return terminal;
    },
  });
}

export function isMainModule(metaUrl, argvPath) {
  return Boolean(argvPath && metaUrl === pathToFileURL(argvPath).href);
}

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    const config = loadAcademicRefreshMcpConfig(process.env);
    const app = createAcademicRefreshMcpApp({ config });
    const server = createAcademicRefreshHttpServer(app);
    const terminalHandler = installServerTerminalErrorHandler(server, {
      config,
      logger: defaultLogger,
      onFailure() {
        process.exitCode = 1;
      },
    });
    server.listen(config.port, "127.0.0.1", () => {
      if (!terminalHandler.markStarted()) return;
      safeLog(defaultLogger, {
        event: "mcp_server_started",
        adapterVersion: ACADEMIC_REFRESH_MCP_ADAPTER_VERSION,
        wireVersion: ACADEMIC_REFRESH_MCP_WIRE_VERSION,
        academicRefreshVersion: "academic-refresh-v2",
        runningSha: config.runningSha,
        storeRoleConfigured: config.storeRole,
        storeRoleAttestation: "not_proven",
        bindingSetId: config.bindingSetId,
        terminalCode: "listening",
        durationMs: 0,
        activeRequests: 0,
      });
    });
  } catch (error) {
    const code = error instanceof AcademicRefreshMcpConfigurationError ? error.code : "mcp_configuration_invalid";
    defaultLogger({
      event: "mcp_server_start_failed",
      adapterVersion: ACADEMIC_REFRESH_MCP_ADAPTER_VERSION,
      wireVersion: ACADEMIC_REFRESH_MCP_WIRE_VERSION,
      academicRefreshVersion: "academic-refresh-v2",
      runningSha: "unknown",
      storeRoleConfigured: "unknown",
      storeRoleAttestation: "not_proven",
      bindingSetId: "unknown",
      terminalCode: code,
      durationMs: 0,
      activeRequests: 0,
    });
    process.exitCode = 1;
  }
}
