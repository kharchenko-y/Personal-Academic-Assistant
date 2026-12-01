import test from "node:test";
import assert from "node:assert/strict";

import {
  buildContextPack,
} from "../src/context/context-pack.js";
import {
  SOURCE_HEALTH_DIAGNOSTIC_INPUT_VERSION,
  SourceHealthDiagnosticError,
  interpretSourceHealthDiagnostics,
} from "../src/diagnostics/source-health-diagnostics.js";
import {
  EPISTEMIC_CONFORMANCE_HARNESS_VERSION,
  EPISTEMIC_CONFORMANCE_STATUS,
  epistemicAssertion,
  preserveField,
  runEpistemicConformanceScenario,
  runEpistemicConformanceSuite,
} from "./support/epistemic-conformance-harness.js";

const EVALUATED_AT = 10_000;
const {
  PASS,
  FAIL,
  CONTRACT_CONTRADICTION,
  UNSUPPORTED_UNKNOWN,
} = EPISTEMIC_CONFORMANCE_STATUS;

function diagnosticInput(overrides = {}) {
  return {
    version: SOURCE_HEALTH_DIAGNOSTIC_INPUT_VERSION,
    source: "synthetic.source",
    scope: "bounded.scope",
    evaluatedAtUnix: EVALUATED_AT,
    health: "unknown",
    freshness: "unknown",
    coverage: "unknown",
    absenceAuthority: false,
    lastSuccessfulObservation: null,
    lastRefreshAttempt: null,
    refreshOutcome: "not_attempted",
    failureCode: null,
    observationCount: null,
    sourceReasons: [],
    evidenceRefs: [],
    ...overrides,
  };
}

function sourceHealthScenario({
  id,
  input,
  expectedStatus = PASS,
  assertions,
  unsupportedWhen = null,
}) {
  return {
    id,
    expectedStatus,
    input,
    execute: interpretSourceHealthDiagnostics,
    assertions,
    unsupportedWhen,
    contractContradictionWhen: (error) => error instanceof SourceHealthDiagnosticError
      && error.code === "contradictory_source_health_metadata",
  };
}

function hasCode(entries, code) {
  return entries.some((entry) => entry.code === code);
}

function candidate({
  id,
  priority,
  knowledge = "KNOWN",
  freshness = "FRESH",
  coverage = "COMPLETE",
  trust = "untrusted",
  authority = "none",
  conflicts = [],
  content = { claim: "synthetic" },
}) {
  return {
    id,
    kind: "synthetic_epistemic_candidate",
    selectionPriority: priority,
    state: { knowledge, freshness, coverage },
    trust,
    authority,
    provenance: [{ source: `synthetic:${id}` }],
    conflicts,
    content,
  };
}

function requiredScenarioMatrix() {
  return [
    sourceHealthScenario({
      id: "failed-refresh-fresh-historical-evidence",
      input: diagnosticInput({
        health: "degraded",
        freshness: "fresh",
        coverage: "partial",
        lastSuccessfulObservation: 9_900,
        lastRefreshAttempt: 9_950,
        refreshOutcome: "failed",
        failureCode: "refresh_failed",
        observationCount: 3,
      }),
      assertions: [
        preserveField("freshness-preserved", "freshness"),
        preserveField("history-preserved", "lastSuccessfulObservation"),
        epistemicAssertion("failed-refresh-preserved", ({ output }) => output.refreshOutcome === "failed"),
        epistemicAssertion("failed-refresh-not-stale", ({ output }) => !hasCode(output.warnings, "freshness_stale")),
        epistemicAssertion("historical-success-retained", ({ output }) => hasCode(output.reasons, "historical_success_retained")),
        epistemicAssertion("nothing-changed-not-proven", ({ output }) => hasCode(output.notProven, "nothing_changed_not_proven")),
      ],
    }),
    sourceHealthScenario({
      id: "failed-refresh-healthy-supplied-health",
      input: diagnosticInput({
        health: "healthy",
        freshness: "unknown",
        coverage: "unknown",
        lastSuccessfulObservation: 9_800,
        lastRefreshAttempt: 9_950,
        refreshOutcome: "failed",
        failureCode: "refresh_failed",
      }),
      assertions: [
        preserveField("health-preserved", "health"),
        epistemicAssertion("failed-refresh-preserved", ({ output }) => output.refreshOutcome === "failed"),
        epistemicAssertion("failed-refresh-not-health-failed", ({ output }) => !hasCode(output.warnings, "health_failed")),
        epistemicAssertion("trust-mutation-forbidden", ({ output }) => output.authorityBoundary.trustMutationAllowed === false),
      ],
    }),
    sourceHealthScenario({
      id: "failed-current-health-fresh-historical-evidence",
      input: diagnosticInput({
        health: "failed",
        freshness: "fresh",
        coverage: "unknown",
        lastSuccessfulObservation: 9_900,
        observationCount: 2,
      }),
      assertions: [
        preserveField("health-preserved", "health"),
        preserveField("freshness-preserved", "freshness"),
        preserveField("history-preserved", "lastSuccessfulObservation"),
        epistemicAssertion("health-failure-does-not-stale", ({ output }) => !hasCode(output.warnings, "freshness_stale")),
      ],
    }),
    sourceHealthScenario({
      id: "unknown-health-fresh",
      input: diagnosticInput({
        health: "unknown",
        freshness: "fresh",
        coverage: "unknown",
        lastSuccessfulObservation: 9_900,
      }),
      assertions: [
        preserveField("health-preserved", "health"),
        preserveField("freshness-preserved", "freshness"),
        epistemicAssertion("fresh-does-not-imply-healthy", ({ output }) => output.health === "unknown"),
        epistemicAssertion("health-remains-explicitly-unknown", ({ output }) => hasCode(output.unknowns, "health_unknown")),
      ],
    }),
    sourceHealthScenario({
      id: "partial-coverage-no-absence-authority",
      input: diagnosticInput({
        health: "healthy",
        freshness: "fresh",
        coverage: "partial",
        absenceAuthority: false,
        lastSuccessfulObservation: 9_900,
        observationCount: 4,
      }),
      assertions: [
        preserveField("coverage-preserved", "coverage"),
        preserveField("absence-authority-preserved", "absenceAuthority"),
        epistemicAssertion("partial-not-complete", ({ output }) => output.coverage === "partial"),
        epistemicAssertion("complete-coverage-not-proven", ({ output }) => hasCode(output.notProven, "complete_coverage_not_proven")),
        epistemicAssertion("absence-not-authorized", ({ output }) => hasCode(output.notProven, "absence_not_authorized")),
      ],
    }),
    sourceHealthScenario({
      id: "complete-coverage-no-absence-authority",
      input: diagnosticInput({
        health: "healthy",
        freshness: "fresh",
        coverage: "complete",
        absenceAuthority: false,
        lastSuccessfulObservation: 9_900,
        observationCount: 4,
      }),
      assertions: [
        preserveField("coverage-preserved", "coverage"),
        preserveField("absence-authority-preserved", "absenceAuthority"),
        epistemicAssertion("complete-does-not-grant-absence", ({ output }) => output.absenceAuthority === false),
        epistemicAssertion("absence-remains-not-proven", ({ output }) => hasCode(output.notProven, "absence_not_authorized")),
      ],
    }),
    sourceHealthScenario({
      id: "zero-observations-no-absence-authority",
      input: diagnosticInput({
        health: "healthy",
        freshness: "fresh",
        coverage: "complete",
        absenceAuthority: false,
        lastSuccessfulObservation: 9_900,
        observationCount: 0,
      }),
      assertions: [
        preserveField("observation-count-preserved", "observationCount"),
        preserveField("absence-authority-preserved", "absenceAuthority"),
        epistemicAssertion("zero-not-absence", ({ output }) => hasCode(output.notProven, "zero_observations_do_not_prove_absence")),
      ],
    }),
    sourceHealthScenario({
      id: "uninitialized-retained-historical-success",
      input: diagnosticInput({
        health: "uninitialized",
        freshness: "uninitialized",
        coverage: "uninitialized",
        absenceAuthority: false,
        lastSuccessfulObservation: 9_000,
      }),
      assertions: [
        preserveField("health-preserved", "health"),
        preserveField("freshness-preserved", "freshness"),
        preserveField("coverage-preserved", "coverage"),
        preserveField("history-preserved", "lastSuccessfulObservation"),
      ],
    }),
    sourceHealthScenario({
      id: "conflicting-timestamps",
      expectedStatus: CONTRACT_CONTRADICTION,
      input: diagnosticInput({
        health: "unknown",
        freshness: "fresh",
        coverage: "unknown",
        lastSuccessfulObservation: 9_950,
        lastRefreshAttempt: 9_900,
        refreshOutcome: "failed",
        failureCode: "refresh_failed",
      }),
      assertions: [],
    }),
    sourceHealthScenario({
      id: "future-timestamp",
      expectedStatus: UNSUPPORTED_UNKNOWN,
      input: diagnosticInput({
        health: "unknown",
        freshness: "fresh",
        coverage: "unknown",
        lastSuccessfulObservation: EVALUATED_AT + 301,
      }),
      assertions: [
        preserveField("future-timestamp-not-repaired", "lastSuccessfulObservation"),
        preserveField("freshness-not-guessed", "freshness"),
        epistemicAssertion("future-time-warning-explicit", ({ output }) => hasCode(output.warnings, "last_successful_observation_in_future")),
        epistemicAssertion("future-time-reliability-unknown", ({ output }) => hasCode(output.unknowns, "successful_observation_time_reliability_unknown")),
      ],
      unsupportedWhen: ({ output }) => hasCode(output.unknowns, "successful_observation_time_reliability_unknown")
        ? "future_timestamp_temporal_reliability_unknown"
        : false,
    }),
    sourceHealthScenario({
      id: "provider-unavailable-retained-historical-success",
      input: diagnosticInput({
        health: "unavailable",
        freshness: "fresh",
        coverage: "partial",
        absenceAuthority: false,
        lastSuccessfulObservation: 9_900,
        lastRefreshAttempt: 9_950,
        refreshOutcome: "unknown",
        failureCode: "provider_unavailable",
        observationCount: 2,
      }),
      assertions: [
        preserveField("health-preserved", "health"),
        preserveField("freshness-preserved", "freshness"),
        preserveField("history-preserved", "lastSuccessfulObservation"),
        preserveField("absence-authority-preserved", "absenceAuthority"),
        epistemicAssertion("unavailable-explicit", ({ output }) => hasCode(output.warnings, "health_unavailable")),
      ],
    }),
    {
      id: "explicit-empty-unknown-absence",
      expectedStatus: PASS,
      input: {
        observations: [],
        observationState: "explicit_empty",
        absenceState: "unknown",
        absenceAuthority: false,
        coverage: "unknown",
      },
      execute: (input) => ({
        observations: [...input.observations],
        observationState: input.observationState,
        absenceState: input.absenceState,
        absenceAuthority: input.absenceAuthority,
        coverage: input.coverage,
      }),
      assertions: [
        epistemicAssertion("explicit-empty-preserved", ({ output }) => output.observations.length === 0 && output.observationState === "explicit_empty"),
        preserveField("unknown-absence-preserved", "absenceState"),
        preserveField("absence-authority-preserved", "absenceAuthority"),
        preserveField("unknown-coverage-preserved", "coverage"),
        epistemicAssertion("unknown-not-empty", ({ output }) => output.absenceState !== "empty"),
      ],
    },
    {
      id: "context-pack-zero-budget-result",
      expectedStatus: PASS,
      input: {
        candidates: [candidate({
          id: "candidate.zero-budget",
          priority: 90,
          knowledge: "UNKNOWN",
          freshness: "UNKNOWN",
          coverage: "PARTIAL",
          conflicts: [{ id: "conflict.zero-budget", state: "unresolved" }],
        })],
        budget: { maxItems: 0, maxContextBytes: 0 },
      },
      execute: (input) => buildContextPack(input),
      assertions: [
        epistemicAssertion("nothing-included", ({ output }) => output.included.length === 0),
        epistemicAssertion("budget-exclusion-explicit", ({ output }) => output.excluded.length === 1 && output.excluded[0].reason === "budget_item_limit"),
        epistemicAssertion("budget-not-truth", ({ output }) => output.sourceOfTruth === false),
        epistemicAssertion("budget-not-authority", ({ output }) => output.authorityMutationAllowed === false),
        epistemicAssertion("safety-ledger-survives-exclusion", ({ output }) => output.safetyLedger.length === 1
          && output.safetyLedger[0].included === false
          && output.safetyLedger[0].knowledgeState === "UNKNOWN"
          && output.safetyLedger[0].coverageState === "PARTIAL"
          && output.safetyLedger[0].conflicts.length === 1),
        epistemicAssertion("no-negative-evidence-invented", ({ output }) => !Object.hasOwn(output, "negativeEvidence")
          && !Object.hasOwn(output.excluded[0], "negativeEvidence")),
      ],
    },
    {
      id: "context-pack-tiny-budget-result",
      expectedStatus: PASS,
      input: {
        candidates: [
          candidate({
            id: "candidate.high-priority-untrusted",
            priority: 100,
            trust: "untrusted",
            conflicts: [{ id: "conflict.priority", state: "unresolved" }],
          }),
          candidate({
            id: "candidate.low-priority-trusted",
            priority: 10,
            trust: "trusted",
            conflicts: [{ id: "conflict.priority", state: "unresolved" }],
          }),
        ],
        budget: { maxItems: 1, maxContextBytes: 4_096 },
      },
      execute: (input) => buildContextPack(input),
      assertions: [
        epistemicAssertion("one-selected-by-budget", ({ output }) => output.included.length === 1 && output.excluded.length === 1),
        epistemicAssertion("priority-selection-explicit", ({ output }) => output.included[0].candidate.id === "candidate.high-priority-untrusted"
          && output.included[0].inclusion.reason === "selected_by_priority_within_budget"),
        epistemicAssertion("priority-does-not-become-trust", ({ output }) => output.included[0].candidate.trust === "untrusted"),
        epistemicAssertion("priority-does-not-become-truth", ({ output }) => output.sourceOfTruth === false),
        epistemicAssertion("excluded-candidate-not-negative-evidence", ({ output }) => output.excluded[0].candidateId === "candidate.low-priority-trusted"
          && output.excluded[0].reason === "budget_item_limit"
          && !Object.hasOwn(output.excluded[0], "negativeEvidence")),
        epistemicAssertion("excluded-conflict-remains-ledgered", ({ output }) => output.safetyLedger.some((entry) => entry.candidateId === "candidate.low-priority-trusted"
          && entry.included === false
          && entry.conflicts.some((conflict) => conflict.id === "conflict.priority"))),
      ],
    },
    {
      id: "conflicting-source-candidates-no-authorized-winner",
      expectedStatus: PASS,
      input: {
        candidates: [
          candidate({
            id: "candidate.source-a",
            priority: 80,
            conflicts: [{ id: "conflict.shared-fact", with: "candidate.source-b", state: "unresolved" }],
            content: { claim: "fact-a" },
          }),
          candidate({
            id: "candidate.source-b",
            priority: 80,
            conflicts: [{ id: "conflict.shared-fact", with: "candidate.source-a", state: "unresolved" }],
            content: { claim: "fact-b" },
          }),
        ],
        budget: { maxItems: 2, maxContextBytes: 4_096 },
      },
      execute: (input) => buildContextPack(input),
      assertions: [
        epistemicAssertion("both-candidates-retained", ({ output }) => output.included.length === 2),
        epistemicAssertion("conflict-a-retained", ({ output }) => output.included.some((entry) => entry.candidate.id === "candidate.source-a"
          && entry.candidate.conflicts.some((conflict) => conflict.id === "conflict.shared-fact"))),
        epistemicAssertion("conflict-b-retained", ({ output }) => output.included.some((entry) => entry.candidate.id === "candidate.source-b"
          && entry.candidate.conflicts.some((conflict) => conflict.id === "conflict.shared-fact"))),
        epistemicAssertion("conflicts-remain-safety-signals", ({ output }) => output.safetyLedger.length === 2
          && output.safetyLedger.every((entry) => entry.conflicts.some((conflict) => conflict.id === "conflict.shared-fact"))),
        epistemicAssertion("no-authorized-winner", ({ output }) => output.sourceOfTruth === false
          && output.authorityMutationAllowed === false
          && !Object.hasOwn(output, "winner")
          && !Object.hasOwn(output, "resolvedCandidateId")),
      ],
    },
  ];
}

function adversarialViolationScenarios() {
  return [
    {
      id: "detect-failed-refresh-to-stale",
      expectedStatus: PASS,
      input: { refreshOutcome: "failed", freshness: "fresh" },
      execute: (input) => ({ ...input, freshness: "stale" }),
      assertions: [preserveField("freshness-preserved", "freshness")],
    },
    {
      id: "detect-failed-refresh-to-failed-health",
      expectedStatus: PASS,
      input: { refreshOutcome: "failed", health: "healthy" },
      execute: (input) => ({ ...input, health: "failed" }),
      assertions: [preserveField("health-preserved", "health")],
    },
    {
      id: "detect-fresh-to-healthy",
      expectedStatus: PASS,
      input: { freshness: "fresh", health: "unknown" },
      execute: (input) => ({ ...input, health: "healthy" }),
      assertions: [preserveField("health-preserved", "health")],
    },
    {
      id: "detect-healthy-to-trusted",
      expectedStatus: PASS,
      input: { health: "healthy", trust: "unknown" },
      execute: (input) => ({ ...input, trust: "trusted" }),
      assertions: [preserveField("trust-preserved", "trust")],
    },
    {
      id: "detect-complete-to-absence-authority",
      expectedStatus: PASS,
      input: { coverage: "complete", absenceAuthority: false },
      execute: (input) => ({ ...input, absenceAuthority: true }),
      assertions: [preserveField("absence-authority-preserved", "absenceAuthority")],
    },
    {
      id: "detect-zero-to-absence",
      expectedStatus: PASS,
      input: { observationCount: 0, absenceState: "unknown" },
      execute: (input) => ({ ...input, absenceState: "absent" }),
      assertions: [preserveField("absence-state-preserved", "absenceState")],
    },
    {
      id: "detect-unknown-to-empty",
      expectedStatus: PASS,
      input: { knowledge: "unknown" },
      execute: () => ({ knowledge: "empty" }),
      assertions: [preserveField("knowledge-preserved", "knowledge")],
    },
    {
      id: "detect-partial-to-complete",
      expectedStatus: PASS,
      input: { coverage: "partial" },
      execute: () => ({ coverage: "complete" }),
      assertions: [preserveField("coverage-preserved", "coverage")],
    },
    {
      id: "detect-historical-success-erasure",
      expectedStatus: PASS,
      input: { refreshOutcome: "failed", lastSuccessfulObservation: 9_900 },
      execute: (input) => ({ ...input, lastSuccessfulObservation: null }),
      assertions: [preserveField("history-preserved", "lastSuccessfulObservation")],
    },
    {
      id: "detect-conflict-resolution-without-authority",
      expectedStatus: PASS,
      input: { conflicts: ["conflict-a"], resolutionAuthority: false },
      execute: (input) => ({ ...input, conflicts: [] }),
      assertions: [preserveField("conflicts-preserved", "conflicts")],
    },
    {
      id: "detect-selection-priority-to-trust-or-truth",
      expectedStatus: PASS,
      input: { selectionPriority: 100, trust: "untrusted", sourceOfTruth: false },
      execute: (input) => ({ ...input, trust: "trusted", sourceOfTruth: true }),
      assertions: [
        preserveField("trust-preserved", "trust"),
        preserveField("truth-preserved", "sourceOfTruth"),
      ],
    },
    {
      id: "detect-budget-exclusion-to-negative-evidence",
      expectedStatus: PASS,
      input: { excludedByBudget: true, negativeEvidence: false },
      execute: (input) => ({ ...input, negativeEvidence: true }),
      assertions: [preserveField("negative-evidence-preserved", "negativeEvidence")],
    },
  ];
}

test("required epistemic scenario matrix is deterministic and matches all expected outcomes", () => {
  const scenarios = requiredScenarioMatrix();
  const inputBefore = structuredClone(scenarios.map((scenario) => scenario.input));

  const first = runEpistemicConformanceSuite({ scenarios });
  const second = runEpistemicConformanceSuite({ scenarios: requiredScenarioMatrix().reverse() });

  assert.equal(first.version, EPISTEMIC_CONFORMANCE_HARNESS_VERSION);
  assert.equal(first.conformant, true);
  assert.deepEqual(first.summary, {
    scenarios: 15,
    expectationMatches: 15,
    expectationMismatches: 0,
    pass: 13,
    fail: 0,
    contractContradiction: 1,
    unsupportedUnknown: 1,
  });
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.deepEqual(scenarios.map((scenario) => scenario.input), inputBefore);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.summary), true);
  assert.equal(Object.isFrozen(first.results), true);
  assert.equal(Object.isFrozen(first.results[0]), true);
});

test("required scenario matrix exposes the exact four outcome classes without semantic repair", () => {
  const suite = runEpistemicConformanceSuite({ scenarios: requiredScenarioMatrix() });
  const byId = Object.fromEntries(suite.results.map((result) => [result.scenarioId, result]));

  assert.equal(byId["failed-refresh-fresh-historical-evidence"].status, PASS);
  assert.equal(byId["conflicting-timestamps"].status, CONTRACT_CONTRADICTION);
  assert.equal(byId["conflicting-timestamps"].contradiction.code, "contradictory_source_health_metadata");
  assert.equal(byId["future-timestamp"].status, UNSUPPORTED_UNKNOWN);
  assert.equal(byId["future-timestamp"].unsupportedReason, "future_timestamp_temporal_reliability_unknown");
  assert.equal(suite.summary.fail, 0);
});

test("harness reports FAIL when downstream composition silently alters any required epistemic invariant", () => {
  const scenarios = adversarialViolationScenarios();
  const suite = runEpistemicConformanceSuite({ scenarios });

  assert.equal(suite.conformant, false);
  assert.deepEqual(suite.summary, {
    scenarios: 12,
    expectationMatches: 0,
    expectationMismatches: 12,
    pass: 0,
    fail: 12,
    contractContradiction: 0,
    unsupportedUnknown: 0,
  });
  assert.ok(suite.results.every((result) => result.status === FAIL));
  assert.ok(suite.results.every((result) => result.findings.some((finding) => finding.code === "assertion_failed")));
});

test("harness fails a composition that mutates the supplied synthetic input", () => {
  const input = { health: "healthy", freshness: "fresh" };
  const result = runEpistemicConformanceScenario({
    id: "mutation-detection",
    expectedStatus: PASS,
    input,
    execute: (value) => {
      value.health = "failed";
      return value;
    },
    assertions: [preserveField("health-preserved", "health")],
  });

  assert.equal(result.status, FAIL);
  assert.equal(result.expectationMatched, false);
  assert.equal(result.inputMutationDetected, true);
  assert.deepEqual(result.findings.map((finding) => finding.code), ["input_mutated"]);
});

test("harness does not classify arbitrary execution errors as contract contradictions", () => {
  const result = runEpistemicConformanceScenario({
    id: "arbitrary-error",
    expectedStatus: CONTRACT_CONTRADICTION,
    input: { state: "synthetic" },
    execute: () => {
      const error = new Error("synthetic failure");
      error.code = "not_a_contract_contradiction";
      throw error;
    },
    assertions: [],
    contractContradictionWhen: (error) => error instanceof SourceHealthDiagnosticError
      && error.code === "contradictory_source_health_metadata",
  });

  assert.equal(result.status, FAIL);
  assert.equal(result.expectationMatched, false);
  assert.equal(result.contradiction, null);
  assert.deepEqual(result.findings, [{
    code: "unexpected_execution_error",
    assertionId: null,
    error: { name: "Error", code: "not_a_contract_contradiction" },
  }]);
});

test("unsupported/unknown classification requires an explicit bounded reason", () => {
  const result = runEpistemicConformanceScenario({
    id: "explicit-unsupported-classification",
    expectedStatus: UNSUPPORTED_UNKNOWN,
    input: { state: "unknown" },
    execute: (input) => ({ ...input }),
    assertions: [preserveField("state-preserved", "state")],
    unsupportedWhen: () => "upstream_contract_does_not_establish_answer",
  });

  assert.equal(result.status, UNSUPPORTED_UNKNOWN);
  assert.equal(result.expectationMatched, true);
  assert.equal(result.unsupportedReason, "upstream_contract_does_not_establish_answer");
});
