import assert from "node:assert/strict";
import test from "node:test";
import {
  sourceHealthInputFromAcademicReadModel,
  sourceHealthInputFromCalendarReadModel,
  sourceHealthInputFromManualReadModel,
} from "../src/academic/morning-source-health-inputs.js";

const NOW = 2_000_000_000;

function source(state, lastVerifiedAtUnix) {
  return { state, lastVerifiedAtUnix };
}

test("academic adapter uses the oldest verified constituent timestamp", () => {
  const result = sourceHealthInputFromAcademicReadModel({
    freshness: {
      state: "fresh",
      sources: {
        assignments: source("fresh", NOW - 60),
        submissions: source("fresh", NOW - 180),
        quizzes: source("fresh", NOW - 120),
      },
    },
    brief: { limitations: [] },
  });
  assert.equal(result.lastVerifiedAtUnix, NOW - 180);
  assert.equal(result.freshnessState, "fresh");
  assert.equal(result.scopeComplete, true);
});

test("optional stale Moodle constituent degrades aggregate source health input conservatively", () => {
  const result = sourceHealthInputFromAcademicReadModel({
    freshness: {
      state: "fresh",
      sources: {
        assignments: source("fresh", NOW - 60),
        announcements: source("stale", NOW - 600),
      },
    },
    brief: { limitations: [{ code: "projection_stale", message: "private detail" }] },
  });
  assert.equal(result.freshnessState, "stale");
  assert.equal(result.scopeComplete, false);
  assert.deepEqual(result.limitations, ["projection_stale"]);
});

test("calendar adapter retains expired state and bounded limitation codes", () => {
  const result = sourceHealthInputFromCalendarReadModel({
    freshness: {
      state: "expired",
      sources: {
        registry: source("fresh", NOW - 10),
        occurrences: source("expired", NOW - 7_200),
      },
    },
    limitations: [{ code: "calendar_freshness_expired", message: "do not copy" }],
  });
  assert.equal(result.lastVerifiedAtUnix, NOW - 7_200);
  assert.equal(result.freshnessState, "expired");
  assert.equal(result.scopeComplete, true);
  assert.deepEqual(result.limitations, ["calendar_freshness_expired"]);
});

test("manual adapter reads verified projection timestamp without provider assumptions", () => {
  const iso = new Date((NOW - 90) * 1000).toISOString();
  const result = sourceHealthInputFromManualReadModel({
    status: "verified",
    projection: { status: "verified", updatedAt: iso },
    checkpoint: null,
    limitations: [],
  }, NOW);
  assert.equal(result.lastVerifiedAtUnix, NOW - 90);
  assert.equal(result.freshnessState, "fresh");
  assert.equal(result.scopeComplete, true);
  assert.equal(result.refreshAttempted, false);
});

test("uninitialized manual state remains uninitialized instead of verified empty", () => {
  const result = sourceHealthInputFromManualReadModel({
    status: "uninitialized",
    projection: { status: "uninitialized", updatedAt: null },
    checkpoint: null,
    limitations: [{ code: "manual_commitments_uninitialized" }],
  }, NOW);
  assert.equal(result.initialized, false);
  assert.equal(result.lastVerifiedAtUnix, null);
  assert.equal(result.freshnessState, "uninitialized");
  assert.equal(result.scopeComplete, false);
});

test("provider details do not enter source-health adapter output", () => {
  const result = sourceHealthInputFromCalendarReadModel({
    freshness: { state: "fresh", sources: { occurrences: source("fresh", NOW - 30) } },
    limitations: [{ code: "calendar_role_inferred", message: "private summary", url: "https://example.test" }],
    rawProviderPayload: "secret",
  });
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("private summary"), false);
  assert.equal(serialized.includes("example.test"), false);
  assert.equal(serialized.includes("secret"), false);
});
