import test from "node:test";
import assert from "node:assert/strict";
import { buildMorningSourceHealth, deriveMorningSourceHealth } from "../src/academic/morning-source-health.js";

const NOW = 1_787_000_000;

function verified(overrides = {}) {
  return {
    connected: true,
    initialized: true,
    refreshAttempted: true,
    refreshSucceeded: true,
    lastVerifiedAtUnix: NOW - 300,
    freshnessState: "fresh",
    scopeComplete: true,
    coverageClaim: "bounded_scope_only",
    absenceClaimAllowed: true,
    limitations: [],
    ...overrides,
  };
}

test("fresh verified source produces healthy bounded source record without source-level absence authority", () => {
  const result = deriveMorningSourceHealth({ sourceId: "moodle", nowUnix: NOW, input: verified() });
  assert.equal(result.status, "fresh_verified");
  assert.equal(result.ageSeconds, 300);
  assert.equal(result.refreshSucceeded, true);
  assert.equal(result.absenceClaimAllowed, false);
  assert.equal(result.teamsAbsenceClaimAllowed, false);
});

test("unavailable current refresh preserves recent last-verified provenance without negative claim", () => {
  const result = deriveMorningSourceHealth({
    sourceId: "moodle",
    nowUnix: NOW,
    input: verified({
      refreshAttempted: true,
      refreshSucceeded: false,
      refreshUnavailable: true,
      lastVerifiedAtUnix: NOW - 360,
      absenceClaimAllowed: true,
    }),
  });
  assert.equal(result.status, "refresh_unavailable");
  assert.equal(result.lastVerifiedAtUnix, NOW - 360);
  assert.equal(result.ageSeconds, 360);
  assert.equal(result.absenceClaimAllowed, false);
  assert.ok(result.limitations.includes("current_refresh_unavailable"));
});

test("failed refresh does not become fresh or empty", () => {
  const result = deriveMorningSourceHealth({
    sourceId: "moodle",
    nowUnix: NOW,
    input: verified({ refreshSucceeded: false, refreshFailed: true, absenceClaimAllowed: true }),
  });
  assert.equal(result.status, "refresh_failed");
  assert.equal(result.absenceClaimAllowed, false);
});

test("stale verified source remains visible with explicit age", () => {
  const result = deriveMorningSourceHealth({
    sourceId: "calendar",
    nowUnix: NOW,
    input: verified({ lastVerifiedAtUnix: NOW - 90_000, freshnessState: "stale" }),
  });
  assert.equal(result.status, "stale_verified");
  assert.equal(result.ageSeconds, 90_000);
  assert.equal(result.absenceClaimAllowed, false);
  assert.ok(result.limitations.includes("verified_state_stale"));
});

test("incomplete source remains non-healthy even when recent", () => {
  const result = deriveMorningSourceHealth({
    sourceId: "moodle",
    nowUnix: NOW,
    input: verified({ scopeComplete: false, freshnessState: "incomplete", absenceClaimAllowed: true }),
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.absenceClaimAllowed, false);
});

test("uninitialized and not-connected are distinct", () => {
  const uninitialized = deriveMorningSourceHealth({
    sourceId: "manual",
    nowUnix: NOW,
    input: { connected: true, initialized: false, freshnessState: "uninitialized" },
  });
  const disconnected = deriveMorningSourceHealth({ sourceId: "calendar", nowUnix: NOW, input: null });
  assert.equal(uninitialized.status, "uninitialized");
  assert.equal(disconnected.status, "not_connected");
});

test("materialized invalid source without trusted verification time is incomplete, not uninitialized", () => {
  const result = deriveMorningSourceHealth({
    sourceId: "gmail",
    nowUnix: NOW,
    input: {
      connected: true,
      initialized: true,
      lastVerifiedAtUnix: null,
      freshnessState: "incomplete",
      scopeComplete: false,
      coverageClaim: null,
      limitations: ["gmail_durable_state_invalid"],
    },
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.lastVerifiedAtUnix, null);
  assert.equal(result.ageSeconds, null);
  assert.equal(result.freshnessState, "incomplete");
  assert.ok(result.limitations.includes("gmail_durable_state_invalid"));
});

test("materialized source cannot claim fresh verification without a trusted timestamp", () => {
  const result = deriveMorningSourceHealth({
    sourceId: "gmail",
    nowUnix: NOW,
    input: {
      connected: true,
      initialized: true,
      lastVerifiedAtUnix: null,
      freshnessState: "fresh",
      scopeComplete: true,
      coverageClaim: "gmail_query_scope_only",
      limitations: [],
    },
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.freshnessState, "unknown");
  assert.equal(result.lastVerifiedAtUnix, null);
});

test("Gmail can never promote bounded query health into Gmail or Teams absence authority", () => {
  const result = deriveMorningSourceHealth({
    sourceId: "gmail",
    nowUnix: NOW,
    input: verified({
      coverageClaim: "gmail_query_scope_only",
      absenceClaimAllowed: true,
      teamsAbsenceClaimAllowed: true,
    }),
  });
  assert.equal(result.status, "fresh_verified");
  assert.equal(result.coverageClaim, "gmail_query_scope_only");
  assert.equal(result.absenceClaimAllowed, false);
  assert.equal(result.teamsAbsenceClaimAllowed, false);
});

test("privacy-minimal output ignores provider payload fields and only preserves bounded limitation codes", () => {
  const result = deriveMorningSourceHealth({
    sourceId: "gmail",
    nowUnix: NOW,
    input: verified({
      rawBody: "secret body",
      senderAddress: "person@example.com",
      subject: "private subject",
      url: "https://example.com/tracker",
      oauthToken: "secret-token",
      limitations: [
        { code: "pagination_truncated", detail: "private provider detail" },
        { code: "INVALID SPACE", body: "do not copy" },
      ],
    }),
  });
  const serialized = JSON.stringify(result);
  assert.ok(result.limitations.includes("pagination_truncated"));
  assert.equal(serialized.includes("secret body"), false);
  assert.equal(serialized.includes("person@example.com"), false);
  assert.equal(serialized.includes("private subject"), false);
  assert.equal(serialized.includes("example.com/tracker"), false);
  assert.equal(serialized.includes("secret-token"), false);
  assert.equal(serialized.includes("private provider detail"), false);
});

test("overall health is healthy only when every connected source is fresh verified", () => {
  const result = buildMorningSourceHealth({
    nowUnix: NOW,
    moodle: verified(),
    gmail: verified({ coverageClaim: "gmail_query_scope_only", absenceClaimAllowed: false }),
    calendar: verified(),
    manual: verified(),
  });
  assert.equal(result.overallHealth, "healthy");
});

test("overall health degrades when a refresh is unavailable but retains usable verified state", () => {
  const result = buildMorningSourceHealth({
    nowUnix: NOW,
    moodle: verified({ refreshSucceeded: false, refreshUnavailable: true, absenceClaimAllowed: true }),
    gmail: null,
    calendar: verified(),
    manual: verified(),
  });
  assert.equal(result.overallHealth, "degraded");
  assert.equal(result.sources.moodle.status, "refresh_unavailable");
  assert.equal(result.sources.moodle.absenceClaimAllowed, false);
});

test("overall health is insufficient when a connected required source is uninitialized", () => {
  const result = buildMorningSourceHealth({
    nowUnix: NOW,
    moodle: { connected: true, initialized: false },
    gmail: null,
    calendar: null,
    manual: null,
  });
  assert.equal(result.overallHealth, "insufficient");
});

test("contradictory refresh states fail closed", () => {
  assert.throws(() => deriveMorningSourceHealth({
    sourceId: "moodle",
    nowUnix: NOW,
    input: verified({ refreshSucceeded: true, refreshUnavailable: true }),
  }), /successful refresh/);
  assert.throws(() => deriveMorningSourceHealth({
    sourceId: "calendar",
    nowUnix: NOW,
    input: verified({ refreshAttempted: false, refreshSucceeded: true }),
  }), /refreshAttempted=true/);
});
