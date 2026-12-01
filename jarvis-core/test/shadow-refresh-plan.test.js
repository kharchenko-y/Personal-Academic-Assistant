import assert from "node:assert/strict";
import test from "node:test";
import { buildAcademicShadowRefreshPlan } from "../src/academic/shadow-refresh-plan.js";

const nowUnix = 2_000_000_000;

function source(state, requiredForWorkload, expiresAtUnix = nowUnix + 3_600) {
  return {
    scope: "fixture_scope",
    class: requiredForWorkload ? "workload" : "signal",
    maxAgeSeconds: 3_600,
    requiredForWorkload,
    projectionStatus: state === "stale" ? "stale" : state === "uninitialized" ? "uninitialized" : "verified",
    lastVerifiedAt: state === "uninitialized" ? null : "2033-05-18T00:00:00.000Z",
    expiresAtUnix,
    state,
    reason: state === "fresh" ? "within_freshness_ttl" : "fixture",
  };
}

function freshness(overrides = {}) {
  return {
    policyId: "academic-v1",
    state: "fresh",
    sources: {
      courses: source("fresh", true),
      assignments: source("fresh", true),
      submissions: source("fresh", true),
      quizzes: source("fresh", true),
      capabilities: source("fresh", true),
      activityCompletion: source("fresh", false),
      announcements: source("fresh", false),
      courseUpdates: source("fresh", false),
      ...overrides,
    },
  };
}

function capabilities(overrides = {}) {
  const available = (status = "runtime_verified") => ({
    advertisedStatus: "available",
    effectiveStatus: status,
    runtimeStatus: status === "runtime_verified" ? "verified" : "unproven",
    runtimeScope: null,
    lastRuntimeRun: null,
    missingFunctions: [],
  });
  return {
    courses: available(),
    assignments: available(),
    assignment_status: available(),
    quizzes: available(),
    activity_completion: available(),
    announcements: available(),
    course_updates: available(),
    grades: available("runtime_denied"),
    upcoming: {
      advertisedStatus: "unavailable",
      effectiveStatus: "unavailable",
      runtimeStatus: "untracked",
      runtimeScope: null,
      lastRuntimeRun: null,
      missingFunctions: ["core_calendar_get_calendar_upcoming"],
    },
    ...overrides,
  };
}

test("all fresh supported sources produce an all-skip dry-run plan", () => {
  const plan = buildAcademicShadowRefreshPlan({ freshness: freshness(), effectiveCapabilities: capabilities(), nowUnix });
  assert.equal(plan.executionPolicy, "dry_run_only");
  assert.equal(plan.executionAuthorized, false);
  assert.equal(plan.summary.refreshNow, 0);
  assert.equal(plan.summary.skippedFresh, 8);
  assert.equal(plan.summary.blocked, 0);
  assert.deepEqual(plan.summary.replanAfterSources, []);
  assert.equal(plan.steps.every((step) => step.decision === "skip"), true);
  assert.equal(plan.blockedCapabilities.some((item) => item.capability === "grades" && item.effectiveStatus === "runtime_denied"), true);
  assert.equal(plan.blockedCapabilities.some((item) => item.capability === "upcoming" && item.effectiveStatus === "unavailable"), true);
});

test("expired sources are scheduled in dependency-safe source order and mark replan boundaries", () => {
  const plan = buildAcademicShadowRefreshPlan({
    freshness: freshness({
      capabilities: source("expired", true, nowUnix - 1),
      courses: source("expired", true, nowUnix - 1),
      assignments: source("expired", true, nowUnix - 1),
      submissions: source("expired", true, nowUnix - 1),
      announcements: source("expired", false, nowUnix - 1),
    }),
    effectiveCapabilities: capabilities(),
    nowUnix,
  });
  const refresh = plan.steps.filter((step) => step.decision === "refresh");
  assert.deepEqual(refresh.map((step) => step.source), ["capabilities", "courses", "assignments", "submissions", "announcements"]);
  assert.deepEqual(refresh.find((step) => step.source === "assignments").dependencies, ["courses"]);
  assert.deepEqual(refresh.find((step) => step.source === "submissions").dependencies, ["assignments"]);
  assert.deepEqual(plan.summary.replanAfterSources, ["capabilities", "courses", "assignments"]);
  assert.equal(plan.summary.requiredRefreshNow, 4);
  assert.equal(plan.summary.optionalRefreshNow, 1);
});

test("runtime-denied source capability blocks refresh instead of retrying", () => {
  const plan = buildAcademicShadowRefreshPlan({
    freshness: freshness({ quizzes: source("expired", true, nowUnix - 1) }),
    effectiveCapabilities: capabilities({
      quizzes: {
        advertisedStatus: "available",
        effectiveStatus: "runtime_denied",
        runtimeStatus: "denied",
        runtimeScope: "active_quizzes",
        lastRuntimeRun: { errorCode: "nopermissions" },
        missingFunctions: [],
      },
    }),
    nowUnix,
  });
  const quiz = plan.steps.find((step) => step.source === "quizzes");
  assert.equal(quiz.decision, "blocked");
  assert.equal(quiz.reason, "source_capability_runtime_denied");
  assert.equal(plan.summary.refreshNow, 0);
  assert.equal(plan.summary.blocked, 1);
});

test("stale and unknown sources request recovery without mutating fresh peers", () => {
  const plan = buildAcademicShadowRefreshPlan({
    freshness: freshness({
      assignments: source("stale", true, null),
      courseUpdates: source("unknown", false, null),
    }),
    effectiveCapabilities: capabilities(),
    nowUnix,
  });
  assert.equal(plan.steps.find((step) => step.source === "assignments").reason, "recover_failed_or_incomplete_refresh");
  assert.equal(plan.steps.find((step) => step.source === "courseUpdates").reason, "revalidate_unknown_freshness");
  assert.equal(plan.steps.find((step) => step.source === "courses").decision, "skip");
});

test("next expiry is the earliest fresh source expiry", () => {
  const plan = buildAcademicShadowRefreshPlan({
    freshness: freshness({
      announcements: source("fresh", false, nowUnix + 120),
      courseUpdates: source("fresh", false, nowUnix + 60),
    }),
    effectiveCapabilities: capabilities(),
    nowUnix,
  });
  assert.equal(plan.summary.nextExpiryUnix, nowUnix + 60);
});
