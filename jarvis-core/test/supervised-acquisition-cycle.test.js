import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { createVerifiedSnapshot } from "../src/backup.js";
import { verifyReplay } from "../src/replay.js";
import { computeWorldStateDurableFingerprint } from "../src/world-state-durable-fingerprint.js";
import { openStore } from "../src/store.js";
import {
  createSupervisedAcquisitionAuthority,
  buildSupervisedAcademicAcquisitionPlan,
  runSupervisedAcademicAcquisitionCycle,
} from "../src/academic/supervised-acquisition-cycle.js";
import {
  assertWorldStatePublicationReady,
  inspectWorldStateAccess,
} from "../src/world-state-access-ownership.js";

const NOW = 1_800_100_000;

test("plan admits only current eight Moodle sources and groups Calendar as one publication unit", () => {
  const plan = buildSupervisedAcademicAcquisitionPlan({
    moodleRefreshSources: [
      "courseUpdates",
      "capabilities",
      "assignments",
      "announcements",
      "courses",
      "submissions",
      "quizzes",
      "activityCompletion",
    ],
    calendarOccurrencesDue: true,
    gmailDue: true,
  });

  assert.deepEqual(plan.sourceOrder, ["moodle", "calendar", "gmail"]);
  assert.deepEqual(plan.sources[0].sourceKeys, [
    "courses",
    "assignments",
    "submissions",
    "quizzes",
    "capabilities",
    "activityCompletion",
    "announcements",
    "courseUpdates",
  ]);
  assert.deepEqual(plan.sources[0].scopes, [
    "active_courses",
    "active_assignments",
    "assignment_submission_states",
    "active_quizzes",
    "source_capabilities",
    "activity_completion_states",
    "recent_announcements",
    "recent_course_updates",
  ]);
  assert.deepEqual(plan.sources[1].scopes, ["calendar_registry", "calendar_occurrences"]);
  assert.deepEqual(plan.sources[2].scopes, ["academic_mail_receipts"]);

  assert.throws(
    () => buildSupervisedAcademicAcquisitionPlan({ moodleRefreshSources: ["grades"] }),
    { code: "invalid_acquisition_plan" },
  );
  assert.throws(
    () => buildSupervisedAcademicAcquisitionPlan({ moodleRefreshSources: ["courses", "courses"] }),
    { code: "invalid_acquisition_plan" },
  );
});

test("forged plans cannot widen source order or admitted scopes", async (t) => {
  const fixture = createFixture(t, "forged-plan");
  const base = buildSupervisedAcademicAcquisitionPlan({
    moodleRefreshSources: ["courses"],
    calendarRegistryDue: true,
    gmailDue: true,
  });
  const variants = [];

  const wrongOrder = JSON.parse(JSON.stringify(base));
  wrongOrder.sourceOrder = ["calendar", "moodle", "gmail"];
  variants.push(["wrong-source-order", wrongOrder]);

  const wrongMoodleScope = JSON.parse(JSON.stringify(base));
  wrongMoodleScope.sources[0].scopes = ["active_assignments"];
  variants.push(["wrong-moodle-scope", wrongMoodleScope]);

  const partialCalendar = JSON.parse(JSON.stringify(base));
  partialCalendar.sources[1].sourceKeys = ["registry"];
  partialCalendar.sources[1].scopes = ["calendar_registry"];
  variants.push(["partial-calendar-unit", partialCalendar]);

  const semanticGmail = JSON.parse(JSON.stringify(base));
  semanticGmail.sources[2].sourceKeys = ["semantic_messages"];
  semanticGmail.sources[2].scopes = ["semantic_messages"];
  variants.push(["semantic-gmail", semanticGmail]);

  for (const [suffix, plan] of variants) {
    await assert.rejects(
      runSupervisedAcademicAcquisitionCycle({
        dbPath: fixture.dbPath,
        cycleId: `forged-${suffix}`,
        executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
        initialReplayDigest: fixture.digest,
        plan,
        operations: {},
        nowUnix: NOW,
      }),
      { code: "invalid_acquisition_plan" },
    );
  }
});

test("canonical plan is deeply frozen and cannot widen while ownership acquisition is in flight", async (t) => {
  const fixture = createFixture(t, "plan-freeze");
  const plan = buildSupervisedAcademicAcquisitionPlan({ moodleRefreshSources: ["courses"] });
  assert.equal(Object.isFrozen(plan), true);
  assert.equal(Object.isFrozen(plan.sources), true);
  assert.equal(Object.isFrozen(plan.sources[0]), true);
  assert.equal(Object.isFrozen(plan.sources[0].sourceKeys), true);
  assert.equal(Object.isFrozen(plan.sources[0].scopes), true);

  let observedScopes = null;
  let mutationError = null;
  const running = runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "plan-freeze-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations: {
      moodle: async ({ refreshScopes }) => {
        observedScopes = [...refreshScopes];
        return { status: "failed" };
      },
    },
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });

  queueMicrotask(() => {
    try {
      plan.sources[0].scopes[0] = "semantic_messages";
    } catch (error) {
      mutationError = error;
    }
  });

  const result = await running;
  assert.ok(mutationError instanceof TypeError);
  assert.deepEqual(observedScopes, ["active_courses"]);
  assert.equal(result.status, "stopped");
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
});

test("unbranded mutable clones and getter proxies never enter plan admission", async (t) => {
  const fixture = createFixture(t, "plan-brand");
  const plan = buildSupervisedAcademicAcquisitionPlan({ moodleRefreshSources: ["courses"] });
  const clone = JSON.parse(JSON.stringify(plan));
  clone.sources[0].scopes[0] = "semantic_messages";

  await assert.rejects(
    runSupervisedAcademicAcquisitionCycle({
      dbPath: fixture.dbPath,
      cycleId: "plan-clone-rejected",
      executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
      initialReplayDigest: fixture.digest,
      plan: clone,
      operations: {},
      nowUnix: NOW,
    }),
    { code: "invalid_acquisition_plan" },
  );

  const secret = "Bearer PLAN_PROXY_SECRET";
  let getterCalled = false;
  const proxied = new Proxy(plan, {
    get() {
      getterCalled = true;
      throw new Error(secret);
    },
  });
  await assert.rejects(
    runSupervisedAcademicAcquisitionCycle({
      dbPath: fixture.dbPath,
      cycleId: "plan-proxy-rejected",
      executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
      initialReplayDigest: fixture.digest,
      plan: proxied,
      operations: {},
      nowUnix: NOW,
    }),
    (error) => error?.code === "invalid_acquisition_plan" && !String(error).includes(secret),
  );
  assert.equal(getterCalled, false, "plan brand rejection must occur before property access");
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
});

test("no-op stale initial digest returns a bounded stopped envelope", async (t) => {
  const fixture = createFixture(t, "noop-stale-initial");
  const plan = buildSupervisedAcademicAcquisitionPlan({});
  const stale = fixture.digest === "f".repeat(64) ? "e".repeat(64) : "f".repeat(64);

  const result = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "noop-stale-initial-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: stale,
    plan,
    operations: {},
    nowUnix: NOW,
  });

  assert.equal(result.status, "stopped");
  assert.equal(result.stopReason, "initial_generation_mismatch");
  assert.equal(result.recoveryRequired, false);
  assert.equal(result.finalReplayDigest, null);
  assert.equal(result.ownershipAcquired, false);
  assert.deepEqual(result.outcomes.map((item) => [item.source, item.status]), [
    ["moodle", "skipped"],
    ["calendar", "skipped"],
    ["gmail", "skipped"],
  ]);
});

test("invocation-local authority cannot be reconstructed or reused", async (t) => {
  const fixture = createFixture(t, "authority");
  const plan = buildSupervisedAcademicAcquisitionPlan({});
  const authority = createSupervisedAcquisitionAuthority({ approved: true });

  const first = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "authority-cycle",
    executionAuthority: authority,
    initialReplayDigest: fixture.digest,
    plan,
    operations: {},
    nowUnix: NOW,
  });
  assert.equal(first.status, "no_op");
  assert.equal(first.ownershipAcquired, false);

  await assert.rejects(
    runSupervisedAcademicAcquisitionCycle({
      dbPath: fixture.dbPath,
      cycleId: "authority-reuse",
      executionAuthority: authority,
      initialReplayDigest: fixture.digest,
      plan,
      operations: {},
      nowUnix: NOW + 1,
    }),
    { code: "acquisition_authority_reused" },
  );

  await assert.rejects(
    runSupervisedAcademicAcquisitionCycle({
      dbPath: fixture.dbPath,
      cycleId: "authority-forged",
      executionAuthority: { ...createSupervisedAcquisitionAuthority({ approved: true }) },
      initialReplayDigest: fixture.digest,
      plan,
      operations: {},
      nowUnix: NOW + 2,
    }),
    { code: "invalid_acquisition_authority" },
  );
});

test("source operation references are snapshotted before ownership await", async (t) => {
  const fixture = createFixture(t, "operation-snapshot");
  const plan = buildSupervisedAcademicAcquisitionPlan({ moodleRefreshSources: ["courses"] });
  let called = "none";
  const operations = {
    moodle: async () => {
      called = "admitted";
      return { status: "failed" };
    },
  };

  const running = runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "operation-snapshot-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations,
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });
  operations.moodle = async () => {
    called = "mutated";
    return { status: "failed" };
  };

  const result = await running;
  assert.equal(called, "admitted");
  assert.equal(result.status, "stopped");
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
});

test("successful cycle is strictly Moodle then Calendar then Gmail and publishes each verified successor", async (t) => {
  const fixture = createFixture(t, "ordered-success");
  const calls = [];
  const plan = buildSupervisedAcademicAcquisitionPlan({
    moodleRefreshSources: ["courses", "assignments"],
    calendarRegistryDue: true,
    gmailDue: true,
  });
  const operations = {
    moodle: async ({ dbPath, ownerProof, refreshSources }) => {
      calls.push("moodle");
      assert.deepEqual(refreshSources, ["courses", "assignments"]);
      const next = mutateScope(dbPath, {
        ownerProof,
        sourceType: "vu_moodle",
        sourceAccount: "emokymai.vu.lt",
        scope: "active_courses",
        runId: "moodle-cycle-run",
        observedAt: "2027-01-15T08:00:00.000Z",
      });
      return { status: "verified_in_place", nextReplayDigest: next };
    },
    calendar: publicationOperation({
      t,
      calls,
      name: "calendar",
      sourceType: "google_calendar",
      sourceAccount: "default",
      scope: "calendar_registry",
      runId: "calendar-cycle-run",
    }),
    gmail: publicationOperation({
      t,
      calls,
      name: "gmail",
      sourceType: "gmail",
      sourceAccount: "default",
      scope: "academic_mail_receipts",
      runId: "gmail-cycle-run",
    }),
  };

  const result = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "ordered-success-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations,
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });

  assert.deepEqual(calls, ["moodle", "calendar:prepare", "calendar:apply", "gmail:prepare", "gmail:apply"]);
  assert.equal(result.status, "completed");
  assert.equal(result.recoveryRequired, false);
  assert.deepEqual(result.outcomes.map((item) => [item.source, item.status, item.phase]), [
    ["moodle", "verified", "generation_advance"],
    ["calendar", "verified", "publication_complete"],
    ["gmail", "verified", "publication_complete"],
  ]);
  assert.deepEqual(result.outcomes.map((item) => [item.generationBefore, item.generationAfter]), [
    [0, 1],
    [1, 2],
    [2, 3],
  ]);
  assert.equal(result.initialOwnerGeneration, 0);
  assert.equal(result.finalOwnerGeneration, 3);
  assert.equal(result.finalReplayDigest, verifyReplay(fixture.dbPath).actualDigest);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).publication, null);
  assert.equal(result.coordinatorRetryCount, 0);
  assert.equal(result.externalWriteAuthorized, false);
  assert.equal(result.providerWriteAuthorized, false);
  assert.equal(result.schedulerAuthorized, false);
  assert.equal(result.modelExecutionPerformed, false);
});

test("ordinary source failure stops later sources and releases ownership without retry", async (t) => {
  const fixture = createFixture(t, "ordinary-failure");
  const calls = [];
  const plan = buildSupervisedAcademicAcquisitionPlan({
    moodleRefreshSources: ["courses"],
    calendarRegistryDue: true,
    gmailDue: true,
  });

  const result = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "ordinary-failure-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations: {
      moodle: async () => {
        calls.push("moodle");
        return { status: "failed", errorCode: "provider_unavailable" };
      },
      calendar: {
        prepare: async () => { calls.push("calendar"); throw new Error("must not run"); },
        apply: async () => { throw new Error("must not run"); },
      },
      gmail: {
        prepare: async () => { calls.push("gmail"); throw new Error("must not run"); },
        apply: async () => { throw new Error("must not run"); },
      },
    },
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });

  assert.deepEqual(calls, ["moodle"]);
  assert.equal(result.status, "stopped");
  assert.equal(result.stopReason, "moodle_failed");
  assert.equal(result.recoveryRequired, false);
  assert.equal(result.outcomes[0].errorCode, "moodle_source_failed");
  assert.equal(result.outcomes[0].retryCount, 0);
  assert.deepEqual(result.outcomes.map((item) => [item.source, item.status, item.phase]), [
    ["moodle", "failed", "execute"],
    ["calendar", "blocked", "not_run"],
    ["gmail", "blocked", "not_run"],
  ]);
  assert.equal(result.outcomes[1].errorCode, "blocked_after_moodle_failed");
  assert.equal(result.outcomes[2].errorCode, "blocked_after_moodle_failed");
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
});

test("publication prepare preserves bounded source failure codes and blocks later sources", async (t) => {
  const fixture = createFixture(t, "prepare-bounded-error");
  const plan = buildSupervisedAcademicAcquisitionPlan({
    calendarRegistryDue: true,
    gmailDue: true,
  });

  const result = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "prepare-bounded-error-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations: {
      calendar: {
        prepare: async () => {
          const error = new Error("calendar provider read failed");
          error.code = "calendar_provider_read_failed";
          throw error;
        },
        apply: async () => {
          throw new Error("must not run");
        },
      },
      gmail: {
        prepare: async () => {
          throw new Error("must not run");
        },
        apply: async () => {
          throw new Error("must not run");
        },
      },
    },
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });

  assert.equal(result.status, "stopped");
  assert.equal(result.recoveryRequired, false);
  assert.equal(result.stopReason, "calendar_failed");
  assert.equal(result.outcomes[1].source, "calendar");
  assert.equal(result.outcomes[1].status, "failed");
  assert.equal(result.outcomes[1].phase, "prepare");
  assert.equal(result.outcomes[1].errorCode, "calendar_provider_read_failed");
  assert.equal(result.outcomes[1].retryCount, 0);
  assert.equal(result.outcomes[2].source, "gmail");
  assert.equal(result.outcomes[2].status, "blocked");
  assert.equal(result.outcomes[2].errorCode, "blocked_after_calendar_failed");
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).publication, null);
});

test("publication prepare falls back to the generic code when the thrown code is not bounded", async (t) => {
  const fixture = createFixture(t, "prepare-unbounded-error");
  const plan = buildSupervisedAcademicAcquisitionPlan({
    calendarRegistryDue: true,
  });

  const result = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "prepare-unbounded-error-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations: {
      calendar: {
        prepare: async () => {
          const error = new Error("calendar prepare failed");
          error.code = "x".repeat(200);
          throw error;
        },
        apply: async () => {
          throw new Error("must not run");
        },
      },
    },
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });

  assert.equal(result.status, "stopped");
  assert.equal(result.outcomes[1].errorCode, "calendar_prepare_failed");
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).publication, null);
});

test("provider error details are never echoed into the bounded cycle envelope", async (t) => {
  const fixture = createFixture(t, "provider-error-privacy");
  const plan = buildSupervisedAcademicAcquisitionPlan({ moodleRefreshSources: ["courses"] });
  const secret = "supersecrettokenvalue";

  const result = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "provider-error-privacy-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations: {
      moodle: async () => {
        const error = new Error(`provider failed with token=${secret}`);
        error.code = secret;
        throw error;
      },
    },
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });

  assert.equal(result.status, "stopped");
  assert.equal(result.outcomes[0].errorCode, "moodle_source_failed");
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes("provider failed"), false);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
});

test("hostile source result property traps cannot leak secrets or escape the cycle envelope", async (t) => {
  const fixture = createFixture(t, "result-getter-privacy");
  const plan = buildSupervisedAcademicAcquisitionPlan({ moodleRefreshSources: ["courses"] });
  const secret = "Bearer RESULT_PROXY_SECRET raw-body-sentinel credential=xyz";

  const result = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "result-getter-privacy-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations: {
      moodle: async () => new Proxy({}, {
        getOwnPropertyDescriptor() {
          throw new Error(secret);
        },
      }),
    },
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });

  assert.equal(result.status, "stopped");
  assert.equal(result.outcomes[0].errorCode, "moodle_source_failed");
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("RESULT_PROXY_SECRET"), false);
  assert.equal(serialized.includes("raw-body-sentinel"), false);
  assert.equal(serialized.includes("credential=xyz"), false);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
});

test("publication success claim cannot fake an audit-only durable successor with unchanged replay digest", async (t) => {
  const fixture = createFixture(t, "publication-durable-proof");
  const plan = buildSupervisedAcademicAcquisitionPlan({
    calendarRegistryDue: true,
    gmailDue: true,
  });
  let candidatePath;

  const result = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "publication-durable-proof-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations: {
      calendar: {
        prepare: async ({ dbPath, ownerProof }) => {
          candidatePath = path.join(fixture.dir, "audit-only-successor.sqlite");
          await createVerifiedSnapshot({
            sourcePath: dbPath,
            targetPath: candidatePath,
            replace: false,
            ownerProof,
          });
          appendAuditOnlyRun(candidatePath, "audit-only-successor-run");
          const replay = verifyReplay(candidatePath);
          assert.equal(replay.actualDigest, fixture.digest, "audit-only successor must remain replay-identical");
          return {
            status: "prepared_publication",
            nextReplayDigest: replay.actualDigest,
            nextDurableFingerprint: computeWorldStateDurableFingerprint(candidatePath),
            publicationToken: Object.freeze({ candidatePath }),
          };
        },
        apply: async () => ({ status: "publication_applied" }),
      },
      gmail: {
        prepare: async () => { throw new Error("must not run"); },
        apply: async () => { throw new Error("must not run"); },
      },
    },
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });

  assert.equal(result.status, "recovery_required");
  assert.equal(result.finalReplayDigest, null);
  assert.equal(result.outcomes[1].source, "calendar");
  assert.equal(result.outcomes[1].phase, "publication_verify");
  assert.equal(result.outcomes[1].errorCode, "calendar_publication_durable_mismatch");
  assert.equal(result.outcomes[2].status, "blocked");
  const residue = inspectWorldStateAccess(fixture.dbPath);
  assert.ok(residue.owner);
  assert.ok(residue.publication);
  assert.equal(residue.publication.state, "ready");
  assert.equal(fs.existsSync(candidatePath), true);
});

test("publication apply failure remains terminal recovery residue and blocks the next cycle", async (t) => {
  const fixture = createFixture(t, "publication-failure");
  const plan = buildSupervisedAcademicAcquisitionPlan({ calendarOccurrencesDue: true });
  const operation = publicationOperation({
    t,
    calls: [],
    name: "calendar",
    sourceType: "google_calendar",
    sourceAccount: "default",
    scope: "calendar_registry",
    runId: "calendar-failed-apply",
    applyFailure: true,
  });

  const result = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "publication-failure-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations: { calendar: operation },
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });

  assert.equal(result.status, "recovery_required");
  assert.equal(result.stopReason, "recovery_required");
  assert.equal(result.outcomes[1].source, "calendar");
  assert.equal(result.outcomes[1].phase, "publication_apply");
  const residue = inspectWorldStateAccess(fixture.dbPath);
  assert.ok(residue.owner);
  assert.ok(residue.publication);
  assert.equal(residue.publication.state, "ready");

  const next = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "publication-failure-next-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations: { calendar: operation },
    nowUnix: NOW + 1,
    publicationMaxWaitMs: 0,
  });
  assert.equal(next.status, "recovery_required");
  assert.equal(next.recoveryRequired, true);
  assert.equal(next.ownershipAcquired, false);
  assert.equal(next.finalReplayDigest, null);
  assert.equal(next.terminalErrorCode, "recovery_required");
  assert.deepEqual(next.outcomes.map((item) => [item.source, item.status, item.phase]), [
    ["moodle", "skipped", "plan"],
    ["calendar", "blocked", "ownership_acquire"],
    ["gmail", "skipped", "plan"],
  ]);
});

test("Moodle unchanged-generation verification failure returns bounded recovery envelope", async (t) => {
  const fixture = createFixture(t, "moodle-verify-unavailable");
  const movedPath = `${fixture.dbPath}.moved`;
  const plan = buildSupervisedAcademicAcquisitionPlan({
    moodleRefreshSources: ["courses"],
    calendarRegistryDue: true,
  });

  const result = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "moodle-verify-unavailable-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations: {
      moodle: async ({ dbPath, previousReplayDigest }) => {
        fs.renameSync(dbPath, movedPath);
        return { status: "verified_in_place", nextReplayDigest: previousReplayDigest };
      },
      calendar: {
        prepare: async () => { throw new Error("must not run"); },
        apply: async () => { throw new Error("must not run"); },
      },
    },
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });

  assert.equal(result.status, "recovery_required");
  assert.equal(result.finalReplayDigest, null);
  assert.equal(result.outcomes[0].phase, "generation_verify");
  assert.equal(result.outcomes[0].errorCode, "moodle_generation_unverifiable");
  assert.equal(result.outcomes[1].status, "blocked");
  fs.renameSync(movedPath, fixture.dbPath);
  assert.ok(inspectWorldStateAccess(fixture.dbPath).owner);
});

test("publication preparation that mutates production fails closed before barrier and blocks later sources", async (t) => {
  const fixture = createFixture(t, "prepare-mutation");
  const calls = [];
  const plan = buildSupervisedAcademicAcquisitionPlan({
    calendarRegistryDue: true,
    gmailDue: true,
  });

  const result = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "prepare-mutation-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations: {
      calendar: {
        prepare: async ({ dbPath, ownerProof }) => {
          calls.push("calendar:prepare");
          mutateScope(dbPath, {
            ownerProof,
            sourceType: "google_calendar",
            sourceAccount: "default",
            scope: "calendar_registry",
            runId: "illegal-prepare-production-mutation",
            observedAt: "2027-01-15T08:05:00.000Z",
          });
          const error = new Error("prepare mutated production then failed");
          error.code = "synthetic_prepare_failure";
          throw error;
        },
        apply: async () => {
          calls.push("calendar:apply");
          throw new Error("must not run");
        },
      },
      gmail: {
        prepare: async () => {
          calls.push("gmail:prepare");
          throw new Error("must not run");
        },
        apply: async () => { throw new Error("must not run"); },
      },
    },
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });

  assert.deepEqual(calls, ["calendar:prepare"]);
  assert.equal(result.status, "recovery_required");
  assert.equal(result.recoveryRequired, true);
  assert.equal(result.finalReplayDigest, null);
  assert.deepEqual(result.outcomes.map((item) => [item.source, item.status, item.phase]), [
    ["moodle", "skipped", "plan"],
    ["calendar", "failed", "prepare"],
    ["gmail", "blocked", "not_run"],
  ]);
  assert.equal(result.outcomes[1].errorCode, "calendar_prepare_mutated_production");
  const residue = inspectWorldStateAccess(fixture.dbPath);
  assert.ok(residue.owner);
  assert.equal(residue.publication, null, "prepare mutation is detected before publication barrier creation");
});

test("publication durable preflight failure returns bounded recovery envelope", async (t) => {
  const fixture = createFixture(t, "publication-preflight-unavailable");
  const db = new DatabaseSync(fixture.dbPath);
  try {
    const longName = "x".repeat(257);
    db.exec(`CREATE TABLE "${longName}" (value TEXT)`);
  } finally {
    db.close();
  }
  const replay = verifyReplay(fixture.dbPath);
  assert.equal(replay.matched, true);
  assert.equal(replay.actualDigest, fixture.digest);

  const plan = buildSupervisedAcademicAcquisitionPlan({ calendarRegistryDue: true });
  const result = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "publication-preflight-unavailable-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations: {
      calendar: {
        prepare: async () => { throw new Error("must not run"); },
        apply: async () => { throw new Error("must not run"); },
      },
    },
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });

  assert.equal(result.status, "recovery_required");
  assert.equal(result.finalReplayDigest, null);
  assert.equal(result.outcomes[1].phase, "publication_preflight");
  assert.equal(result.outcomes[1].errorCode, "calendar_publication_preflight_unverifiable");
  assert.ok(inspectWorldStateAccess(fixture.dbPath).owner);
});

test("stale Moodle successor digest fails closed and does not run Calendar", async (t) => {
  const fixture = createFixture(t, "stale-successor");
  const calls = [];
  const fakeDigest = "f".repeat(64) === fixture.digest ? "e".repeat(64) : "f".repeat(64);
  const plan = buildSupervisedAcademicAcquisitionPlan({
    moodleRefreshSources: ["courses"],
    calendarRegistryDue: true,
  });

  const result = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "stale-successor-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations: {
      moodle: async ({ dbPath, ownerProof }) => {
        calls.push("moodle");
        mutateScope(dbPath, {
          ownerProof,
          sourceType: "vu_moodle",
          sourceAccount: "emokymai.vu.lt",
          scope: "active_courses",
          runId: "stale-successor-run",
          observedAt: "2027-01-15T08:10:00.000Z",
        });
        return { status: "verified_in_place", nextReplayDigest: fakeDigest };
      },
      calendar: {
        prepare: async () => { calls.push("calendar"); throw new Error("must not run"); },
        apply: async () => { throw new Error("must not run"); },
      },
    },
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });

  assert.deepEqual(calls, ["moodle"]);
  assert.equal(result.status, "recovery_required");
  assert.equal(result.finalReplayDigest, null);
  assert.equal(result.outcomes[0].phase, "generation_advance");
  assert.deepEqual(result.outcomes.map((item) => [item.source, item.status, item.phase]), [
    ["moodle", "failed", "generation_advance"],
    ["calendar", "blocked", "not_run"],
    ["gmail", "skipped", "plan"],
  ]);
  assert.ok(inspectWorldStateAccess(fixture.dbPath).owner);
  assert.ok(inspectWorldStateAccess(fixture.dbPath).publication);
});

test("two successive cycles bind N+1 to the exact verified final digest of N with fresh authority and artifacts", async (t) => {
  const fixture = createFixture(t, "two-cycle");
  const plan = buildSupervisedAcademicAcquisitionPlan({ calendarRegistryDue: true });
  const tokens = [];
  const ownerProofs = [];
  const barrierIds = [];

  const cycle = async (cycleId, initialReplayDigest, suffix, nowUnix, {
    staleOwnerProof = null,
    staleBarrierId = null,
  } = {}) => {
    const operation = publicationOperation({
      t,
      calls: [],
      name: "calendar",
      sourceType: "google_calendar",
      sourceAccount: "default",
      scope: "calendar_registry",
      runId: `calendar-${suffix}`,
      tokenObserver: (token) => tokens.push(token.candidatePath),
      ownerProofObserver: (proof) => ownerProofs.push(proof),
      barrierObserver: (barrierId) => barrierIds.push(barrierId),
      staleOwnerProof,
      staleBarrierId,
    });
    return runSupervisedAcademicAcquisitionCycle({
      dbPath: fixture.dbPath,
      cycleId,
      executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
      initialReplayDigest,
      plan,
      operations: { calendar: operation },
      nowUnix,
      publicationMaxWaitMs: 0,
    });
  };

  const first = await cycle("two-cycle-n", fixture.digest, "n", NOW);
  assert.equal(first.status, "completed");
  assert.equal(first.finalReplayDigest, verifyReplay(fixture.dbPath).actualDigest);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);

  assert.equal(ownerProofs.length, 1);
  assert.equal(barrierIds.length, 1);

  const second = await cycle("two-cycle-n1", first.finalReplayDigest, "n1", NOW + 10, {
    staleOwnerProof: ownerProofs[0],
    staleBarrierId: barrierIds[0],
  });
  assert.equal(second.status, "completed");
  assert.equal(second.initialReplayDigest, first.finalReplayDigest);
  assert.notEqual(second.finalReplayDigest, first.finalReplayDigest);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).publication, null);
  assert.equal(new Set(tokens).size, 2, "successive cycles must not reuse staged publication artifacts");
  assert.equal(new Set(barrierIds).size, 2, "successive cycles must not reuse publication barriers");
  assert.equal(ownerProofs.length, 2);
  assert.notEqual(ownerProofs[0].ownerId, ownerProofs[1].ownerId);
  assert.notEqual(ownerProofs[0].secret, ownerProofs[1].secret);
});

function createFixture(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jarvis-acq1b-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "world-state.sqlite");
  const store = openStore(dbPath);
  store.close();
  const replay = verifyReplay(dbPath);
  assert.equal(replay.matched, true);
  return { dir, dbPath, digest: replay.actualDigest };
}

function mutateScope(dbPath, {
  ownerProof = null,
  sourceType,
  sourceAccount,
  scope,
  runId,
  observedAt,
}) {
  const store = openStore(dbPath, ownerProof ? { ownerProof } : {});
  try {
    store.startRun({
      id: runId,
      triggerName: "acq1b_fixture",
      sourceType,
      sourceAccount,
      scope,
      operationMode: "read_only",
      startedAt: observedAt,
    });
    store.commitCompleteScope({
      runId,
      sourceType,
      sourceAccount,
      scope,
      observedAt,
      cursor: { fixture: runId },
      events: [],
    });
    store.finishRun({
      id: runId,
      status: "verified",
      finishedAt: observedAt,
      stats: { fixture: true },
    });
  } finally {
    store.close();
  }
  const replay = verifyReplay(dbPath);
  assert.equal(replay.matched, true);
  return replay.actualDigest;
}

function appendAuditOnlyRun(dbPath, runId) {
  const store = openStore(dbPath);
  try {
    const startedAt = "2027-01-15T08:30:00.000Z";
    store.startRun({
      id: runId,
      triggerName: "acq1b_audit_only_fixture",
      sourceType: "google_calendar",
      sourceAccount: "default",
      scope: "audit_only_scope",
      operationMode: "read_only",
      startedAt,
    });
    store.finishRun({
      id: runId,
      status: "failed",
      finishedAt: startedAt,
      errorCode: "synthetic_audit_only",
      stats: { fixture: true },
    });
  } finally {
    store.close();
  }
}

function publicationOperation({
  t,
  calls,
  name,
  sourceType,
  sourceAccount,
  scope,
  runId,
  applyFailure = false,
  tokenObserver = null,
  ownerProofObserver = null,
  barrierObserver = null,
  staleOwnerProof = null,
  staleBarrierId = null,
}) {
  let sequence = 0;
  return {
    prepare: async ({ dbPath, ownerProof, cycleId }) => {
      calls.push(`${name}:prepare`);
      if (staleOwnerProof !== null) {
        assert.throws(
          () => openStore(dbPath, { ownerProof: staleOwnerProof }),
          { code: "owner_proof_invalid" },
        );
      }
      ownerProofObserver?.(ownerProof);
      sequence += 1;
      const candidatePath = path.join(
        path.dirname(dbPath),
        `${name}-${cycleId}-${sequence}.candidate.sqlite`,
      );
      const archivePath = path.join(
        path.dirname(dbPath),
        `${name}-${cycleId}-${sequence}.archive.sqlite`,
      );
      await createVerifiedSnapshot({ sourcePath: dbPath, targetPath: candidatePath, replace: false, ownerProof });
      const nextReplayDigest = mutateScope(candidatePath, {
        sourceType,
        sourceAccount,
        scope,
        runId: `${runId}-${sequence}`,
        observedAt: `2027-01-15T09:0${sequence}:00.000Z`,
      });
      const publicationToken = Object.freeze({ candidatePath, archivePath });
      tokenObserver?.(publicationToken);
      return {
        status: "prepared_publication",
        nextReplayDigest,
        nextDurableFingerprint: computeWorldStateDurableFingerprint(candidatePath),
        publicationToken,
      };
    },
    apply: async ({ dbPath, ownerProof, publicationBarrierId, publicationToken }) => {
      calls.push(`${name}:apply`);
      if (staleBarrierId !== null) {
        assert.throws(
          () => assertWorldStatePublicationReady({
            dbPath,
            ownerProof,
            publicationBarrierId: staleBarrierId,
          }),
          { code: "recovery_required" },
        );
      }
      barrierObserver?.(publicationBarrierId);
      if (applyFailure) {
        const error = new Error("synthetic apply failure");
        error.code = "synthetic_publication_apply_failure";
        throw error;
      }
      fs.renameSync(dbPath, publicationToken.archivePath);
      fs.renameSync(publicationToken.candidatePath, dbPath);
      return { status: "publication_applied" };
    },
  };
}
