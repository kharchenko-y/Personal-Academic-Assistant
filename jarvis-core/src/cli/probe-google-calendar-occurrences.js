import path from "node:path";
import {
  GOOGLE_CALENDAR_OCCURRENCE_DRY_RUN_DEFAULTS,
  runGoogleCalendarOccurrenceAcquisitionDryRun,
} from "../academic/google-calendar-occurrence-dry-run.js";
import { loadConfig, ConfigurationError } from "../config.js";
import {
  createGoogleCalendarClientFromEnv,
  loadGoogleCalendarEnvFile,
  resolveGoogleCalendarConnectionId,
} from "../connectors/google-calendar-runtime.js";

const DEFAULT_ENV_PATH = "./data/credentials/google-calendar.env";

try {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  if (config.operationMode !== "read_only") {
    throw new ConfigurationError("Google Calendar occurrence dry-run requires JARVIS_OPERATION_MODE=read_only");
  }
  if (!config.allowNetwork) {
    throw new ConfigurationError("Google Calendar occurrence dry-run requires JARVIS_ALLOW_NETWORK=true");
  }

  const credentialEnv = loadGoogleCalendarEnvFile(path.resolve(args.envFile));
  const mergedEnv = Object.freeze({ ...process.env, ...credentialEnv });
  const connectionId = resolveGoogleCalendarConnectionId(mergedEnv);
  const client = createGoogleCalendarClientFromEnv(mergedEnv, {
    client: {
      maxPages: 1,
    },
  });

  const result = await runGoogleCalendarOccurrenceAcquisitionDryRun({
    client,
    checkedAtUnix: Math.floor(Date.now() / 1000),
    horizonDays: args.horizonDays,
    lookbackSeconds: args.lookbackSeconds,
    maxCalendars: args.maxCalendars,
    pageSize: args.pageSize,
  });

  process.stdout.write(`${JSON.stringify({
    ...result,
    connectionId,
    credentialSource: "local_env_file",
    secretValuesPrinted: false,
  })}\n`);
  if (result.state !== "verified_occurrence_read") process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "google_calendar_occurrence_dry_run_failed",
    error_code: error.code || "internal_error",
    message: safeErrorMessage(error),
    secretValuesPrinted: false,
  })}\n`);
  process.exitCode = 1;
}

function parseArgs(args) {
  let envFile = DEFAULT_ENV_PATH;
  let horizonDays = GOOGLE_CALENDAR_OCCURRENCE_DRY_RUN_DEFAULTS.horizonDays;
  let lookbackSeconds = GOOGLE_CALENDAR_OCCURRENCE_DRY_RUN_DEFAULTS.lookbackSeconds;
  let maxCalendars = GOOGLE_CALENDAR_OCCURRENCE_DRY_RUN_DEFAULTS.maxCalendars;
  let pageSize = GOOGLE_CALENDAR_OCCURRENCE_DRY_RUN_DEFAULTS.pageSize;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--env") {
      envFile = args[++index] || null;
    } else if (arg === "--horizon-days") {
      horizonDays = parseInteger(args[++index], "--horizon-days");
    } else if (arg === "--lookback-seconds") {
      lookbackSeconds = parseInteger(args[++index], "--lookback-seconds");
    } else if (arg === "--max-calendars") {
      maxCalendars = parseInteger(args[++index], "--max-calendars");
    } else if (arg === "--page-size") {
      pageSize = parseInteger(args[++index], "--page-size");
    } else {
      throw new RangeError(`Unknown Google Calendar occurrence dry-run argument: ${arg}`);
    }
  }
  if (!envFile) throw new RangeError("--env must not be empty");
  return { envFile, horizonDays, lookbackSeconds, maxCalendars, pageSize };
}

function parseInteger(value, name) {
  if (value === undefined || value === null || value === "" || !/^-?\d+$/.test(String(value))) {
    throw new RangeError(`${name} requires an integer`);
  }
  return Number(value);
}

function safeErrorMessage(error) {
  if (error?.code === "configuration_error") return "Google Calendar occurrence dry-run configuration is invalid";
  return "Google Calendar occurrence dry-run failed before a verified result was produced";
}
