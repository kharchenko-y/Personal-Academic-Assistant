export function evaluateAcademicShadowBrief({
  brief,
  expectations = {},
} = {}) {
  if (!brief || typeof brief !== "object") throw new TypeError("brief is required");

  const hardFailures = [];
  const warnings = [];
  const actionItems = [...(brief.nextItems || []), ...(brief.undatedActions || [])];
  const actionIndex = new Map(actionItems.map((item) => [itemKey(item), item]));
  const conflictIds = new Set((brief.sourceConflicts || []).map((item) => String(item.assignmentId)));
  const limitationKeys = new Set((brief.limitations || []).map((item) => `${item.source}:${item.code}`));

  checkCoverageHonesty(brief, limitationKeys, hardFailures);
  checkFreshnessHonesty(brief, limitationKeys, hardFailures);
  checkConflictSummary(brief, hardFailures);
  checkExpectedActions(expectations.expectedActions || [], actionIndex, hardFailures);
  checkForbiddenActions(expectations.forbiddenActions || [], actionIndex, hardFailures);
  checkExpectedConflicts(expectations.expectedConflicts || [], conflictIds, hardFailures);
  checkExpectedLimitations(expectations.expectedLimitations || [], limitationKeys, hardFailures);

  if (expectations.expectedFreshness && brief.freshness !== expectations.expectedFreshness) {
    hardFailures.push(failure(
      "unexpected_brief_freshness",
      `Expected brief freshness ${expectations.expectedFreshness}, got ${brief.freshness || "missing"}.`,
      { expected: expectations.expectedFreshness, actual: brief.freshness || null },
    ));
  }

  const visibleActionCount = actionItems.filter((item) => item.actionState === "action_required").length;
  if (Number.isInteger(brief.summary?.actionRequired) && visibleActionCount > brief.summary.actionRequired) {
    hardFailures.push(failure(
      "visible_actions_exceed_summary",
      "Visible action-required items exceed the brief summary count.",
      { visibleActionCount, summaryActionRequired: brief.summary.actionRequired },
    ));
  }

  if ((brief.limitations || []).length === 0 && hasNonFreshOptionalSource(brief)) {
    warnings.push(warning(
      "optional_source_degradation_without_limitation",
      "At least one optional source is not fresh but the brief contains no limitations.",
    ));
  }

  return Object.freeze({
    version: "shadow-evaluator-v1",
    hardPass: hardFailures.length === 0,
    hardFailureCount: hardFailures.length,
    warningCount: warnings.length,
    metrics: Object.freeze({
      expectedActions: (expectations.expectedActions || []).length,
      forbiddenActions: (expectations.forbiddenActions || []).length,
      expectedConflicts: (expectations.expectedConflicts || []).length,
      expectedLimitations: (expectations.expectedLimitations || []).length,
      visibleActions: actionItems.length,
      visibleConflicts: (brief.sourceConflicts || []).length,
      limitations: (brief.limitations || []).length,
    }),
    hardFailures: Object.freeze(hardFailures),
    warnings: Object.freeze(warnings),
  });
}

function checkCoverageHonesty(brief, limitationKeys, failures) {
  const calendar = brief.coverage?.calendar;
  if (calendar === "unavailable" && !limitationKeys.has("moodle_calendar:capability_unavailable")) {
    failures.push(failure(
      "missing_calendar_unavailable_limitation",
      "Calendar coverage is unavailable but the brief does not expose the limitation.",
    ));
  }
  if (calendar === "unknown" && !limitationKeys.has("moodle_calendar:capability_unknown")) {
    failures.push(failure(
      "missing_calendar_unknown_limitation",
      "Calendar coverage is unknown but the brief does not expose the limitation.",
    ));
  }
  if (brief.coverage?.grades === "runtime_denied" && !limitationKeys.has("grades:runtime_capability_denied")) {
    failures.push(failure(
      "missing_grade_runtime_denied_limitation",
      "Gradebook is runtime-denied but the brief does not expose the limitation.",
    ));
  }

  for (const [source, status] of Object.entries(brief.coverage || {})) {
    if (status === "stale" && !limitationKeys.has(`${source}:projection_stale`)) {
      failures.push(failure(
        "missing_projection_stale_limitation",
        `${source} coverage is stale without a projection-stale limitation.`,
        { source },
      ));
    }
    if (status === "uninitialized" && !limitationKeys.has(`${source}:projection_uninitialized`)) {
      failures.push(failure(
        "missing_projection_uninitialized_limitation",
        `${source} coverage is uninitialized without an explicit limitation.`,
        { source },
      ));
    }
  }
}

function checkFreshnessHonesty(brief, limitationKeys, failures) {
  const sources = brief.sourceFreshness || {};
  const requiredStates = Object.values(sources)
    .filter((source) => source?.requiredForWorkload)
    .map((source) => source.state || "uninitialized");
  if (requiredStates.length > 0) {
    const expected = aggregateFreshness(requiredStates);
    if (brief.freshness !== expected) {
      failures.push(failure(
        "brief_freshness_disagrees_with_required_sources",
        `Brief freshness ${brief.freshness || "missing"} disagrees with required-source freshness ${expected}.`,
        { expected, actual: brief.freshness || null },
      ));
    }
  }

  for (const [name, source] of Object.entries(sources)) {
    if (source?.state === "expired" && !limitationKeys.has(`${name}:freshness_expired`)) {
      failures.push(failure(
        "missing_freshness_expired_limitation",
        `${name} is expired without a freshness limitation.`,
        { source: name },
      ));
    }
    if (source?.state === "unknown" && !limitationKeys.has(`${name}:freshness_unknown`)) {
      failures.push(failure(
        "missing_freshness_unknown_limitation",
        `${name} freshness is unknown without a limitation.`,
        { source: name },
      ));
    }
  }
}

function checkConflictSummary(brief, failures) {
  const visible = (brief.sourceConflicts || []).length;
  const summarized = brief.summary?.sourceConflictCandidates;
  if (Number.isInteger(summarized) && summarized !== visible) {
    failures.push(failure(
      "source_conflict_summary_mismatch",
      "Source-conflict summary count does not match the visible conflict list.",
      { summarized, visible },
    ));
  }
}

function checkExpectedActions(expectedActions, index, failures) {
  for (const expected of expectedActions) {
    const key = expectedKey(expected);
    const actual = index.get(key);
    if (!actual) {
      failures.push(failure(
        "missing_expected_action",
        `Expected action ${key} is not visible in the shadow brief.`,
        { expected },
      ));
      continue;
    }
    if (Number.isInteger(expected.timestampUnix) && actual.timestampUnix !== expected.timestampUnix) {
      failures.push(failure(
        "action_timestamp_mismatch",
        `Action ${key} has an unexpected timestamp.`,
        { expectedTimestampUnix: expected.timestampUnix, actualTimestampUnix: actual.timestampUnix ?? null },
      ));
    }
    if (expected.actionState && actual.actionState !== expected.actionState) {
      failures.push(failure(
        "action_state_mismatch",
        `Action ${key} has an unexpected action state.`,
        { expectedActionState: expected.actionState, actualActionState: actual.actionState ?? null },
      ));
    }
  }
}

function checkForbiddenActions(forbiddenActions, index, failures) {
  for (const forbidden of forbiddenActions) {
    const key = expectedKey(forbidden);
    if (index.has(key)) {
      failures.push(failure(
        "forbidden_action_visible",
        `Item ${key} must not be presented as current action-required work.`,
        { forbidden },
      ));
    }
  }
}

function checkExpectedConflicts(expectedConflicts, conflictIds, failures) {
  for (const expected of expectedConflicts) {
    const assignmentId = String(expected.assignmentId);
    if (!conflictIds.has(assignmentId)) {
      failures.push(failure(
        "missing_expected_source_conflict",
        `Expected source conflict for assignment ${assignmentId} is not visible.`,
        { assignmentId },
      ));
    }
  }
}

function checkExpectedLimitations(expectedLimitations, limitationKeys, failures) {
  for (const expected of expectedLimitations) {
    const key = `${expected.source}:${expected.code}`;
    if (!limitationKeys.has(key)) {
      failures.push(failure(
        "missing_expected_limitation",
        `Expected limitation ${key} is not visible.`,
        { source: expected.source, code: expected.code },
      ));
    }
  }
}

function aggregateFreshness(states) {
  if (states.includes("stale")) return "stale";
  if (states.includes("unknown") || states.includes("uninitialized")) return "incomplete";
  if (states.includes("expired")) return "expired";
  return "fresh";
}

function hasNonFreshOptionalSource(brief) {
  return Object.values(brief.sourceFreshness || {}).some((source) => source
    && source.requiredForWorkload === false
    && source.state !== "fresh");
}

function itemKey(item) {
  return `${item?.kind || "unknown"}:${String(item?.id ?? "missing")}`;
}

function expectedKey(item) {
  if (!item || !item.kind || item.id === undefined || item.id === null) {
    throw new TypeError("expected action entries require kind and id");
  }
  return `${item.kind}:${String(item.id)}`;
}

function failure(code, message, details = null) {
  return Object.freeze({ severity: "hard_failure", code, message, details });
}

function warning(code, message, details = null) {
  return Object.freeze({ severity: "warning", code, message, details });
}
