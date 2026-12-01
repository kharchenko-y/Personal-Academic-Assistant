import test from "node:test";
import assert from "node:assert/strict";

import {
  MorningBriefSourceHealthAdapterError,
  buildMorningBriefSourceHealthDiagnostics,
} from "../src/diagnostics/morning-brief-source-health-adapter.js";
import { SourceHealthDiagnosticError } from "../src/diagnostics/source-health-diagnostics.js";

const GENERATED_AT = 10_000;
const SOURCE_KEYS = ["moodle", "gmail", "calendar", "manual"];

function makeRecord(sourceId, overrides = {}) {
  const base = {
    sourceId,
    status: "fresh_verified",
    refreshAttempted: false,
    refreshSucceeded: false,
    lastVerifiedAtUnix: 9_900,
    ageSeconds: 100,
    freshnessState: "fresh",
    coverageClaim: null,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
    limitations: [],
  };
  const record = { ...base, ...overrides };

  if (Object.hasOwn(overrides, "lastVerifiedAtUnix") && !Object.hasOwn(overrides, "ageSeconds")) {
    record.ageSeconds = record.lastVerifiedAtUnix === null
      ? null
      : GENERATED_AT - record.lastVerifiedAtUnix;
  }

  if (!Object.hasOwn(overrides, "limitations")) {
    const mandatory = {
      refresh_unavailable: "current_refresh_unavailable",
      refresh_failed: "current_refresh_failed",
      stale_verified: "verified_state_stale",
      uninitialized: "source_uninitialized",
      not_connected: "source_not_connected",
    }[record.status];
    record.limitations = mandatory ? [mandatory] : [];
  }

  return record;
}

function deriveOverallHealth(sources) {
  const records = Object.values(sources);
  const required = records.filter((record) => record.status !== "not_connected");
  if (required.length === 0) return "insufficient";
  if (required.some((record) => record.status === "uninitialized")) return "insufficient";
  if (required.some((record) => record.status !== "fresh_verified" || record.limitations.length > 0)) return "degraded";
  return "healthy";
}

function makeSourceHealth(overrides = {}) {
  const sources = Object.fromEntries(
    SOURCE_KEYS.map((sourceKey) => [sourceKey, makeRecord(sourceKey, overrides[sourceKey] ?? {})]),
  );
  return {
    version: "morning-source-health-v1",
    generatedAtUnix: GENERATED_AT,
    overallHealth: deriveOverallHealth(sources),
    sources,
  };
}

function diagnosticFor(sourceHealth, sourceKey = "moodle") {
  return buildMorningBriefSourceHealthDiagnostics({ sourceHealth }).diagnostics[sourceKey];
}

function codes(items) {
  return items.map((item) => item.code);
}

test("returns the specified adapter envelope around four canonical diagnostics", () => {
  const output = buildMorningBriefSourceHealthDiagnostics({ sourceHealth: makeSourceHealth() });

  assert.deepEqual(Object.keys(output), ["version", "sourceHealthVersion", "generatedAtUnix", "diagnostics"]);
  assert.equal(output.version, "morning-brief-source-health-adapter-v1");
  assert.equal(output.sourceHealthVersion, "morning-source-health-v1");
  assert.equal(output.generatedAtUnix, GENERATED_AT);
  assert.deepEqual(Object.keys(output.diagnostics), SOURCE_KEYS);
  assert.equal(Object.hasOwn(output, "overallHealth"), false);

  for (const sourceKey of SOURCE_KEYS) {
    const diagnostic = output.diagnostics[sourceKey];
    assert.equal(diagnostic.version, "source-health-diagnostics-v1");
    assert.equal(diagnostic.source, sourceKey);
    assert.equal(diagnostic.evaluatedAtUnix, GENERATED_AT);
  }
});

test("uses sourceHealth.generatedAtUnix as evaluatedAtUnix instead of wall clock", () => {
  const sourceHealth = makeSourceHealth();
  sourceHealth.generatedAtUnix = 123_456;
  for (const record of Object.values(sourceHealth.sources)) {
    record.lastVerifiedAtUnix = 123_400;
    record.ageSeconds = 56;
  }

  const output = buildMorningBriefSourceHealthDiagnostics({ sourceHealth });
  assert.equal(output.generatedAtUnix, 123_456);
  assert.equal(output.diagnostics.moodle.evaluatedAtUnix, 123_456);
  assert.equal(output.diagnostics.manual.evaluatedAtUnix, 123_456);
});

test("maps not_connected to uninitialized health and coverage without deriving freshness", () => {
  const sourceHealth = makeSourceHealth({
    moodle: {
      status: "not_connected",
      lastVerifiedAtUnix: 9_000,
      freshnessState: "fresh",
      refreshAttempted: false,
      refreshSucceeded: false,
    },
  });

  const diagnostic = diagnosticFor(sourceHealth);
  assert.equal(diagnostic.health, "uninitialized");
  assert.equal(diagnostic.coverage, "uninitialized");
  assert.equal(diagnostic.freshness, "fresh");
  assert.equal(diagnostic.lastSuccessfulObservation, 9_000);
});

test("maps uninitialized to uninitialized health and coverage while retaining historical success", () => {
  const sourceHealth = makeSourceHealth({
    gmail: {
      status: "uninitialized",
      freshnessState: "uninitialized",
      lastVerifiedAtUnix: 8_500,
      refreshAttempted: false,
      refreshSucceeded: false,
    },
  });

  const diagnostic = diagnosticFor(sourceHealth, "gmail");
  assert.equal(diagnostic.health, "uninitialized");
  assert.equal(diagnostic.freshness, "uninitialized");
  assert.equal(diagnostic.coverage, "uninitialized");
  assert.equal(diagnostic.lastSuccessfulObservation, 8_500);
});

test("maps every other current Morning status to unknown generic health and coverage", () => {
  const cases = [
    ["fresh_verified", { freshnessState: "fresh" }],
    ["stale_verified", { freshnessState: "stale" }],
    ["refresh_unavailable", { freshnessState: "fresh", refreshAttempted: true, refreshSucceeded: false }],
    ["refresh_failed", { freshnessState: "fresh", refreshAttempted: true, refreshSucceeded: false }],
    ["incomplete", { freshnessState: "incomplete" }],
  ];

  for (const [status, extra] of cases) {
    const diagnostic = diagnosticFor(makeSourceHealth({ moodle: { status, ...extra } }));
    assert.equal(diagnostic.health, "unknown", status);
    assert.equal(diagnostic.coverage, "unknown", status);
  }
});

test("maps explicit Morning temporal freshness states directly", () => {
  for (const freshnessState of ["fresh", "stale", "expired", "unknown", "uninitialized"]) {
    const diagnostic = diagnosticFor(makeSourceHealth({
      moodle: { status: "incomplete", freshnessState },
    }));
    assert.equal(diagnostic.freshness, freshnessState);
  }
});

test("falls back from Morning-only incomplete freshness to generic unknown", () => {
  const diagnostic = diagnosticFor(makeSourceHealth({
    calendar: { status: "incomplete", freshnessState: "incomplete" },
  }), "calendar");

  assert.equal(diagnostic.freshness, "unknown");
  assert.equal(diagnostic.coverage, "unknown");
});

test("uses coverageClaim only as diagnostic scope", () => {
  const diagnostic = diagnosticFor(makeSourceHealth({
    moodle: { coverageClaim: "course.deadlines" },
  }));

  assert.equal(diagnostic.scope, "course.deadlines");
  assert.equal(diagnostic.coverage, "unknown");
});

test("preserves absenceClaimAllowed exactly and leaves canonical rejection intact", () => {
  const sourceHealth = makeSourceHealth({
    moodle: { absenceClaimAllowed: true },
  });

  assert.throws(
    () => buildMorningBriefSourceHealthDiagnostics({ sourceHealth }),
    (error) => error instanceof SourceHealthDiagnosticError
      && error.code === "contradictory_source_health_metadata",
  );
});

test("keeps lastRefreshAttempt and observationCount unknown instead of inventing evidence", () => {
  const diagnostic = diagnosticFor(makeSourceHealth());
  assert.equal(diagnostic.lastRefreshAttempt, null);
  assert.equal(diagnostic.observationCount, null);
  assert.equal(diagnostic.absenceAuthority, false);
  assert.ok(codes(diagnostic.unknowns).includes("observation_count_unknown"));
  assert.ok(codes(diagnostic.notProven).includes("absence_not_authorized"));
});

test("dispatches false/false refresh flags as not_attempted for non-refresh statuses", () => {
  assert.equal(diagnosticFor(makeSourceHealth()).refreshOutcome, "not_attempted");
});

test("dispatches true/true refresh flags as success", () => {
  const diagnostic = diagnosticFor(makeSourceHealth({
    moodle: { status: "fresh_verified", refreshAttempted: true, refreshSucceeded: true },
  }));
  assert.equal(diagnostic.refreshOutcome, "success");
});

test("dispatches explicit refresh_failed true/false as failed", () => {
  const diagnostic = diagnosticFor(makeSourceHealth({
    moodle: { status: "refresh_failed", refreshAttempted: true, refreshSucceeded: false },
  }));
  assert.equal(diagnostic.refreshOutcome, "failed");
});

test("dispatches refresh_unavailable true/false as unknown rather than failed", () => {
  const diagnostic = diagnosticFor(makeSourceHealth({
    calendar: {
      status: "refresh_unavailable",
      refreshAttempted: true,
      refreshSucceeded: false,
      freshnessState: "fresh",
    },
  }), "calendar");

  assert.equal(diagnostic.health, "unknown");
  assert.equal(diagnostic.freshness, "fresh");
  assert.equal(diagnostic.refreshOutcome, "unknown");
  assert.ok(codes(diagnostic.unknowns).includes("refresh_outcome_unknown"));
  assert.equal(codes(diagnostic.warnings).includes("last_refresh_failed"), false);
});

test("failed refresh coexists with generic health unknown and explicit freshness fresh", () => {
  const diagnostic = diagnosticFor(makeSourceHealth({
    gmail: {
      status: "refresh_failed",
      refreshAttempted: true,
      refreshSucceeded: false,
      freshnessState: "fresh",
      lastVerifiedAtUnix: 9_700,
    },
  }), "gmail");

  assert.equal(diagnostic.health, "unknown");
  assert.equal(diagnostic.freshness, "fresh");
  assert.equal(diagnostic.refreshOutcome, "failed");
  assert.equal(diagnostic.lastSuccessfulObservation, 9_700);
  assert.equal(diagnostic.lastRefreshAttempt, null);
  assert.ok(codes(diagnostic.notProven).includes("nothing_changed_not_proven"));
  assert.ok(codes(diagnostic.reasons).includes("historical_success_retained"));
});

test("preserves bounded refresh_failed failureCode through canonical diagnostics", () => {
  const diagnostic = diagnosticFor(makeSourceHealth({
    moodle: { status: "refresh_failed", refreshAttempted: true, refreshSucceeded: false },
  }));

  assert.ok(codes(diagnostic.reasons).includes("failure_code:refresh_failed"));
});

test("preserves bounded refresh_unavailable failureCode with unknown refresh outcome", () => {
  const diagnostic = diagnosticFor(makeSourceHealth({
    moodle: { status: "refresh_unavailable", refreshAttempted: true, refreshSucceeded: false },
  }));

  assert.equal(diagnostic.refreshOutcome, "unknown");
  assert.ok(codes(diagnostic.reasons).includes("failure_code:refresh_unavailable"));
});

test("preserves exact Morning status and bounded limitations as sourceReasons", () => {
  const diagnostic = diagnosticFor(makeSourceHealth({
    moodle: {
      limitations: ["provider_warning", "scope_limited"],
    },
  }));

  const reasonCodes = codes(diagnostic.reasons);
  assert.ok(reasonCodes.includes("upstream_reason:fresh_verified"));
  assert.ok(reasonCodes.includes("upstream_reason:provider_warning"));
  assert.ok(reasonCodes.includes("upstream_reason:scope_limited"));
});

test("sorts and bounds limitation sourceReasons to ten plus truncation marker", () => {
  const limitations = Array.from({ length: 14 }, (_, index) => `limit_${String(14 - index).padStart(2, "0")}`);
  const diagnostic = diagnosticFor(makeSourceHealth({ moodle: { limitations } }));
  const upstream = codes(diagnostic.reasons)
    .filter((code) => code.startsWith("upstream_reason:"))
    .map((code) => code.slice("upstream_reason:".length));

  const expectedLimitations = [...limitations].sort().slice(0, 10);
  assert.deepEqual(
    upstream,
    [...new Set(["fresh_verified", ...expectedLimitations, "limitations_truncated"])].sort(),
  );
  assert.equal(upstream.length, 12);
});

test("does not invent evidenceRefs from Morning metadata", () => {
  const diagnostic = diagnosticFor(makeSourceHealth({
    moodle: { limitations: ["provider_warning"] },
  }));
  assert.deepEqual(diagnostic.evidenceRefs, []);
});

test("fails closed when refreshSucceeded=true but refreshAttempted=false", () => {
  assertAdapterContradiction(makeSourceHealth({
    moodle: { refreshAttempted: false, refreshSucceeded: true },
  }));
});

test("fails closed when refresh_failed omits refreshAttempted", () => {
  assertAdapterContradiction(makeSourceHealth({
    moodle: { status: "refresh_failed", refreshAttempted: false, refreshSucceeded: false },
  }));
});

test("fails closed when refresh_unavailable omits refreshAttempted instead of dropping unavailable semantics", () => {
  assertAdapterContradiction(makeSourceHealth({
    moodle: { status: "refresh_unavailable", refreshAttempted: false, refreshSucceeded: false },
  }));
});

test("fails closed when refresh_unavailable claims refresh success", () => {
  assertAdapterContradiction(makeSourceHealth({
    calendar: { status: "refresh_unavailable", refreshAttempted: true, refreshSucceeded: true },
  }));
});

test("fails closed when a steady status hides an unsuccessful attempted refresh", () => {
  assertAdapterContradiction(makeSourceHealth({
    moodle: { status: "fresh_verified", refreshAttempted: true, refreshSucceeded: false },
  }));
});

test("fails closed when not_connected carries refresh activity", () => {
  assertAdapterContradiction(makeSourceHealth({
    moodle: { status: "not_connected", refreshAttempted: true, refreshSucceeded: true },
  }));
});

test("fails closed when uninitialized carries refresh activity", () => {
  assertAdapterContradiction(makeSourceHealth({
    manual: { status: "uninitialized", freshnessState: "uninitialized", refreshAttempted: true, refreshSucceeded: false },
  }));
});

test("fails closed when fresh_verified lacks matching fresh verified evidence", () => {
  assertAdapterContradiction(makeSourceHealth({
    moodle: { status: "fresh_verified", freshnessState: "unknown", lastVerifiedAtUnix: null },
  }));
});

test("fails closed when stale_verified lacks matching stale or expired evidence", () => {
  assertAdapterContradiction(makeSourceHealth({
    moodle: { status: "stale_verified", freshnessState: "fresh" },
  }));
});

test("fails closed when record.sourceId disagrees with the named source key", () => {
  const sourceHealth = makeSourceHealth();
  sourceHealth.sources.moodle.sourceId = "gmail";

  assert.throws(
    () => buildMorningBriefSourceHealthDiagnostics({ sourceHealth }),
    (error) => error instanceof MorningBriefSourceHealthAdapterError
      && error.code === "source_id_mismatch",
  );
});

test("fails closed on wrong Morning envelope version", () => {
  const sourceHealth = makeSourceHealth();
  sourceHealth.version = "morning-source-health-v2";
  assert.throws(() => buildMorningBriefSourceHealthDiagnostics({ sourceHealth }), MorningBriefSourceHealthAdapterError);
});

test("fails closed on unknown envelope or record fields", () => {
  const badEnvelope = makeSourceHealth();
  badEnvelope.providerPayload = { secret: true };
  assert.throws(() => buildMorningBriefSourceHealthDiagnostics({ sourceHealth: badEnvelope }), MorningBriefSourceHealthAdapterError);

  const badRecord = makeSourceHealth();
  badRecord.sources.gmail.rawBody = "forbidden";
  assert.throws(() => buildMorningBriefSourceHealthDiagnostics({ sourceHealth: badRecord }), MorningBriefSourceHealthAdapterError);
});

test("fails closed on unsupported Morning status or freshness enums", () => {
  const badStatus = makeSourceHealth({ moodle: { status: "healthy" } });
  assert.throws(() => buildMorningBriefSourceHealthDiagnostics({ sourceHealth: badStatus }), MorningBriefSourceHealthAdapterError);

  const badFreshness = makeSourceHealth({ moodle: { freshnessState: "complete" } });
  assert.throws(() => buildMorningBriefSourceHealthDiagnostics({ sourceHealth: badFreshness }), MorningBriefSourceHealthAdapterError);
});

test("fails closed on impossible verification age or future verification time", () => {
  assertAdapterContradiction(makeSourceHealth({ moodle: { lastVerifiedAtUnix: 9_900, ageSeconds: 99 } }));
  assertAdapterContradiction(makeSourceHealth({ moodle: { lastVerifiedAtUnix: 10_001, ageSeconds: -1 } }));
});

test("fails closed on malformed coverage claims and impossible limitation metadata", () => {
  const badScope = makeSourceHealth({ moodle: { coverageClaim: "https://provider.example/raw" } });
  assert.throws(() => buildMorningBriefSourceHealthDiagnostics({ sourceHealth: badScope }), MorningBriefSourceHealthAdapterError);

  assertAdapterContradiction(makeSourceHealth({ moodle: { limitations: ["bounded", "bounded"] } }));

  const oversized = makeSourceHealth({
    moodle: { limitations: Array.from({ length: 21 }, (_, index) => `limit_${index}`) },
  });
  assert.throws(() => buildMorningBriefSourceHealthDiagnostics({ sourceHealth: oversized }), MorningBriefSourceHealthAdapterError);
});

test("is deterministic for repeated equivalent input", () => {
  const sourceHealth = makeSourceHealth({
    gmail: { status: "refresh_failed", refreshAttempted: true, refreshSucceeded: false, freshnessState: "fresh" },
    calendar: { status: "stale_verified", freshnessState: "expired" },
  });

  const first = buildMorningBriefSourceHealthDiagnostics({ sourceHealth });
  const second = buildMorningBriefSourceHealthDiagnostics({ sourceHealth: structuredClone(sourceHealth) });
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
});

test("does not mutate the supplied morning-source-health-v1 envelope", () => {
  const sourceHealth = makeSourceHealth({
    moodle: { coverageClaim: "course.deadlines", limitations: ["scope_limited"] },
    gmail: { status: "refresh_failed", refreshAttempted: true, refreshSucceeded: false, freshnessState: "fresh" },
  });
  const before = structuredClone(sourceHealth);

  buildMorningBriefSourceHealthDiagnostics({ sourceHealth });
  assert.deepEqual(sourceHealth, before);
});

test("freezes the adapter envelope, diagnostics map, and canonical diagnostics", () => {
  const output = buildMorningBriefSourceHealthDiagnostics({ sourceHealth: makeSourceHealth() });
  assert.equal(Object.isFrozen(output), true);
  assert.equal(Object.isFrozen(output.diagnostics), true);
  assert.equal(Object.isFrozen(output.diagnostics.moodle), true);
  assert.equal(Object.isFrozen(output.diagnostics.moodle.authorityBoundary), true);
});

function assertAdapterContradiction(sourceHealth) {
  assert.throws(
    () => buildMorningBriefSourceHealthDiagnostics({ sourceHealth }),
    (error) => error instanceof MorningBriefSourceHealthAdapterError
      && error.code === "contradictory_morning_source_health",
  );
}
