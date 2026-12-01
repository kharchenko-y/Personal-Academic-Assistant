import assert from "node:assert/strict";
import { request } from "node:http";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createApp, isMainModule, parseAllowedHosts } from "../src/server.js";

test("main-module detection uses a platform-safe file URL", () => {
  const entryPath = process.argv[1];
  assert.equal(isMainModule(pathToFileURL(entryPath).href, entryPath), true);
  assert.equal(isMainModule("file:///different/server.js", entryPath), false);
  assert.equal(isMainModule(pathToFileURL(entryPath).href, undefined), false);
});

test("HTTP endpoint rejects missing connector authorization", async () => {
  const app = createApp({ client: {}, connectorKey: "123456789012345678901234" });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(response.status, 401);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test("health endpoint exposes no secrets", async () => {
  const app = createApp({ client: {}, connectorKey: "123456789012345678901234" });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.deepEqual(await response.json(), { ok: true, service: "vu-moodle", version: "0.1.12" });
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test("rejects an unlisted Host header before connector authorization", async () => {
  const app = createApp({ client: {}, connectorKey: "123456789012345678901234" });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  try {
    const response = await requestWithHost(port, "attacker.example");
    assert.equal(response.status, 403);
    assert.equal(JSON.parse(response.body).error.message, "Invalid Host: attacker.example");
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test("accepts an explicitly configured deployment hostname", async () => {
  const app = createApp({ client: {}, connectorKey: "123456789012345678901234", allowedHosts: ["connector.example"] });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  try {
    const response = await requestWithHost(port, "connector.example");
    assert.equal(response.status, 200);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test("ALLOWED_HOSTS parsing is normalized and fail-closed", () => {
  assert.deepEqual(parseAllowedHosts(undefined), ["localhost", "127.0.0.1", "[::1]"]);
  assert.deepEqual(parseAllowedHosts("Connector.Example, localhost,connector.example"), ["connector.example", "localhost"]);
  assert.throws(() => parseAllowedHosts("*"), /Invalid ALLOWED_HOSTS entry/);
  assert.throws(() => parseAllowedHosts("https:\/\/connector.example"), /Invalid ALLOWED_HOSTS entry/);
  assert.throws(() => parseAllowedHosts("connector.example:443"), /Invalid ALLOWED_HOSTS entry/);
  assert.throws(() => parseAllowedHosts(""), /must contain between 1 and 50 hostnames/);
});

function requestWithHost(port, host) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path: "/healthz", headers: { host } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}
