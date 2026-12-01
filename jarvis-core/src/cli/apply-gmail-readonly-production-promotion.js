import path from "node:path";
import { assertGmailReadonlyPromotionOfflineBoundary } from "../academic/gmail-readonly-production-promotion-boundary.js";

const VERSION = "gmail-readonly-production-promotion-apply-v1";

try {
  assertGmailReadonlyPromotionOfflineBoundary(process.env);
  const args = parseArgs(process.argv.slice(2));
  if (!args.apply) {
    throw errorWithCode("Gmail production promotion requires explicit --apply", "promotion_apply_not_authorized");
  }
  const { executeGmailReadonlyProductionPromotion } = await import("../academic/gmail-readonly-production-promotion.js");
  const result = executeGmailReadonlyProductionPromotion({ promotionManifestPath: args.manifestPath });
  process.stdout.write(`${JSON.stringify({ ...result, cliVersion: VERSION })}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    version: VERSION,
    status: "promotion_apply_failed",
    errorCode: safeErrorCode(error),
    networkUsed: false,
    providerClientInstantiated: false,
    credentialsLoaded: false,
    providerContentRead: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  })}\n`);
  process.exitCode = 1;
}

function parseArgs(args) {
  let manifestPath = null;
  let apply = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--manifest" && manifestPath === null) manifestPath = boundedAbsolute(args[++index]);
    else if (arg === "--apply" && apply === false) apply = true;
    else throw errorWithCode("Unknown or duplicate Gmail promotion apply argument", "invalid_promotion_argument");
  }
  if (!manifestPath) throw errorWithCode("--manifest is required", "invalid_promotion_argument");
  return { manifestPath, apply };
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
    "backup_changed_after_promotion_preflight",
    "backup_replay_mismatch",
    "candidate_changed_after_promotion_preflight",
    "candidate_database_invalid",
    "candidate_not_promotable",
    "candidate_replay_mismatch",
    "external_write_authorized",
    "gmail_evidence_changed",
    "invalid_promotion_argument",
    "invalid_promotion_path",
    "network_not_disabled",
    "non_gmail_digest_failed",
    "non_gmail_state_changed",
    "production_replay_mismatch",
    "production_stage_digest_mismatch",
    "production_verification_failed",
    "promotion_apply_failed",
    "promotion_apply_not_authorized",
    "promotion_artifact_exists",
    "promotion_artifact_missing",
    "promotion_database_inspection_failed",
    "promotion_manifest_invalid",
    "promotion_rollback_failed",
    "provider_credentials_present",
    "rollback_digest_mismatch",
    "rollback_replay_mismatch",
    "source_changed_after_promotion_preflight",
    "source_replay_mismatch",
    "sqlite_sidecar_cleanup_failed",
    "sqlite_sidecar_inspection_failed",
    "sqlite_wal_frames_present",
    "stage_changed_after_promotion_preflight",
    "stage_database_invalid",
    "stage_not_promotable",
    "stage_not_verified",
    "stage_replay_mismatch",
    "unsafe_operation_mode",
  ]);
  return allowed.has(error?.code) ? error.code : "gmail_promotion_apply_error";
}
