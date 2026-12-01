import {
  assertGoogleCalendarStagePreparationBoundary,
  prepareGoogleCalendarStage,
} from "../academic/google-calendar-stage.js";

const VERSION = "google-calendar-stage-preflight-v1";

try {
  assertGoogleCalendarStagePreparationBoundary(process.env);
  const args = parseArgs(process.argv.slice(2));
  const result = await prepareGoogleCalendarStage({
    sourcePath: args.sourcePath,
    stagePath: args.stagePath,
    manifestPath: args.manifestPath,
  });
  process.stdout.write(`${JSON.stringify({ ...result, version: VERSION })}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    version: VERSION,
    status: "stage_preflight_failed",
    errorCode: safeErrorCode(error),
    networkUsed: false,
    credentialsLoaded: false,
    providerContentRead: false,
    providerContentPersisted: false,
    externalWriteAuthorized: false,
    productionWorldStateMutated: false,
  })}\n`);
  process.exitCode = 1;
}

function parseArgs(args) {
  let sourcePath = null;
  let stagePath = null;
  let manifestPath = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--source" && sourcePath === null) sourcePath = args[++index] || null;
    else if (arg === "--stage" && stagePath === null) stagePath = args[++index] || null;
    else if (arg === "--manifest" && manifestPath === null) manifestPath = args[++index] || null;
    else throw Object.assign(new Error("Unknown or duplicate Calendar stage argument"), { code: "invalid_stage_argument" });
  }
  if (!sourcePath || !stagePath) throw Object.assign(new Error("Both --source and --stage are required"), { code: "invalid_stage_argument" });
  return { sourcePath, stagePath, manifestPath };
}

function safeErrorCode(error) {
  const allowed = new Set([
    "external_write_authorized",
    "invalid_stage_argument",
    "invalid_stage_path",
    "invalid_stage_time",
    "network_not_disabled",
    "provider_credentials_present",
    "source_replay_mismatch",
    "stage_manifest_exists",
    "stage_manifest_path_collision",
    "stage_manifest_write_failed",
    "stage_path_collision",
    "stage_replay_digest_mismatch",
    "stage_replay_mismatch",
    "unsafe_operation_mode",
  ]);
  return allowed.has(error?.code) ? error.code : "calendar_stage_preflight_error";
}
