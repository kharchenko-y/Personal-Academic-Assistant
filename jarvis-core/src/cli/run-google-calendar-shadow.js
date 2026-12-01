import { randomUUID } from "node:crypto";
import { createCalendarShadowSourceExecutor } from "../academic/calendar-shadow-executor.js";
import { captureCalendarShadowSnapshot } from "../academic/calendar-shadow-snapshot.js";
import { buildAcademicShadowChangeSummary } from "../academic/shadow-change-summary.js";
import { runAcademicShadowRefresh } from "../academic/shadow-runner.js";
import { ConfigurationError, loadConfig } from "../config.js";
import {
  assertGoogleCalendarCredentialSet,
  resolveGoogleCalendarConnectionId,
} from "../connectors/google-calendar-runtime.js";

try {
  const config = loadConfig();
  const { applyReadOnly, horizonDays } = parseArgs(process.argv.slice(2));
  if (!applyReadOnly) throw new ConfigurationError("Calendar shadow runner requires explicit --apply-read-only");
  if (config.operationMode !== "read_only" || config.allowNetwork !== true) {
    throw new ConfigurationError("Calendar shadow runner requires JARVIS_OPERATION_MODE=read_only and JARVIS_ALLOW_NETWORK=true");
  }
  assertGoogleCalendarCredentialSet(process.env);

  const account = resolveGoogleCalendarConnectionId(process.env);
  const shadowRunId = randomUUID();
  const startedAtUnix = nowUnix();
  const before = captureCalendarShadowSnapshot({
    dbPath: config.dbPath,
    account,
    nowUnix: startedAtUnix,
    horizonDays,
  });
  if (before.replay.matched !== true) {
    throw new ConfigurationError("Calendar shadow runner refuses to execute from a replay-inconsistent World State");
  }

  const executeSource = createCalendarShadowSourceExecutor({ env: process.env, horizonDays });
  const execution = await runAcademicShadowRefresh({
    initialPlan: before.plan,
    executeSource,
    replan: async () => {
      const snapshot = captureCalendarShadowSnapshot({
        dbPath: config.dbPath,
        account,
        nowUnix: nowUnix(),
        horizonDays,
      });
      if (snapshot.replay.matched !== true) {
        throw new ConfigurationError("Calendar shadow replan refuses a replay-inconsistent World State");
      }
      return snapshot.plan;
    },
    maxPlanRevisions: 3,
  });

  const finishedAtUnix = nowUnix();
  const after = captureCalendarShadowSnapshot({
    dbPath: config.dbPath,
    account,
    nowUnix: finishedAtUnix,
    horizonDays,
  });
  const changes = buildAcademicShadowChangeSummary(execution.outcomes);
  const status = deriveStatus({ execution, after });

  process.stdout.write(`${JSON.stringify({
    version: "calendar-shadow-run-v1",
    shadowRunId,
    status,
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: execution.summary.verified + execution.summary.failed > 0,
    externalWriteAuthorized: false,
    connectionId: account,
    startedAt: iso(startedAtUnix),
    finishedAt: iso(finishedAtUnix),
    durationSeconds: finishedAtUnix - startedAtUnix,
    before: {
      freshness: before.calendar.freshness.state,
      replayMatched: before.replay.matched,
      worldStateDigest: before.replay.actualDigest,
      planSummary: before.plan.summary,
    },
    execution,
    changes,
    after: {
      freshness: after.calendar.freshness.state,
      replayMatched: after.replay.matched,
      worldStateDigest: after.replay.actualDigest,
      calendarRolePolicyId: after.calendar.calendarRolePolicyId,
      calendarRoles: after.calendar.calendarRoles,
      scheduleSummary: after.calendar.schedule?.summary || null,
      limitations: after.calendar.limitations,
    },
  }, null, 2)}\n`);

  if (status !== "calendar_shadow_valid") process.exitCode = 2;
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_google_calendar_shadow_run_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
}

function deriveStatus({ execution, after }) {
  if (after.replay.matched !== true) return "invalid_world_state";
  if (execution.summary.failed > 0 || execution.summary.blocked > 0) return "calendar_source_failed";
  if (after.calendar.freshness.state !== "fresh") return "calendar_freshness_incomplete";
  return "calendar_shadow_valid";
}

function parseArgs(args) {
  let applyReadOnly = false;
  let horizonDays = 14;
  for (const arg of args) {
    if (arg === "--apply-read-only") {
      applyReadOnly = true;
      continue;
    }
    const parsed = Number(arg);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) {
      throw new RangeError("Calendar shadow horizon must be an integer between 1 and 90 days; execution flag is --apply-read-only");
    }
    horizonDays = parsed;
  }
  return { applyReadOnly, horizonDays };
}

function nowUnix() {
  return Math.floor(Date.now() / 1000);
}

function iso(unix) {
  return Number.isInteger(unix) && unix >= 0 ? new Date(unix * 1000).toISOString() : null;
}
