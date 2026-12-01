import assert from "node:assert/strict";
import test from "node:test";
import { buildCalendarShadowRefreshPlan } from "../src/academic/calendar-shadow-plan.js";

function freshness(registry = "fresh", occurrences = "fresh") {
  return {
    policyId: "calendar-v1",
    state: registry === "fresh" && occurrences === "fresh" ? "fresh" : "incomplete",
    sources: {
      registry: source("calendar_registry", registry, 1000),
      occurrences: source("calendar_occurrences", occurrences, 2000),
    },
  };
}

function source(scope, state, expiresAtUnix) {
  return {
    scope,
    class: scope === "calendar_registry" ? "slow_metadata" : "schedule",
    state,
    reason: state === "fresh" ? "within_freshness_ttl" : state === "expired" ? "freshness_ttl_exceeded" : `projection_${state}`,
    lastVerifiedAt: state === "uninitialized" ? null : "2026-09-04T08:00:00.000Z",
    expiresAtUnix: state === "fresh" ? expiresAtUnix : null,
  };
}

test("fresh Calendar sources produce an all-skip plan", () => {
  const plan = buildCalendarShadowRefreshPlan({ freshness: freshness(), nowUnix: 500 });
  assert.equal(plan.version, "calendar-shadow-plan-v1");
  assert.equal(plan.executionAuthorized, false);
  assert.equal(plan.summary.refreshNow, 0);
  assert.equal(plan.summary.skippedFresh, 2);
  assert.deepEqual(plan.steps.map((step) => [step.source, step.decision]), [
    ["calendarRegistry", "skip"],
    ["calendarOccurrences", "skip"],
  ]);
  assert.equal(plan.summary.nextExpiryUnix, 1000);
});

test("uninitialized Calendar state refreshes registry first and marks it as a replan boundary", () => {
  const plan = buildCalendarShadowRefreshPlan({ freshness: freshness("uninitialized", "uninitialized"), nowUnix: 500 });
  assert.equal(plan.summary.refreshNow, 2);
  assert.deepEqual(plan.steps.map((step) => step.source), ["calendarRegistry", "calendarOccurrences"]);
  assert.equal(plan.steps[0].replanAfterRefresh, true);
  assert.deepEqual(plan.steps[1].dependencies, ["calendarRegistry"]);
  assert.deepEqual(plan.summary.replanAfterSources, ["calendarRegistry"]);
});

test("fresh registry with expired occurrences refreshes only occurrences", () => {
  const plan = buildCalendarShadowRefreshPlan({ freshness: freshness("fresh", "expired"), nowUnix: 500 });
  assert.equal(plan.summary.refreshNow, 1);
  assert.equal(plan.steps[0].decision, "skip");
  assert.equal(plan.steps[1].decision, "refresh");
  assert.equal(plan.steps[1].reason, "freshness_ttl_exceeded");
  assert.deepEqual(plan.summary.replanAfterSources, []);
});

test("stale registry requests recovery while fresh occurrence facts remain planned as skip until replan", () => {
  const plan = buildCalendarShadowRefreshPlan({ freshness: freshness("stale", "fresh"), nowUnix: 500 });
  assert.equal(plan.steps[0].decision, "refresh");
  assert.equal(plan.steps[0].reason, "recover_failed_or_incomplete_refresh");
  assert.equal(plan.steps[1].decision, "skip");
  assert.equal(plan.steps[0].replanAfterRefresh, true);
});
