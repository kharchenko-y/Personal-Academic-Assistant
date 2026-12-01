import path from "node:path";
import { assertGmailReadonlyStageVerificationBoundary } from "../academic/gmail-readonly-stage-boundary.js";

const VERSION = "gmail-readonly-stage-verifier-cli-v1";

try {
  assertGmailReadonlyStageVerificationBoundary(process.env);
  const args = parseArgs(process.argv.slice(2));
  const {
    discoverGmailStageAccount,
    verifyGmailReadonlyStageAfterExecution,
  } = await import("../academic/gmail-readonly-stage.js");
  const account = args.account || discoverGmailStageAccount({ stagePath: args.stagePath });
  const result = verifyGmailReadonlyStageAfterExecution({
    stagePath: args.stagePath,
    manifestPath: args.manifestPath,
    account,
  });
  process.stdout.write(`${JSON.stringify({ ...result, cliVersion: VERSION, sourceAccount: account })}\n`);
  if (result.status !== "verified_stage_evidence") process.exitCode = 2;
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    version: VERSION,
    status: "invalid_stage_evidence",
    errorCode: safeErrorCode(error),
    networkUsed: false,
    providerClientInstantiated: false,
    credentialsLoaded: false,
    providerContentReturnedToOperator: false,
    providerContentLogged: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    productionWorldStateWriteAuthorized: false,
    stagePromotionAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  })}\n`);
  process.exitCode = 1;
}

function parseArgs(args) {
  let stagePath = null;
  let manifestPath = null;
  let account = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--stage" && stagePath === null) stagePath = args[++index] || null;
    else if (arg === "--manifest" && manifestPath === null) manifestPath = args[++index] || null;
    else if (arg === "--account" && account === null) account = args[++index] || null;
    else throw errorWithCode("Unknown or duplicate Gmail stage verifier argument", "invalid_verifier_argument");
  }
  if (!stagePath || !path.isAbsolute(stagePath) || stagePath.length > 4_096) {
    throw errorWithCode("--stage must be a bounded absolute path", "invalid_stage_path");
  }
  if (manifestPath !== null && (!path.isAbsolute(manifestPath) || manifestPath.length > 4_096)) {
    throw errorWithCode("--manifest must be a bounded absolute path", "invalid_stage_path");
  }
  return { stagePath: path.resolve(stagePath), manifestPath, account };
}

function errorWithCode(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function safeErrorCode(error) {
  const allowed = new Set([
    "active_ingestion_locks",
    "database_integrity_failed",
    "database_schema_invalid",
    "external_write_authorized",
    "gmail_scope_not_promotable",
    "gmail_stage_account_ambiguous",
    "gmail_stage_account_discovery_failed",
    "invalid_account_id",
    "invalid_stage_path",
    "invalid_verifier_argument",
    "network_not_disabled",
    "non_gmail_digest_failed",
    "non_gmail_state_changed",
    "provider_credentials_present",
    "source_replay_mismatch",
    "source_world_state_changed",
    "stage_inspection_failed",
    "stage_manifest_invalid",
    "stage_manifest_path_mismatch",
    "stage_replay_mismatch",
    "unsafe_operation_mode",
  ]);
  return allowed.has(error?.code) ? error.code : "gmail_stage_verifier_error";
}
