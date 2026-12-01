export const EPISTEMIC_CONFORMANCE_HARNESS_VERSION = "epistemic-conformance-harness-v1";

export const EPISTEMIC_CONFORMANCE_STATUS = Object.freeze({
  PASS: "PASS",
  FAIL: "FAIL",
  CONTRACT_CONTRADICTION: "CONTRACT_CONTRADICTION",
  UNSUPPORTED_UNKNOWN: "UNSUPPORTED_UNKNOWN",
});

export const EPISTEMIC_CONFORMANCE_LIMITS = Object.freeze({
  maxScenarios: 128,
  maxAssertionsPerScenario: 64,
  maxIdLength: 160,
  maxUnsupportedReasonLength: 160,
});

const STATUS_VALUES = new Set(Object.values(EPISTEMIC_CONFORMANCE_STATUS));
const SAFE_ID = /^[a-z0-9][a-z0-9._:-]*$/i;

export function epistemicAssertion(id, evaluate) {
  const normalizedId = requiredId(id, "assertion.id");
  if (typeof evaluate !== "function") {
    throw new TypeError("assertion.evaluate must be a function");
  }
  return Object.freeze({ id: normalizedId, evaluate });
}

export function preserveField(id, field, outputField = field) {
  const inputKey = requiredId(field, "preserveField.inputField");
  const outputKey = requiredId(outputField, "preserveField.outputField");
  return epistemicAssertion(id, ({ input, output }) => sameValue(input[inputKey], output?.[outputKey]));
}

export function expectField(id, field, expected) {
  const outputKey = requiredId(field, "expectField.outputField");
  const expectedSnapshot = stableJson(expected, "expectField.expected");
  return epistemicAssertion(id, ({ output }) => stableJson(output?.[outputKey], "expectField.actual") === expectedSnapshot);
}

export function runEpistemicConformanceScenario(scenario) {
  const normalized = normalizeScenario(scenario);
  const inputBefore = stableJson(normalized.input, `${normalized.id}.input`);

  let output;
  let executionError = null;
  try {
    output = normalized.execute(normalized.input);
  } catch (error) {
    executionError = error;
  }

  const inputAfter = stableJson(normalized.input, `${normalized.id}.input`);
  const inputMutationDetected = inputBefore !== inputAfter;

  if (inputMutationDetected) {
    return finalizeScenarioResult(normalized, {
      status: EPISTEMIC_CONFORMANCE_STATUS.FAIL,
      assertions: [],
      findings: [{ code: "input_mutated", assertionId: null, error: null }],
      contradiction: executionError === null ? null : stableError(executionError),
      unsupportedReason: null,
      inputMutationDetected: true,
    });
  }

  if (executionError !== null) {
    const isContractContradiction = normalized.contractContradictionWhen === null
      ? false
      : safeClassifier(normalized.contractContradictionWhen, executionError);

    return finalizeScenarioResult(normalized, {
      status: isContractContradiction
        ? EPISTEMIC_CONFORMANCE_STATUS.CONTRACT_CONTRADICTION
        : EPISTEMIC_CONFORMANCE_STATUS.FAIL,
      assertions: [],
      findings: isContractContradiction
        ? []
        : [{ code: "unexpected_execution_error", assertionId: null, error: stableError(executionError) }],
      contradiction: isContractContradiction ? stableError(executionError) : null,
      unsupportedReason: null,
      inputMutationDetected: false,
    });
  }

  const assertionResults = [];
  const findings = [];
  for (const assertion of normalized.assertions) {
    let passed = false;
    let assertionError = null;
    try {
      passed = assertion.evaluate({ input: normalized.input, output }) === true;
    } catch (error) {
      assertionError = stableError(error);
    }

    assertionResults.push(Object.freeze({
      id: assertion.id,
      passed,
      error: assertionError,
    }));

    if (!passed) {
      findings.push(Object.freeze({
        code: assertionError === null ? "assertion_failed" : "assertion_error",
        assertionId: assertion.id,
        error: assertionError,
      }));
    }
  }

  if (findings.length > 0) {
    return finalizeScenarioResult(normalized, {
      status: EPISTEMIC_CONFORMANCE_STATUS.FAIL,
      assertions: assertionResults,
      findings,
      contradiction: null,
      unsupportedReason: null,
      inputMutationDetected: false,
    });
  }

  let unsupportedReason = null;
  if (normalized.unsupportedWhen !== null) {
    try {
      const reason = normalized.unsupportedWhen({ input: normalized.input, output });
      if (reason !== false && reason !== null && reason !== undefined) {
        unsupportedReason = requiredUnsupportedReason(reason);
      }
    } catch (error) {
      return finalizeScenarioResult(normalized, {
        status: EPISTEMIC_CONFORMANCE_STATUS.FAIL,
        assertions: assertionResults,
        findings: [{ code: "unsupported_classifier_error", assertionId: null, error: stableError(error) }],
        contradiction: null,
        unsupportedReason: null,
        inputMutationDetected: false,
      });
    }
  }

  return finalizeScenarioResult(normalized, {
    status: unsupportedReason === null
      ? EPISTEMIC_CONFORMANCE_STATUS.PASS
      : EPISTEMIC_CONFORMANCE_STATUS.UNSUPPORTED_UNKNOWN,
    assertions: assertionResults,
    findings: [],
    contradiction: null,
    unsupportedReason,
    inputMutationDetected: false,
  });
}

export function runEpistemicConformanceSuite({ scenarios = [] } = {}) {
  if (!Array.isArray(scenarios)) {
    throw new TypeError("scenarios must be an array");
  }
  if (scenarios.length > EPISTEMIC_CONFORMANCE_LIMITS.maxScenarios) {
    throw new RangeError(`scenarios exceeds ${EPISTEMIC_CONFORMANCE_LIMITS.maxScenarios}`);
  }

  const normalizedScenarios = scenarios.map(normalizeScenario);
  const seen = new Set();
  for (const scenario of normalizedScenarios) {
    if (seen.has(scenario.id)) {
      throw new TypeError(`duplicate scenario id: ${scenario.id}`);
    }
    seen.add(scenario.id);
  }
  normalizedScenarios.sort((left, right) => compareText(left.id, right.id));

  const results = normalizedScenarios.map(runEpistemicConformanceScenario);
  const counts = {
    PASS: 0,
    FAIL: 0,
    CONTRACT_CONTRADICTION: 0,
    UNSUPPORTED_UNKNOWN: 0,
  };
  let expectationMatches = 0;
  for (const result of results) {
    counts[result.status] += 1;
    if (result.expectationMatched) expectationMatches += 1;
  }

  return deepFreeze({
    version: EPISTEMIC_CONFORMANCE_HARNESS_VERSION,
    conformant: expectationMatches === results.length,
    summary: {
      scenarios: results.length,
      expectationMatches,
      expectationMismatches: results.length - expectationMatches,
      pass: counts.PASS,
      fail: counts.FAIL,
      contractContradiction: counts.CONTRACT_CONTRADICTION,
      unsupportedUnknown: counts.UNSUPPORTED_UNKNOWN,
    },
    results,
  });
}

function normalizeScenario(value) {
  if (!isPlainObject(value)) {
    throw new TypeError("scenario must be a plain object");
  }

  const id = requiredId(value.id, "scenario.id");
  if (!STATUS_VALUES.has(value.expectedStatus)) {
    throw new TypeError(`${id}.expectedStatus is unsupported`);
  }
  if (typeof value.execute !== "function") {
    throw new TypeError(`${id}.execute must be a function`);
  }
  if (!Array.isArray(value.assertions)) {
    throw new TypeError(`${id}.assertions must be an array`);
  }
  if (value.assertions.length > EPISTEMIC_CONFORMANCE_LIMITS.maxAssertionsPerScenario) {
    throw new RangeError(`${id}.assertions exceeds ${EPISTEMIC_CONFORMANCE_LIMITS.maxAssertionsPerScenario}`);
  }

  const assertions = value.assertions.map((assertion, index) => {
    if (!assertion || typeof assertion !== "object") {
      throw new TypeError(`${id}.assertions[${index}] must be an assertion`);
    }
    const assertionId = requiredId(assertion.id, `${id}.assertions[${index}].id`);
    if (typeof assertion.evaluate !== "function") {
      throw new TypeError(`${id}.assertions[${index}].evaluate must be a function`);
    }
    return { id: assertionId, evaluate: assertion.evaluate };
  });
  assertions.sort((left, right) => compareText(left.id, right.id));
  for (let index = 1; index < assertions.length; index += 1) {
    if (assertions[index - 1].id === assertions[index].id) {
      throw new TypeError(`${id} contains duplicate assertion id ${assertions[index].id}`);
    }
  }

  if (value.contractContradictionWhen !== undefined
    && value.contractContradictionWhen !== null
    && typeof value.contractContradictionWhen !== "function") {
    throw new TypeError(`${id}.contractContradictionWhen must be a function or null`);
  }
  if (value.unsupportedWhen !== undefined
    && value.unsupportedWhen !== null
    && typeof value.unsupportedWhen !== "function") {
    throw new TypeError(`${id}.unsupportedWhen must be a function or null`);
  }

  stableJson(value.input, `${id}.input`);

  return {
    id,
    expectedStatus: value.expectedStatus,
    input: value.input,
    execute: value.execute,
    assertions,
    contractContradictionWhen: value.contractContradictionWhen ?? null,
    unsupportedWhen: value.unsupportedWhen ?? null,
  };
}

function finalizeScenarioResult(scenario, observed) {
  const status = observed.status;
  return deepFreeze({
    version: EPISTEMIC_CONFORMANCE_HARNESS_VERSION,
    scenarioId: scenario.id,
    status,
    expectedStatus: scenario.expectedStatus,
    expectationMatched: status === scenario.expectedStatus,
    inputMutationDetected: observed.inputMutationDetected,
    assertions: observed.assertions,
    findings: observed.findings,
    contradiction: observed.contradiction,
    unsupportedReason: observed.unsupportedReason,
  });
}

function safeClassifier(classifier, error) {
  try {
    return classifier(error) === true;
  } catch {
    return false;
  }
}

function stableError(error) {
  const name = typeof error?.name === "string" && error.name.length > 0
    ? error.name.slice(0, EPISTEMIC_CONFORMANCE_LIMITS.maxIdLength)
    : "Error";
  const code = typeof error?.code === "string" && error.code.length > 0
    ? error.code.slice(0, EPISTEMIC_CONFORMANCE_LIMITS.maxIdLength)
    : null;
  return Object.freeze({ name, code });
}

function requiredId(value, label) {
  if (typeof value !== "string"
    || value.length === 0
    || value.length > EPISTEMIC_CONFORMANCE_LIMITS.maxIdLength
    || !SAFE_ID.test(value)) {
    throw new TypeError(`${label} must be a bounded safe identifier`);
  }
  return value;
}

function requiredUnsupportedReason(value) {
  if (typeof value !== "string"
    || value.length === 0
    || value.length > EPISTEMIC_CONFORMANCE_LIMITS.maxUnsupportedReasonLength
    || !SAFE_ID.test(value)) {
    throw new TypeError("unsupported reason must be a bounded safe identifier");
  }
  return value;
}

function sameValue(left, right) {
  return stableJson(left, "comparison.left") === stableJson(right, "comparison.right");
}

function stableJson(value, label) {
  return JSON.stringify(normalizeJson(value, label, new WeakSet()));
}

function normalizeJson(value, label, active) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${label} must contain only finite numbers`);
    return value;
  }
  if (typeof value !== "object") {
    throw new TypeError(`${label} must be JSON-safe`);
  }
  if (active.has(value)) {
    throw new TypeError(`${label} must not contain cycles`);
  }
  active.add(value);

  let normalized;
  if (Array.isArray(value)) {
    normalized = value.map((entry, index) => normalizeJson(entry, `${label}[${index}]`, active));
  } else {
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
      throw new TypeError(`${label} must contain only plain objects`);
    }
    normalized = {};
    for (const key of Object.keys(value).sort(compareText)) {
      normalized[key] = normalizeJson(value[key], `${label}.${key}`, active);
    }
  }

  active.delete(value);
  return normalized;
}

function compareText(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function deepFreeze(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const nested of Object.values(value)) deepFreeze(nested);
  return value;
}
