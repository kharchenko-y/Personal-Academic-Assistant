import assert from "node:assert/strict";
import test from "node:test";
import { sanitizedGmailStageChildEnv } from "../src/academic/gmail-readonly-stage-operator-boundary.js";

test("Gmail stage child environment allowlists system/network variables and drops unrelated secrets", () => {
  const parent = {
    PATH: process.env.PATH || "synthetic-path",
    TEMP: process.env.TEMP || process.env.TMP || ".",
    HTTPS_PROXY: "http://proxy.example:8080",
    GOOGLE_CALENDAR_REFRESH_TOKEN: "calendar-secret",
    VU_MOODLE_TOKEN: "moodle-secret",
    GITHUB_TOKEN: "github-secret",
    RANDOM_SECRET: "other-secret",
    NODE_OPTIONS: "--inspect",
    JARVIS_OPERATION_MODE: "halt",
    JARVIS_ALLOW_NETWORK: "false",
  };

  const live = sanitizedGmailStageChildEnv(parent, { live: true });
  const offline = sanitizedGmailStageChildEnv(parent, { live: false });

  for (const child of [live, offline]) {
    assert.equal(child.PATH, parent.PATH);
    assert.equal(child.HTTPS_PROXY, parent.HTTPS_PROXY);
    assert.equal("GOOGLE_CALENDAR_REFRESH_TOKEN" in child, false);
    assert.equal("VU_MOODLE_TOKEN" in child, false);
    assert.equal("GITHUB_TOKEN" in child, false);
    assert.equal("RANDOM_SECRET" in child, false);
    assert.equal("NODE_OPTIONS" in child, false);
  }

  assert.equal(live.JARVIS_OPERATION_MODE, "read_only");
  assert.equal(live.JARVIS_ALLOW_NETWORK, "true");
  assert.equal(offline.JARVIS_OPERATION_MODE, "halt");
  assert.equal(offline.JARVIS_ALLOW_NETWORK, "false");
});
