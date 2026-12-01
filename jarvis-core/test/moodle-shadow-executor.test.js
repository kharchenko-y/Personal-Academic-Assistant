import assert from "node:assert/strict";
import test from "node:test";
import { createMoodleShadowSourceExecutor } from "../src/academic/moodle-shadow-executor.js";

test("verified ingestion command returns provider/Core run id and exact ingestion stats", async () => {
  let observed;
  const execute = createMoodleShadowSourceExecutor({
    env: { JARVIS_OPERATION_MODE: "read_only", JARVIS_ALLOW_NETWORK: "true" },
    runCommand: async (request) => {
      observed = request;
      return {
        exitCode: 0,
        stdout: '{"runId":"run-1","status":"verified","inserted":2,"duplicates":33,"changed":1,"restored":0,"removed":0}\n',
        stderr: "",
      };
    },
  });

  const result = await execute({ step: { source: "assignments" }, planRevision: 2 });
  assert.equal(result.status, "verified");
  assert.equal(result.runId, "run-1");
  assert.deepEqual(result.stats, {
    inserted: 2,
    duplicates: 33,
    changed: 1,
    restored: 0,
    removed: 0,
  });
  assert.equal(observed.source, "assignments");
  assert.equal(observed.planRevision, 2);
  assert.equal(observed.args[0].endsWith("ingest-moodle-assignments.js"), true);
});

test("verified child without complete ingestion stats fails closed", async () => {
  const execute = createMoodleShadowSourceExecutor({
    env: {},
    runCommand: async () => ({
      exitCode: 0,
      stdout: '{"runId":"run-no-stats","status":"verified","inserted":0,"duplicates":35}\n',
      stderr: "",
    }),
  });

  await assert.rejects(execute({ step: { source: "assignments" }, planRevision: 1 }), (error) => {
    assert.equal(error.code, "invalid_shadow_source_stats");
    return true;
  });
});

test("failed child preserves sanitized error code and run id from logs", async () => {
  const execute = createMoodleShadowSourceExecutor({
    env: {},
    runCommand: async () => ({
      exitCode: 1,
      stdout: '{"level":"error","event":"ingestion_failed","run_id":"run-failed","error_code":"network_error"}\n',
      stderr: '{"level":"error","event":"jarvis_cli_failed","error_code":"network_error","message":"Connector read failed"}\n',
    }),
  });

  const result = await execute({ step: { source: "quizzes" }, planRevision: 1 });
  assert.equal(result.status, "failed");
  assert.equal(result.runId, "run-failed");
  assert.equal(result.errorCode, "network_error");
  assert.equal(result.stats, null);
});

test("unexpected halt/block result becomes a failed shadow outcome", async () => {
  const execute = createMoodleShadowSourceExecutor({
    env: {},
    runCommand: async () => ({
      exitCode: 0,
      stdout: '{"runId":"blocked-run","status":"blocked","inserted":0,"duplicates":0}\n',
      stderr: "",
    }),
  });

  const result = await execute({ step: { source: "courses" }, planRevision: 1 });
  assert.equal(result.status, "failed");
  assert.equal(result.runId, "blocked-run");
  assert.equal(result.errorCode, "shadow_source_unexpectedly_blocked");
  assert.equal(result.stats, null);
});

test("unsupported source never starts a command", async () => {
  let calls = 0;
  const execute = createMoodleShadowSourceExecutor({
    env: {},
    runCommand: async () => { calls += 1; return {}; },
  });

  const result = await execute({ step: { source: "grades" }, planRevision: 1 });
  assert.equal(calls, 0);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "shadow_source_not_implemented");
  assert.equal(result.stats, null);
});

test("oversized command output fails without parsing provider content", async () => {
  const execute = createMoodleShadowSourceExecutor({
    env: {},
    runCommand: async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "",
      outputTooLarge: true,
    }),
  });

  const result = await execute({ step: { source: "announcements" }, planRevision: 1 });
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "shadow_source_output_too_large");
  assert.equal(result.stats, null);
});
