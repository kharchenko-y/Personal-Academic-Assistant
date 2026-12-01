import path from "node:path";
import { assertGmailReadonlyStageExecutionBoundary } from "../academic/gmail-readonly-stage-boundary.js";

const VERSION = "gmail-readonly-staged-live-cli-v1";
const DEFAULT_ENV_PATH = "./data/credentials/gmail-readonly.env";

let providerTelemetry = null;
let oauthTelemetry = null;

try {
  assertGmailReadonlyStageExecutionBoundary(process.env);
  const args = parseArgs(process.argv.slice(2));

  // Load SQLite-backed stage code only after the execution boundary is proven safe.
  const { verifyGmailReadonlyStagePreExecution } = await import("../academic/gmail-readonly-stage.js");

  // Fail closed against stage/source drift before any credential material is loaded.
  verifyGmailReadonlyStagePreExecution({ stagePath: args.stagePath, manifestPath: args.manifestPath });

  const [
    { createLogger },
    { deriveGmailCredentialSourceAccount },
    { runGmailReadonlyStagedLive },
    { createProviderHttpTelemetry, combineProviderHttpTelemetry },
    gmailRuntime,
  ] = await Promise.all([
    import("../logger.js"),
    import("../academic/gmail-credential-source-binding.js"),
    import("../academic/gmail-readonly-staged-live.js"),
    import("../academic/provider-operation-telemetry.js"),
    import("../connectors/gmail-readonly-runtime.js"),
  ]);
  const {
    createGmailReadonlyClientFromEnv,
    gmailReadonlySecretValues,
    loadGmailReadonlyEnvFile,
    resolveGmailReadonlyConnectionId,
  } = gmailRuntime;

  const credentialEnv = loadGmailReadonlyEnvFile(path.resolve(args.envFile));
  const mergedEnv = Object.freeze({ ...process.env, ...credentialEnv });
  const connectionId = resolveGmailReadonlyConnectionId(mergedEnv);
  const sourceBinding = deriveGmailCredentialSourceAccount({
    connectionId,
    clientId: mergedEnv.GMAIL_OAUTH_CLIENT_ID,
    refreshToken: mergedEnv.GMAIL_READONLY_REFRESH_TOKEN,
  });
  providerTelemetry = createProviderHttpTelemetry({
    provider: "gmail",
    fetchImpl: globalThis.fetch,
    maxAttempts: 5_000,
  });
  oauthTelemetry = createProviderHttpTelemetry({
    provider: "gmail_oauth",
    fetchImpl: globalThis.fetch,
    maxAttempts: 100,
  });
  const client = createGmailReadonlyClientFromEnv(mergedEnv, {
    client: { fetchImpl: providerTelemetry.fetchImpl },
    oauth: { fetchImpl: oauthTelemetry.fetchImpl },
  });
  const logger = createLogger({
    level: mergedEnv.JARVIS_LOG_LEVEL || "error",
    secrets: gmailReadonlySecretValues(mergedEnv),
  });

  const result = await runGmailReadonlyStagedLive({
    stagePath: args.stagePath,
    manifestPath: args.manifestPath,
    sourceAccount: sourceBinding.sourceAccount,
    client,
    logger,
    lookbackDays: args.lookbackDays,
    rebootstrapQueryContract: args.rebootstrapQueryContract,
  });

  const telemetry = combineProviderHttpTelemetry({
    provider: "gmail",
    providerHttp: providerTelemetry,
    oauthHttp: oauthTelemetry,
  });
  process.stdout.write(`${JSON.stringify({
    ...result,
    cliVersion: VERSION,
    connectionId,
    credentialInstanceBound: true,
    providerMailboxIdentityVerified: false,
    credentialSource: "local_env_file",
    providerHttpAttempts: telemetry.providerHttpAttempts,
    oauthHttpAttempts: telemetry.oauthHttpAttempts,
    totalHttpAttempts: telemetry.totalHttpAttempts,
    providerHttpLimitReached: telemetry.providerHttpLimitReached,
    oauthHttpLimitReached: telemetry.oauthHttpLimitReached,
    telemetryUrlsRecorded: false,
    telemetryHeadersRecorded: false,
    telemetryBodiesRecorded: false,
    telemetryCredentialsRecorded: false,
    telemetryProviderContentRecorded: false,
    secretValuesPrinted: false,
  })}\n`);} catch (error) {
  process.stderr.write(`${JSON.stringify({
    version: VERSION,
    status: "gmail_stage_live_failed",
    errorCode: safeErrorCode(error),
    providerContentReturnedToOperator: false,
    providerContentLogged: false,
    productionWorldStateWriteAuthorized: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
    queryContractRebootstrapApplied: false,
    providerHttpAttempts: providerTelemetry?.snapshot().httpAttempts ?? 0,
    oauthHttpAttempts: oauthTelemetry?.snapshot().httpAttempts ?? 0,
    telemetryUrlsRecorded: false,
    telemetryHeadersRecorded: false,
    telemetryBodiesRecorded: false,
    telemetryCredentialsRecorded: false,
    telemetryProviderContentRecorded: false,
    secretValuesPrinted: false,
  })}\n`);  process.exitCode = 1;
}

function parseArgs(args) {
  let stagePath = null;
  let manifestPath = null;
  let envFile = DEFAULT_ENV_PATH;
  let lookbackDays = 7;
  let rebootstrapQueryContract = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--stage" && stagePath === null) stagePath = args[++index] || null;
    else if (arg === "--manifest" && manifestPath === null) manifestPath = args[++index] || null;
    else if (arg === "--env") envFile = args[++index] || null;
    else if (arg === "--lookback-days") lookbackDays = Number(args[++index]);
    else if (arg === "--rebootstrap-query-contract" && rebootstrapQueryContract === false) rebootstrapQueryContract = true;
    else throw errorWithCode("Unknown or duplicate Gmail staged-live argument", "invalid_stage_argument");
  }
  if (!stagePath) throw errorWithCode("--stage is required", "invalid_stage_argument");
  if (!path.isAbsolute(stagePath) || stagePath.length > 4_096) {
    throw errorWithCode("--stage must be a bounded absolute path", "invalid_stage_path");
  }
  if (manifestPath !== null && (!path.isAbsolute(manifestPath) || manifestPath.length > 4_096)) {
    throw errorWithCode("--manifest must be a bounded absolute path", "invalid_stage_path");
  }
  if (!envFile) throw errorWithCode("--env must not be empty", "invalid_stage_argument");
  if (!Number.isInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 14) {
    throw errorWithCode("--lookback-days must be between 1 and 14", "invalid_stage_argument");
  }
  return { stagePath: path.resolve(stagePath), manifestPath, envFile, lookbackDays, rebootstrapQueryContract };
}

function errorWithCode(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function safeErrorCode(error) {
  const allowed = new Set([
    "authentication_required",
    "external_write_authorized",
    "gmail_checkpoint_contract_migration_required",
    "gmail_query_contract_changed",
    "gmail_receipt_identity_conflict",
    "gmail_receipt_limit_reached",
    "gmail_receipt_scope_contract_violation",
    "gmail_stage_evidence_invalid",
    "incomplete_scope",
    "invalid_connection_id",
    "invalid_credential_binding_material",
    "invalid_stage_argument",
    "invalid_stage_path",
    "network_error",
    "network_not_enabled",
    "non_gmail_digest_failed",
    "non_gmail_state_changed",
    "pagination_limit_reached",
    "permission_denied",
    "rate_limited",
    "response_too_large",
    "transport_response_too_large",
    "source_changed_after_preflight",
    "source_replay_mismatch",
    "source_world_state_changed",
    "stage_changed_after_preflight",
    "stage_manifest_invalid",
    "stage_manifest_path_mismatch",
    "stage_replay_mismatch",
    "unsafe_operation_mode",
  ]);
  return allowed.has(error?.code) ? error.code : "gmail_stage_live_error";
}
