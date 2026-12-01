import path from "node:path";
import { assertGoogleCalendarStageExecutionBoundary } from "../academic/google-calendar-stage.js";
import { runGoogleCalendarStagedLiveIngestion } from "../academic/google-calendar-staged-live.js";
import {
  createGoogleCalendarClientFromEnv,
  googleCalendarSecretValues,
  loadGoogleCalendarEnvFile,
  resolveGoogleCalendarConnectionId,
} from "../connectors/google-calendar-runtime.js";
import { createLogger } from "../logger.js";

const VERSION = "google-calendar-staged-live-v1";
const DEFAULT_ENV_PATH = "./data/credentials/google-calendar.env";

try {
  assertGoogleCalendarStageExecutionBoundary(process.env);
  const args = parseArgs(process.argv.slice(2));
  const credentialEnv = loadGoogleCalendarEnvFile(path.resolve(args.envFile));
  const mergedEnv = Object.freeze({ ...process.env, ...credentialEnv });
  const connectionId = resolveGoogleCalendarConnectionId(mergedEnv);
  const logger = createLogger({ level: "warn", secrets: googleCalendarSecretValues(mergedEnv) });
  const client = createGoogleCalendarClientFromEnv(mergedEnv, { client: { maxPages: 1 } });

  const result = await runGoogleCalendarStagedLiveIngestion({
    stagePath: args.stagePath,
    manifestPath: args.manifestPath,
    client,
    account: connectionId,
    logger,
    horizonDays: args.horizonDays,
    lookbackSeconds: args.lookbackSeconds,
    pageSize: args.pageSize,
  });

  process.stdout.write(`${JSON.stringify({
    ...result,
    version: VERSION,
    connectionId,
    credentialSource: "local_env_file",
    secretValuesPrinted: false,
  })}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    version: VERSION,
    status: "staged_calendar_ingestion_failed",
    errorCode: safeErrorCode(error),
    providerContentReturnedToOperator: false,
    providerContentLogged: false,
    externalWriteAuthorized: false,
    calendarWriteAuthorized: false,
    productionWorldStateWriteAuthorized: false,
    stagePromotionAuthorized: false,
    secretValuesPrinted: false,
  })}\n`);
  process.exitCode = 1;
}

function parseArgs(args) {
  let stagePath = null;
  let manifestPath = null;
  let envFile = DEFAULT_ENV_PATH;
  let horizonDays = 14;
  let lookbackSeconds = 86_400;
  let pageSize = 100;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--stage" && stagePath === null) stagePath = args[++index] || null;
    else if (arg === "--manifest" && manifestPath === null) manifestPath = args[++index] || null;
    else if (arg === "--env") envFile = args[++index] || null;
    else if (arg === "--horizon-days") horizonDays = integerArg(args[++index], "horizon-days", 1, 30);
    else if (arg === "--lookback-seconds") lookbackSeconds = integerArg(args[++index], "lookback-seconds", 0, 3 * 86_400);
    else if (arg === "--page-size") pageSize = integerArg(args[++index], "page-size", 1, 250);
    else throw Object.assign(new Error("Unknown or duplicate Calendar staged-live argument"), { code: "invalid_stage_argument" });
  }
  if (!stagePath) throw Object.assign(new Error("--stage is required"), { code: "invalid_stage_argument" });
  if (!envFile) throw Object.assign(new Error("--env must not be empty"), { code: "invalid_stage_argument" });
  return { stagePath, manifestPath, envFile, horizonDays, lookbackSeconds, pageSize };
}

function integerArg(value, name, min, max) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw Object.assign(new Error(`${name} is out of bounds`), { code: "invalid_stage_argument" });
  }
  return parsed;
}

function safeErrorCode(error) {
  const allowed = new Set([
    "authentication_required",
    "calendar_scope_limit_exceeded",
    "external_write_authorized",
    "invalid_account_id",
    "invalid_stage_argument",
    "invalid_stage_path",
    "network_not_enabled",
    "no_eligible_calendars",
    "pagination_limit_exceeded",
    "permission_denied",
    "provider_read_failed",
    "rate_limited",
    "response_too_large",
    "source_changed_after_preflight",
    "source_replay_mismatch",
    "source_world_state_changed",
    "stage_changed_after_preflight",
    "stage_manifest_invalid",
    "stage_manifest_path_mismatch",
    "stage_path_collision",
    "stage_replay_mismatch",
    "stage_verification_failed",
    "timeout",
    "unsafe_operation_mode",
  ]);
  return allowed.has(error?.code) ? error.code : "calendar_staged_live_error";
}
