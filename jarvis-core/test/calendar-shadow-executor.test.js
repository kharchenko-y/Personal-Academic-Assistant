import assert from "node:assert/strict";
import test from "node:test";
import { createCalendarShadowSourceExecutor } from "../src/academic/calendar-shadow-executor.js";

test("verified Calendar registry child returns Core run id and exact ingestion stats", async () => {
  let observed;
  const execute = createCalendarShadowSourceExecutor({
    env: { JARVIS_OPERATION_MODE: "read_only", JARVIS_ALLOW_NETWORK: "true" },
    runCommand: async (request) => {
      observed = request;
      return {
        exitCode: 0,
        stdout: '{"runId":"calendar-run-1","status":"verified","inserted":4,"duplicates":0,"changed":0,"restored":0,"removed":0}\n',
        stderr: "",
      };
    },
  });

  const result = await execute({ step: { source: "calendarRegistry" }, planRevision: 1 });
  assert.equal(result.status, "verified");
  assert.equal(result.runId, "calendar-run-1");
  assert.deepEqual(result.stats, { inserted: 4, duplicates: 0, changed: 0, restored: 0, removed: 0 });
  assert.equal(observed.args[0].endsWith("ingest-google-calendar-registry.js"), true);
  assert.equal(observed.args.length, 1);
});

test("Calendar occurrence execution receives the bounded horizon", async () => {
  let observed;
  const execute = createCalendarShadowSourceExecutor({
    env: {},
    horizonDays: 21,
    runCommand: async (request) => {
      observed = request;
      return {
        exitCode: 0,
        stdout: '{"runId":"calendar-run-2","status":"verified","inserted":10,"duplicates":2,"changed":1,"restored":0,"removed":0}\n',
        stderr: "",
      };
    },
  });

  const result = await execute({ step: { source: "calendarOccurrences" }, planRevision: 2 });
  assert.equal(result.status, "verified");
  assert.equal(observed.args[0].endsWith("ingest-google-calendar-occurrences.js"), true);
  assert.equal(observed.args[1], "21");
  assert.equal(observed.planRevision, 2);
});

test("verified Calendar child without complete stats fails closed", async () => {
  const execute = createCalendarShadowSourceExecutor({
    env: {},
    runCommand: async () => ({
      exitCode: 0,
      stdout: '{"runId":"calendar-no-stats","status":"verified","inserted":0,"duplicates":4}\n',
      stderr: "",
    }),
  });

  await assert.rejects(execute({ step: { source: "calendarRegistry" }, planRevision: 1 }), (error) => {
    assert.equal(error.code, "invalid_calendar_shadow_source_stats");
    return true;
  });
});

test("failed Calendar child preserves safe diagnostic code and run id", async () => {
  const execute = createCalendarShadowSourceExecutor({
    env: {},
    runCommand: async () => ({
      exitCode: 1,
      stdout: '{"level":"error","run_id":"calendar-failed","error_code":"permission_denied"}\n',
      stderr: '{"level":"error","error_code":"permission_denied","message":"Calendar read denied"}\n',
    }),
  });

  const result = await execute({ step: { source: "calendarOccurrences" }, planRevision: 2 });
  assert.equal(result.status, "failed");
  assert.equal(result.runId, "calendar-failed");
  assert.equal(result.errorCode, "permission_denied");
  assert.equal(result.stats, null);
});

test("unsupported Calendar source never starts a child process", async () => {
  let calls = 0;
  const execute = createCalendarShadowSourceExecutor({
    env: {},
    runCommand: async () => { calls += 1; return {}; },
  });
  const result = await execute({ step: { source: "calendarWrite" }, planRevision: 1 });
  assert.equal(calls, 0);
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "calendar_shadow_source_not_implemented");
});
