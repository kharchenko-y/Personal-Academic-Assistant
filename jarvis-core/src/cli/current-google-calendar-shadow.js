import { buildLocalCalendarReadModel } from "../academic/calendar-read-model.js";
import { ConfigurationError, loadConfig } from "../config.js";
import { resolveGoogleCalendarConnectionId } from "../connectors/google-calendar-runtime.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  if (config.operationMode !== "halt" || config.allowNetwork !== false) {
    throw new ConfigurationError("Google Calendar shadow view requires JARVIS_OPERATION_MODE=halt and JARVIS_ALLOW_NETWORK=false");
  }
  const account = resolveGoogleCalendarConnectionId(process.env);
  const horizonDays = parseHorizon(process.argv.slice(2));
  const nowUnix = Math.floor(Date.now() / 1000);
  store = openStore(config.dbPath);
  const model = buildLocalCalendarReadModel({ store, account, nowUnix, horizonDays });

  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    externalWriteAuthorized: false,
    connectionId: account,
    generatedAt: iso(nowUnix),
    horizonDays,
    freshness: {
      policyId: model.freshness.policyId,
      state: model.freshness.state,
      sources: formatFreshnessSources(model.freshness.sources),
    },
    coverage: {
      registry: model.projections.registry.status,
      occurrences: model.projections.occurrences.status,
    },
    calendarRolePolicyId: model.calendarRolePolicyId,
    calendarRoles: model.calendarRoles,
    calendars: model.calendars,
    schedule: model.schedule,
    referenceSchedule: model.referenceSchedule,
    limitations: model.limitations,
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_google_calendar_shadow_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function parseHorizon(args) {
  if (args.length === 0) return 14;
  if (args.length > 1) throw new RangeError("Google Calendar shadow view accepts at most one horizon argument");
  const parsed = Number(args[0]);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) {
    throw new RangeError("Google Calendar shadow horizon must be an integer between 1 and 90 days");
  }
  return parsed;
}

function formatFreshnessSources(sources) {
  return Object.fromEntries(Object.entries(sources || {}).map(([name, source]) => [name, {
    state: source.state,
    reason: source.reason,
    projectionStatus: source.projectionStatus,
    lastVerifiedAt: source.lastVerifiedAt,
    expiresAt: iso(source.expiresAtUnix),
    ageSeconds: source.ageSeconds,
    maxAgeSeconds: source.maxAgeSeconds,
  }]));
}

function iso(unix) {
  return Number.isInteger(unix) && unix >= 0 ? new Date(unix * 1000).toISOString() : null;
}
