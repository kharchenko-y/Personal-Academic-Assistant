import { captureCalendarShadowSnapshot } from "../academic/calendar-shadow-snapshot.js";
import { ConfigurationError, loadConfig } from "../config.js";
import { resolveGoogleCalendarConnectionId } from "../connectors/google-calendar-runtime.js";

try {
  const config = loadConfig();
  if (config.operationMode !== "halt" || config.allowNetwork !== false) {
    throw new ConfigurationError("Calendar shadow plan requires JARVIS_OPERATION_MODE=halt and JARVIS_ALLOW_NETWORK=false");
  }
  const horizonDays = parseHorizon(process.argv.slice(2));
  const account = resolveGoogleCalendarConnectionId(process.env);
  const nowUnix = Math.floor(Date.now() / 1000);
  const snapshot = captureCalendarShadowSnapshot({
    dbPath: config.dbPath,
    account,
    nowUnix,
    horizonDays,
  });
  if (snapshot.replay.matched !== true) {
    throw new ConfigurationError("Calendar shadow plan refuses a replay-inconsistent World State");
  }
  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    externalWriteAuthorized: false,
    connectionId: account,
    generatedAt: iso(nowUnix),
    horizonDays,
    scheduleFreshness: snapshot.calendar.freshness.state,
    plan: snapshot.plan,
    replayMatched: snapshot.replay.matched,
    worldStateDigest: snapshot.replay.actualDigest,
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_google_calendar_plan_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
}

function parseHorizon(args) {
  if (args.length === 0) return 14;
  if (args.length > 1) throw new RangeError("Calendar shadow plan accepts at most one horizon argument");
  const parsed = Number(args[0]);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) throw new RangeError("Calendar shadow horizon must be between 1 and 90 days");
  return parsed;
}

function iso(unix) {
  return Number.isInteger(unix) && unix >= 0 ? new Date(unix * 1000).toISOString() : null;
}
