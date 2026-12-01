import assert from "node:assert/strict";
import test from "node:test";
import { summarizeCapabilities as summarizeShared } from "../src/capabilities.js";
import { READ_ONLY_FUNCTIONS } from "../src/moodle-client.js";
import { summarizeCapabilities as summarizeServer } from "../src/server.js";

function siteWith(functionNames) {
  return functionNames === null
    ? { release: "5.x" }
    : { functions: functionNames.map((name) => ({ name })) };
}

test("shared capability summary matches MCP readiness for full and unknown lists", () => {
  const full = [...READ_ONLY_FUNCTIONS];
  assert.deepEqual(summarizeShared(siteWith(full)), summarizeServer(siteWith(full)));
  assert.deepEqual(summarizeShared(siteWith(null)), summarizeServer(siteWith(null)));
});

test("shared capability summary matches MCP readiness for every missing audited function", () => {
  const full = [...READ_ONLY_FUNCTIONS];
  for (const missing of full) {
    const advertised = full.filter((name) => name !== missing);
    assert.deepEqual(
      summarizeShared(siteWith(advertised)),
      summarizeServer(siteWith(advertised)),
      `capability summary drifted when ${missing} is unavailable`,
    );
  }
});
