import { assertGmailReadonlyStagePreparationBoundary } from "../academic/gmail-readonly-stage-boundary.js";

const VERSION = "gmail-readonly-stage-preflight-v2";

try {
  assertGmailReadonlyStagePreparationBoundary(process.env);
  const args = parseArgs(process.argv.slice(2));
  const { prepareGmailReadonlyStage } = await import("../academic/gmail-readonly-stage.js");
  const result = await prepareGmailReadonlyStage({
    sourcePath: args.sourcePath,
    stagePath: args.stagePath,
    manifestPath: args.manifestPath,
  });
  process.stdout.write(`${JSON.stringify({
    version: VERSION,
    ...result,
    operationMode: "halt",
    allowNetwork: false,
  })}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    version: VERSION,
    status: "stage_preflight_failed",
    errorCode: safeErrorCode(error),
    networkUsed: false,
    providerClientInstantiated: false,
    credentialsLoaded: false,
    providerContentRead: false,
    providerContentPersisted: false,
    externalWriteAuthorized: false,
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
    else if ((arg === "--target" || arg === "--stage") && stagePath === null) stagePath = args[++index] || null;
    else if (arg === "--manifest" && manifestPath === null) manifestPath = args[++index] || null;
    else throw new ErrorWithCode("Unknown or duplicate Gmail stage argument", "invalid_stage_argument");
  }
  if (!sourcePath || !stagePath) {
    throw new ErrorWithCode("Both --source and --stage/--target are required", "invalid_stage_argument");
  }
  return { sourcePath, stagePath, manifestPath };
}

class ErrorWithCode extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

function safeErrorCode(error) {
  const allowed = new Set([
    "external_write_authorized",
    "invalid_stage_argument",
    "invalid_stage_path",
    "invalid_stage_time",
    "network_not_disabled",
    "non_gmail_digest_failed",
    "non_gmail_state_changed",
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
  return allowed.has(error?.code) ? error.code : "gmail_stage_preflight_error";
}
