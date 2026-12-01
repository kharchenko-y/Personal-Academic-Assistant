import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "../src/mcp");

test("production MCP import graph has no provider/OAuth/CLI/writable-store/direct-builder path", async () => {
  const names = [
    "academic-refresh-contract.js",
    "academic-refresh-config.js",
    "academic-refresh-runtime.js",
    "academic-refresh-worker.js",
    "academic-refresh-server.js",
  ];
  const combined = (await Promise.all(names.map((name) => readFile(path.join(SRC, name), "utf8")))).join("\n");
  for (const forbidden of [
    "../store.js",
    "/connectors/",
    "/cli/",
    "vu-moodle-connector",
    "node:child_process",
    "buildLocalMorningShadowReadModel",
    "moodle-client",
    "gmail-readonly-client",
    "google-calendar-client",
    "google-oauth",
  ]) {
    assert.equal(combined.includes(forbidden), false, "forbidden production reachability: " + forbidden);
  }
  assert.equal(combined.includes("openReadOnlyStore"), true);
  assert.equal(combined.includes("buildBoundedLocalMorningShadowReadModel"), true);
  assert.equal(combined.includes("buildAcademicRefreshV1"), true);
});

test("binding admission does not perform raw getProjectionScope preflight", async () => {
  const runtime = await readFile(path.join(SRC, "academic-refresh-runtime.js"), "utf8");
  assert.equal(runtime.includes(".getProjectionScope("), false);
  const materializeIndex = runtime.indexOf("materialize({");
  const bindingIndex = runtime.indexOf("validateConfiguredBindings(model, config)");
  assert.ok(materializeIndex >= 0 && bindingIndex > materializeIndex);
});

test("absolute request deadline middleware is established before JSON body parser", async () => {
  const server = await readFile(path.join(SRC, "academic-refresh-server.js"), "utf8");
  const deadlineIndex = server.indexOf("deadlineAtMs: startedAtMs + ACADEMIC_REFRESH_MCP_LIMITS.requestDeadlineMs");
  const parserIndex = server.indexOf("express.json({");
  assert.ok(deadlineIndex >= 0 && parserIndex > deadlineIndex);
  assert.equal(server.includes("new Worker("), true);
  assert.equal(server.includes("worker.terminate()"), true);
  assert.equal(server.includes("res.destroy()"), true);
  assert.equal(server.includes("responseBuffer.failDeadline()"), true);
});

test("parent server does not import or open World State", async () => {
  const server = await readFile(path.join(SRC, "academic-refresh-server.js"), "utf8");
  assert.equal(server.includes("read-only-store.js"), false);
  assert.equal(server.includes("openReadOnlyStore"), false);
  const worker = await readFile(path.join(SRC, "academic-refresh-worker.js"), "utf8");
  assert.equal(worker.includes("academic-refresh-runtime.js"), true);
});

test("workspace declares MCP/Express/Zod directly and dedicated launch script", async () => {
  const pkg = JSON.parse(await readFile(path.resolve(HERE, "../package.json"), "utf8"));
  assert.equal(pkg.dependencies["@modelcontextprotocol/sdk"], "^1.30.0");
  assert.equal(pkg.dependencies.express, "^5.2.1");
  assert.equal(pkg.dependencies.zod, "^4.5.4");
  assert.equal(pkg.scripts["mcp:academic-refresh"], "node src/mcp/academic-refresh-server.js");
});


test("authoritative HTTP boundary freezes proxy, header, structure and response limits", async () => {
  const server = await readFile(path.join(SRC, "academic-refresh-server.js"), "utf8");
  const contract = await readFile(path.join(SRC, "academic-refresh-contract.js"), "utf8");
  assert.equal(server.includes('app.set("trust proxy", false)'), true);
  assert.equal(server.includes("createAcademicRefreshHttpServer"), true);
  assert.equal(server.includes("maxHeaderSize: ACADEMIC_REFRESH_MCP_LIMITS.maxRequestHeaderUtf8Bytes"), true);
  assert.equal(server.includes("installBoundedJsonRpcResponseBuffer"), true);
  assert.equal(server.includes("origin_not_allowed"), true);
  assert.equal(server.includes("content_encoding_not_allowed"), true);
  assert.equal(server.includes("unsupported_media_type"), true);
  assert.equal(server.includes("request_structure_invalid"), true);
  assert.equal(contract.includes("maxRequestHeaderUtf8Bytes: 16_384"), true);
  assert.equal(contract.includes("maxRequestHeaderCount: 64"), true);
  assert.equal(contract.includes("maxRequestJsonDepth: 32"), true);
  assert.equal(contract.includes("maxRequestJsonNodes: 2_048"), true);
});

test("production listener is loopback-only and no forwarded header becomes authority", async () => {
  const server = await readFile(path.join(SRC, "academic-refresh-server.js"), "utf8");
  assert.equal(server.includes('server.listen(config.port, "127.0.0.1"'), true);
  assert.equal(server.includes("x-forwarded-host"), false);
  assert.equal(server.includes("x-forwarded-for"), false);
  assert.equal(server.includes("forwarded"), false);
});


test("Node parser boundary exposes all headers to userland and freezes <=15s production timeouts", async () => {
  const server = await readFile(path.join(SRC, "academic-refresh-server.js"), "utf8");
  const contract = await readFile(path.join(SRC, "academic-refresh-contract.js"), "utf8");
  assert.equal(server.includes("server.maxHeadersCount = 0"), true);
  assert.equal(server.includes("headersTimeout: headersTimeoutMs"), true);
  assert.equal(server.includes("requestTimeout: requestTimeoutMs"), true);
  assert.equal(server.includes("connectionsCheckingInterval: connectionsCheckingIntervalMs"), true);
  assert.equal(contract.includes("parserHeadersTimeoutMs: 14_000"), true);
  assert.equal(contract.includes("parserRequestTimeoutMs: 14_000"), true);
  assert.equal(contract.includes("parserConnectionsCheckingIntervalMs: 1_000"), true);
});
