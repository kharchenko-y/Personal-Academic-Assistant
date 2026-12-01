import { assertMorningShadowGmailProductionOfflineBoundary } from "../academic/morning-shadow-gmail-production-boundary.js";
import { ConfigurationError, loadConfig } from "../config.js";

const VERSION = "morning-shadow-gmail-production-verifier-cli-v1";
const ACCOUNT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

try {
  assertMorningShadowGmailProductionOfflineBoundary(process.env);
  const { gmailAccount, horizonDays } = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const moodleAccount = new URL(config.moodleBaseUrl).host;
  const nowUnix = Math.floor(Date.now() / 1000);

  const { verifyMorningShadowGmailProductionIntegration } = await import(
    "../academic/morning-shadow-gmail-production-verifier.js"
  );
  const result = verifyMorningShadowGmailProductionIntegration({
    dbPath: config.dbPath,
    moodleAccount,
    gmailAccount,
    nowUnix,
    horizonDays,
  });

  process.stdout.write(`${JSON.stringify({ ...result, cliVersion: VERSION })}\n`);
  if (result.status !== "verified_gmail_morning_shadow_health_integration") process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    version: VERSION,
    status: "gmail_morning_shadow_verification_failed",
    errorCode: safeErrorCode(error),
    providerReadPerformed: false,
    networkUsed: false,
    providerClientInstantiated: false,
    credentialsLoaded: false,
    providerContentReturnedToOperator: false,
    providerContentLogged: false,
    productionWorldStateMutated: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  })}\n`);
  process.exitCode = 1;
}

function parseArgs(args) {
  let gmailAccount = null;
  let horizonDays = 14;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--gmail-account" && gmailAccount === null) {
      gmailAccount = args[++index] || null;
    } else if (arg === "--horizon-days") {
      const value = Number(args[++index]);
      if (!Number.isInteger(value) || value < 1 || value > 90) {
        throw errorWithCode("Gmail Morning Shadow horizon is invalid", "invalid_horizon_days");
      }
      horizonDays = value;
    } else {
      throw errorWithCode("Unknown or duplicate Gmail Morning Shadow verifier argument", "invalid_verifier_argument");
    }
  }
  if (typeof gmailAccount !== "string" || !ACCOUNT.test(gmailAccount)) {
    throw errorWithCode("--gmail-account is required and must be bounded", "invalid_gmail_account");
  }
  return { gmailAccount, horizonDays };
}

function errorWithCode(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function safeErrorCode(error) {
  if (error instanceof ConfigurationError) return "configuration_error";
  const allowed = new Set([
    "database_json_invalid",
    "database_not_found",
    "database_read_failed",
    "database_schema_invalid",
    "external_write_flag_present",
    "gmail_authority_boundary_mismatch",
    "gmail_durable_contract_mismatch",
    "gmail_morning_shadow_unavailable",
    "gmail_semantic_surface_changed",
    "gmail_world_state_not_promotable",
    "invalid_database_path",
    "invalid_gmail_account",
    "invalid_horizon_days",
    "invalid_verifier_argument",
    "morning_shadow_model_unavailable",
    "network_not_disabled",
    "production_world_state_not_readable",
    "provider_credentials_present",
    "unsafe_operation_mode",
    "world_state_changed_during_verification",
  ]);
  return allowed.has(error?.code) ? error.code : "gmail_morning_shadow_verifier_error";
}
