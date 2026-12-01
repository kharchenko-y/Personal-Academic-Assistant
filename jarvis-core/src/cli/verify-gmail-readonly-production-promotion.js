import path from "node:path";
import { assertGmailReadonlyPromotionOfflineBoundary } from "../academic/gmail-readonly-production-promotion-boundary.js";

const VERSION = "gmail-readonly-production-promotion-verifier-v1";

try {
  assertGmailReadonlyPromotionOfflineBoundary(process.env);
  const args = parseArgs(process.argv.slice(2));
  const { verifyGmailReadonlyProductionPromotion } = await import("../academic/gmail-readonly-production-promotion.js");
  const result = verifyGmailReadonlyProductionPromotion({ promotionManifestPath: args.manifestPath });
  process.stdout.write(`${JSON.stringify({ ...result, cliVersion: VERSION })}\n`);
  if (result.status !== "verified_production_gmail_state") process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    version: VERSION,
    status: "promotion_verification_failed",
    errorCode: safeErrorCode(error),
    networkUsed: false,
    providerClientInstantiated: false,
    credentialsLoaded: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  })}\n`);
  process.exitCode = 1;
}

function parseArgs(args) {
  let manifestPath = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--manifest" && manifestPath === null) manifestPath = boundedAbsolute(args[++index]);
    else throw errorWithCode("Unknown or duplicate Gmail promotion verifier argument", "invalid_promotion_argument");
  }
  if (!manifestPath) throw errorWithCode("--manifest is required", "invalid_promotion_argument");
  return { manifestPath };
}

function boundedAbsolute(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 4_096 || !path.isAbsolute(value)) {
    throw errorWithCode("Promotion manifest must be a bounded absolute path", "invalid_promotion_path");
  }
  return path.resolve(value);
}

function errorWithCode(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function safeErrorCode(error) {
  const allowed = new Set([
    "external_write_authorized",
    "invalid_promotion_argument",
    "invalid_promotion_path",
    "network_not_disabled",
    "non_gmail_digest_failed",
    "production_replay_mismatch",
    "production_stage_digest_mismatch",
    "promotion_artifact_missing",
    "promotion_database_inspection_failed",
    "promotion_manifest_invalid",
    "provider_credentials_present",
    "source_replay_mismatch",
    "unsafe_operation_mode",
  ]);
  return allowed.has(error?.code) ? error.code : "gmail_promotion_verifier_error";
}
