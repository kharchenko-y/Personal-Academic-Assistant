import assert from "node:assert/strict";
import test from "node:test";
import { runAcademicShadowRefresh, ShadowRunnerError } from "../src/academic/shadow-runner.js";

function step({
  order,
  source,
  decision = "skip",
  reason = "within_freshness_ttl",
  dependencies = [],
  requiredForWorkload = false,
  replanAfterRefresh = false,
  scope = `${source}_scope`,
} = {}) {
  return {
    order,
    source,
    decision,
    reason,
    dependencies,
    requiredForWorkload,
    replanAfterRefresh,
    scope,
  };
}

function plan(steps) {
  return { executionPolicy: "dry_run_only", executionAuthorized: false, steps };
}

function verified(source, stats = {}) {
  return {
    status: "verified",
    runId: `run-${source}`,
    stats: {
      inserted: 0,
      duplicates: 1,
      changed: 0,
      restored: 0,
      removed: 0,
      ...stats,
    },
  };
}

test("all-skip plan executes no provider sources", async () => {
  let calls = 0;
  const result = await runAcademicShadowRefresh({
    initialPlan: plan([
      step({ order: 1, source: "capabilities" }),
      step({ order: 2, source: "courses" }),
    ]),
    executeSource: async () => { calls += 1; throw new Error("must not execute"); },
    replan: async () => { throw new Error("must not replan"); },
  });

  assert.equal(calls, 0);
  assert.equal(result.summary.skipped, 2);
  assert.equal(result.summary.verified, 0);
  assert.equal(result.summary.replans, 0);
});

test("successful replan boundary rebuilds remaining decisions without repeating processed sources", async () => {
  const executed = [];
  let replans = 0;
  const initial = plan([
    step({ order: 1, source: "capabilities" }),
    step({ order: 2, source: "courses" }),
    step({ order: 3, source: "assignments", decision: "refresh", reason: "freshness_ttl_exceeded", dependencies: ["courses"], requiredForWorkload: true, replanAfterRefresh: true }),
    step({ order: 4, source: "submissions", decision: "refresh", reason: "freshness_ttl_exceeded", dependencies: ["assignments"], requiredForWorkload: true }),
  ]);
  const revised = plan([
    step({ order: 1, source: "capabilities" }),
    step({ order: 2, source: "courses" }),
    step({ order: 3, source: "assignments" }),
    step({ order: 4, source: "submissions", decision: "refresh", reason: "freshness_ttl_exceeded", dependencies: ["assignments"], requiredForWorkload: true }),
  ]);

  const result = await runAcademicShadowRefresh({
    initialPlan: initial,
    executeSource: async ({ step: current }) => {
      executed.push(current.source);
      return verified(current.source, current.source === "assignments"
        ? { inserted: 2, duplicates: 33, changed: 1 }
        : { inserted: 0, duplicates: 35 });
    },
    replan: async ({ afterSource, processedSources }) => {
      replans += 1;
      assert.equal(afterSource, "assignments");
      assert.equal(processedSources.includes("assignments"), true);
      return revised;
    },
  });

  assert.deepEqual(executed, ["assignments", "submissions"]);
  assert.equal(replans, 1);
  assert.equal(result.finalPlanRevision, 2);
  assert.equal(result.summary.replans, 1);
  assert.equal(result.outcomes.filter((item) => item.source === "assignments").length, 1);
  const assignments = result.outcomes.find((item) => item.source === "assignments");
  assert.equal(assignments.replannedAfter, true);
  assert.deepEqual(assignments.stats, {
    inserted: 2,
    duplicates: 33,
    changed: 1,
    restored: 0,
    removed: 0,
  });
});

test("failed prerequisite blocks dependent refresh but independent source still executes", async () => {
  const executed = [];
  const result = await runAcademicShadowRefresh({
    initialPlan: plan([
      step({ order: 1, source: "courses" }),
      step({ order: 2, source: "assignments", decision: "refresh", dependencies: ["courses"], requiredForWorkload: true }),
      step({ order: 3, source: "submissions", decision: "refresh", dependencies: ["assignments"], requiredForWorkload: true }),
      step({ order: 4, source: "quizzes", decision: "refresh", dependencies: ["courses"], requiredForWorkload: true }),
    ]),
    executeSource: async ({ step: current }) => {
      executed.push(current.source);
      if (current.source === "assignments") return { status: "failed", errorCode: "network_error" };
      return verified(current.source, { inserted: 0, duplicates: 0 });
    },
    replan: async () => { throw new Error("no replan expected after failure"); },
  });

  assert.deepEqual(executed, ["assignments", "quizzes"]);
  const submissions = result.outcomes.find((item) => item.source === "submissions");
  assert.equal(submissions.status, "blocked");
  assert.equal(submissions.plannedDecision, "refresh");
  assert.equal(submissions.errorCode, "dependency_failed:assignments");
  assert.equal(submissions.stats, null);
  assert.equal(result.summary.failed, 1);
  assert.equal(result.summary.blocked, 1);
  assert.equal(result.summary.verified, 1);
});

test("plan-level capability block never invokes executor", async () => {
  let calls = 0;
  const result = await runAcademicShadowRefresh({
    initialPlan: plan([
      step({ order: 1, source: "grades", decision: "blocked", reason: "source_capability_runtime_denied" }),
    ]),
    executeSource: async () => { calls += 1; return verified("grades"); },
    replan: async () => { throw new Error("must not replan"); },
  });

  assert.equal(calls, 0);
  assert.equal(result.outcomes[0].status, "blocked");
  assert.equal(result.outcomes[0].errorCode, "source_capability_runtime_denied");
});

test("invalid dependency order is rejected before any provider execution", async () => {
  let calls = 0;
  await assert.rejects(runAcademicShadowRefresh({
    initialPlan: plan([
      step({ order: 1, source: "submissions", decision: "refresh", dependencies: ["assignments"] }),
      step({ order: 2, source: "assignments", decision: "refresh" }),
    ]),
    executeSource: async () => { calls += 1; return verified("bad"); },
    replan: async () => plan([]),
  }), (error) => {
    assert.equal(error instanceof ShadowRunnerError, true);
    assert.equal(error.code, "invalid_shadow_refresh_plan");
    return true;
  });
  assert.equal(calls, 0);
});

test("verified execution without runId fails closed", async () => {
  await assert.rejects(runAcademicShadowRefresh({
    initialPlan: plan([step({ order: 1, source: "assignments", decision: "refresh" })]),
    executeSource: async () => ({ status: "verified", stats: verified("assignments").stats }),
    replan: async () => plan([]),
  }), (error) => {
    assert.equal(error instanceof ShadowRunnerError, true);
    assert.equal(error.code, "invalid_shadow_source_outcome");
    return true;
  });
});

test("verified execution without complete stats fails closed", async () => {
  await assert.rejects(runAcademicShadowRefresh({
    initialPlan: plan([step({ order: 1, source: "assignments", decision: "refresh" })]),
    executeSource: async () => ({ status: "verified", runId: "run-assignments", stats: { inserted: 0 } }),
    replan: async () => plan([]),
  }), (error) => {
    assert.equal(error instanceof ShadowRunnerError, true);
    assert.equal(error.code, "invalid_shadow_source_outcome");
    return true;
  });
});

test("replan loop is bounded", async () => {
  let revision = 0;
  const makePlan = () => plan([
    step({ order: 1, source: `source-${revision}`, decision: "refresh", replanAfterRefresh: true }),
  ]);

  await assert.rejects(runAcademicShadowRefresh({
    initialPlan: makePlan(),
    maxPlanRevisions: 2,
    executeSource: async ({ step: current }) => verified(current.source),
    replan: async () => {
      revision += 1;
      return makePlan();
    },
  }), (error) => {
    assert.equal(error instanceof ShadowRunnerError, true);
    assert.equal(error.code, "shadow_replan_limit_exceeded");
    return true;
  });
});
