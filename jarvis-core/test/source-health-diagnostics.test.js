import assert from "node:assert/strict";
import test from "node:test";
import {
  SOURCE_HEALTH_DIAGNOSTIC_INPUT_VERSION,
  SOURCE_HEALTH_DIAGNOSTICS_LIMITS,
  SourceHealthDiagnosticError,
  interpretSourceHealthDiagnostics,
} from "../src/diagnostics/source-health-diagnostics.js";

function baseInput(overrides = {}) {
  return {
    version: SOURCE_HEALTH_DIAGNOSTIC_INPUT_VERSION,
    source: "synthetic.source",
    scope: "bounded_scope",
    evaluatedAtUnix: 10_000,
    health: "healthy",
    freshness: "fresh",
    coverage: "complete",
    absenceAuthority: false,
    lastSuccessfulObservation: 9_900,
    lastRefreshAttempt: 9_900,
    refreshOutcome: "success",
    failureCode: null,
    observationCount: 3,
    sourceReasons: ["provider_poll_complete"],
    evidenceRefs: ["checkpoint:abc", "projection:def"],
    ...overrides,
  };
}

function codes(items) {
  return items.map((item) => item.code);
}

test("preserves independent healthy/fresh/complete/absence-false axes", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput());
  assert.equal(diagnostic.health, "healthy");
  assert.equal(diagnostic.freshness, "fresh");
  assert.equal(diagnostic.coverage, "complete");
  assert.equal(diagnostic.absenceAuthority, false);
  assert.equal(codes(diagnostic.notProven).includes("absence_not_authorized"), true);
});

test("fresh + partial is valid without granting absence", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({
    coverage: "partial",
    absenceAuthority: false,
  }));
  assert.equal(diagnostic.freshness, "fresh");
  assert.equal(diagnostic.coverage, "partial");
  assert.equal(codes(diagnostic.notProven).includes("complete_coverage_not_proven"), true);
});

test("stale + complete is valid", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({
    freshness: "stale",
    health: "degraded",
    refreshOutcome: "failed",
    failureCode: "network_error",
    lastRefreshAttempt: 9_950,
  }));
  assert.equal(diagnostic.freshness, "stale");
  assert.equal(diagnostic.coverage, "complete");
});

test("healthy + absenceAuthority false is valid", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({ absenceAuthority: false }));
  assert.equal(diagnostic.health, "healthy");
  assert.equal(diagnostic.absenceAuthority, false);
});

test("degraded + old successful observation remains valid historical evidence", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({
    health: "degraded",
    freshness: "stale",
    lastSuccessfulObservation: 1_000,
    lastRefreshAttempt: 9_900,
    refreshOutcome: "failed",
    failureCode: "transient_provider_error",
  }));
  assert.equal(diagnostic.lastSuccessfulObservation, 1_000);
  assert.equal(codes(diagnostic.reasons).includes("historical_success_retained"), true);
});

test("failed refresh after old success never advances successful observation and never proves nothing changed", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({
    health: "degraded",
    freshness: "stale",
    lastSuccessfulObservation: 8_000,
    lastRefreshAttempt: 9_900,
    refreshOutcome: "failed",
    failureCode: "network_error",
  }));
  assert.equal(diagnostic.lastSuccessfulObservation, 8_000);
  assert.equal(diagnostic.lastRefreshAttempt, 9_900);
  assert.equal(codes(diagnostic.warnings).includes("last_refresh_failed"), true);
  assert.equal(codes(diagnostic.notProven).includes("nothing_changed_not_proven"), true);
});

test("partial scope with zero observations does not prove absence", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({
    coverage: "partial",
    absenceAuthority: false,
    observationCount: 0,
  }));
  assert.equal(codes(diagnostic.notProven).includes("zero_observations_do_not_prove_absence"), true);
  assert.equal(codes(diagnostic.notProven).includes("absence_not_authorized"), true);
});

test("uninitialized source remains unknown rather than empty", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({
    health: "uninitialized",
    freshness: "uninitialized",
    coverage: "uninitialized",
    absenceAuthority: false,
    lastSuccessfulObservation: null,
    lastRefreshAttempt: null,
    refreshOutcome: "not_attempted",
    observationCount: null,
    sourceReasons: [],
  }));
  assert.equal(codes(diagnostic.unknowns).includes("health_uninitialized"), true);
  assert.equal(codes(diagnostic.unknowns).includes("freshness_uninitialized"), true);
  assert.equal(codes(diagnostic.unknowns).includes("coverage_uninitialized"), true);
  assert.equal(codes(diagnostic.notProven).includes("absence_not_authorized"), true);
});

test("unknown source state remains explicit", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({
    health: "unknown",
    freshness: "unknown",
    coverage: "unknown",
    lastSuccessfulObservation: null,
    lastRefreshAttempt: null,
    refreshOutcome: "unknown",
    observationCount: null,
  }));
  assert.equal(codes(diagnostic.unknowns).includes("health_unknown"), true);
  assert.equal(codes(diagnostic.unknowns).includes("freshness_unknown"), true);
  assert.equal(codes(diagnostic.unknowns).includes("coverage_unknown"), true);
});

test("expired source keeps expiry separate from health and coverage", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({ freshness: "expired" }));
  assert.equal(diagnostic.health, "healthy");
  assert.equal(diagnostic.coverage, "complete");
  assert.equal(diagnostic.freshness, "expired");
  assert.equal(codes(diagnostic.warnings).includes("freshness_expired"), true);
});

test("missing previous success is surfaced as unknown rather than fabricated", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({
    health: "degraded",
    freshness: "stale",
    lastSuccessfulObservation: null,
    lastRefreshAttempt: 9_900,
    refreshOutcome: "failed",
    failureCode: "network_error",
  }));
  assert.equal(diagnostic.lastSuccessfulObservation, null);
  assert.equal(codes(diagnostic.unknowns).includes("last_successful_observation_missing"), true);
});

test("missing refresh timestamp is surfaced as unknown", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({
    health: "degraded",
    freshness: "stale",
    lastRefreshAttempt: null,
    refreshOutcome: "failed",
    failureCode: "network_error",
  }));
  assert.equal(diagnostic.lastRefreshAttempt, null);
  assert.equal(codes(diagnostic.unknowns).includes("last_refresh_attempt_missing"), true);
});

test("materially future timestamps are warnings and temporal unknowns", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({
    evaluatedAtUnix: 10_000,
    lastSuccessfulObservation: 10_301,
    lastRefreshAttempt: 10_301,
  }));
  assert.equal(codes(diagnostic.warnings).includes("last_successful_observation_in_future"), true);
  assert.equal(codes(diagnostic.warnings).includes("last_refresh_attempt_in_future"), true);
  assert.equal(codes(diagnostic.unknowns).includes("successful_observation_time_reliability_unknown"), true);
});

test("unknown enum fails closed", () => {
  assert.throws(
    () => interpretSourceHealthDiagnostics(baseInput({ freshness: "super_fresh" })),
    (error) => error instanceof SourceHealthDiagnosticError && error.code === "unsupported_source_health_metadata",
  );
});

test("duplicate upstream diagnostic reasons are deduplicated deterministically", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({
    sourceReasons: ["z_reason", "a_reason", "z_reason", "a_reason"],
  }));
  const upstream = codes(diagnostic.reasons).filter((code) => code.startsWith("upstream_reason:"));
  assert.deepEqual(upstream, ["upstream_reason:a_reason", "upstream_reason:z_reason"]);
});

test("malformed metadata fails closed", () => {
  for (const bad of [null, [], "bad", 42]) {
    assert.throws(() => interpretSourceHealthDiagnostics(bad), SourceHealthDiagnosticError);
  }
});

test("unknown fields fail closed, blocking raw provider-content blobs", () => {
  assert.throws(
    () => interpretSourceHealthDiagnostics({ ...baseInput(), body: "raw provider body" }),
    (error) => error instanceof SourceHealthDiagnosticError && error.code === "unsupported_source_health_metadata",
  );
});

test("absenceAuthority false with partial coverage is preserved", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({ coverage: "partial", absenceAuthority: false }));
  assert.equal(diagnostic.absenceAuthority, false);
  assert.equal(diagnostic.coverage, "partial");
});

test("upstream absenceAuthority true may be copied only with complete coverage and is never derived", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({
    absenceAuthority: true,
    coverage: "complete",
    observationCount: 0,
  }));
  assert.equal(diagnostic.absenceAuthority, true);
  assert.equal(codes(diagnostic.notProven).includes("absence_not_authorized"), false);
  assert.equal(diagnostic.authorityBoundary.absenceAuthorityMutationAllowed, false);
});

test("partial coverage plus upstream absenceAuthority true is contradictory and fails closed", () => {
  assert.throws(
    () => interpretSourceHealthDiagnostics(baseInput({ coverage: "partial", absenceAuthority: true })),
    (error) => error instanceof SourceHealthDiagnosticError && error.code === "contradictory_source_health_metadata",
  );
});

test("failed refresh + healthy preserves health and retained previous successful observation", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({
    health: "healthy",
    freshness: "stale",
    lastSuccessfulObservation: 8_000,
    lastRefreshAttempt: 9_900,
    refreshOutcome: "failed",
    failureCode: "network_error",
  }));
  assert.equal(diagnostic.health, "healthy");
  assert.equal(diagnostic.lastSuccessfulObservation, 8_000);
  assert.equal(codes(diagnostic.reasons).includes("historical_success_retained"), true);
  assert.equal(codes(diagnostic.notProven).includes("nothing_changed_not_proven"), true);
});

test("failed refresh + fresh preserves upstream freshness for previous observation", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({
    health: "degraded",
    freshness: "fresh",
    lastSuccessfulObservation: 9_850,
    lastRefreshAttempt: 9_900,
    refreshOutcome: "failed",
    failureCode: "network_error",
  }));
  assert.equal(diagnostic.freshness, "fresh");
  assert.equal(diagnostic.lastSuccessfulObservation, 9_850);
  assert.equal(codes(diagnostic.warnings).includes("last_refresh_failed"), true);
  assert.equal(codes(diagnostic.notProven).includes("nothing_changed_not_proven"), true);
});

test("current health failed may coexist with still-fresh previous observation", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({
    health: "failed",
    freshness: "fresh",
    lastSuccessfulObservation: 9_850,
    lastRefreshAttempt: 9_900,
    refreshOutcome: "failed",
    failureCode: "transient_provider_error",
  }));
  assert.equal(diagnostic.health, "failed");
  assert.equal(diagnostic.freshness, "fresh");
  assert.equal(codes(diagnostic.warnings).includes("health_failed"), true);
  assert.equal(codes(diagnostic.notProven).includes("nothing_changed_not_proven"), true);
});

test("uninitialized health and freshness may retain historical successful observation", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({
    health: "uninitialized",
    freshness: "uninitialized",
    coverage: "unknown",
    lastSuccessfulObservation: 8_000,
    lastRefreshAttempt: 9_900,
    refreshOutcome: "unknown",
    failureCode: "state_unknown",
  }));
  assert.equal(diagnostic.lastSuccessfulObservation, 8_000);
  assert.equal(codes(diagnostic.unknowns).includes("health_uninitialized"), true);
  assert.equal(codes(diagnostic.unknowns).includes("freshness_uninitialized"), true);
});

test("successful observation after latest refresh attempt is contradictory", () => {
  assert.throws(
    () => interpretSourceHealthDiagnostics(baseInput({
      lastSuccessfulObservation: 9_901,
      lastRefreshAttempt: 9_900,
    })),
    (error) => error instanceof SourceHealthDiagnosticError && error.code === "contradictory_source_health_metadata",
  );
});

test("not_attempted refresh outcome with refresh-attempt timestamp fails closed", () => {
  assert.throws(
    () => interpretSourceHealthDiagnostics(baseInput({
      refreshOutcome: "not_attempted",
      lastRefreshAttempt: 9_900,
      failureCode: null,
    })),
    (error) => error instanceof SourceHealthDiagnosticError && error.code === "contradictory_source_health_metadata",
  );
});

test("failureCode with successful refresh outcome fails closed", () => {
  assert.throws(
    () => interpretSourceHealthDiagnostics(baseInput({
      refreshOutcome: "success",
      failureCode: "network_error",
    })),
    (error) => error instanceof SourceHealthDiagnosticError && error.code === "contradictory_source_health_metadata",
  );
});

test("deterministic ordering normalizes evidence refs and reasons", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput({
    sourceReasons: ["zeta", "alpha"],
    evidenceRefs: ["z:2", "a:1", "z:2"],
  }));
  assert.deepEqual(diagnostic.evidenceRefs, ["a:1", "z:2"]);
  const reasonCodes = codes(diagnostic.reasons);
  assert.deepEqual(reasonCodes, [...reasonCodes].sort());
});

test("repeated interpretation is byte-for-byte structurally deterministic", () => {
  const input = baseInput({ sourceReasons: ["b", "a"], evidenceRefs: ["e:2", "e:1"] });
  const first = interpretSourceHealthDiagnostics(input);
  const second = interpretSourceHealthDiagnostics(input);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.deepEqual(first, second);
});

test("interpretation does not mutate caller input", () => {
  const input = baseInput({ sourceReasons: ["z", "a", "z"], evidenceRefs: ["e:2", "e:1"] });
  const before = structuredClone(input);
  interpretSourceHealthDiagnostics(input);
  assert.deepEqual(input, before);
});

test("oversized reason metadata fails closed", () => {
  const reasons = Array.from({ length: SOURCE_HEALTH_DIAGNOSTICS_LIMITS.maxReasonCodes + 1 }, (_, index) => `reason_${index}`);
  assert.throws(
    () => interpretSourceHealthDiagnostics(baseInput({ sourceReasons: reasons })),
    (error) => error instanceof SourceHealthDiagnosticError && error.code === "source_health_metadata_too_large",
  );
});

test("oversized evidence metadata fails closed", () => {
  const refs = Array.from({ length: SOURCE_HEALTH_DIAGNOSTICS_LIMITS.maxEvidenceRefs + 1 }, (_, index) => `ref:${index}`);
  assert.throws(
    () => interpretSourceHealthDiagnostics(baseInput({ evidenceRefs: refs })),
    (error) => error instanceof SourceHealthDiagnosticError && error.code === "source_health_metadata_too_large",
  );
});

test("URL-like evidence references are rejected for privacy-minimal bounded identifiers", () => {
  assert.throws(
    () => interpretSourceHealthDiagnostics(baseInput({ evidenceRefs: ["https://example.invalid/private"] })),
    SourceHealthDiagnosticError,
  );
});

test("overlarge observation count fails closed", () => {
  assert.throws(
    () => interpretSourceHealthDiagnostics(baseInput({ observationCount: SOURCE_HEALTH_DIAGNOSTICS_LIMITS.maxObservationCount + 1 })),
    (error) => error instanceof SourceHealthDiagnosticError && error.code === "source_health_metadata_too_large",
  );
});

test("output is deeply frozen and exposes explicit non-authority boundary", () => {
  const diagnostic = interpretSourceHealthDiagnostics(baseInput());
  assert.equal(Object.isFrozen(diagnostic), true);
  assert.equal(Object.isFrozen(diagnostic.reasons), true);
  assert.equal(Object.isFrozen(diagnostic.authorityBoundary), true);
  assert.deepEqual(diagnostic.authorityBoundary, {
    sourceOfTruth: false,
    freshnessAuthority: false,
    healthAuthority: false,
    coverageAuthority: false,
    absenceAuthorityMutationAllowed: false,
    trustMutationAllowed: false,
    repairAllowed: false,
    providerCallsAllowed: false,
    worldStateMutationAllowed: false,
    checkpointMutationAllowed: false,
  });
});
