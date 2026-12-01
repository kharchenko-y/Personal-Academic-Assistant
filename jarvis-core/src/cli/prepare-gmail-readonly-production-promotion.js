import path from "node:path";
import { assertGmailReadonlyPromotionOfflineBoundary } from "../academic/gmail-readonly-production-promotion-boundary.js";

const VERSION = "gmail-readonly-production-promotion-preflight-v1";

try {
  assertGmailReadonlyPromotionOfflineBoundary(process.env);
  const args = parseArgs(process.argv.slice(2));
  const [promotion, stage] = await Promise.all([
    import("../academic/gmail-readonly-production-promotion.js"),
    import("../academic/gmail-readonly-stage.js"),
  ]);
  const account = args.account || stage.discoverGmailStageAccount({ stagePath: args.stagePath });
  const result = await promotion.prepareGmailReadonlyProductionPromotion({
    sourcePath: args.sourcePath,
    stagePath: args.stagePath,
    stageManifestPath: args.stageManifestPath,
    backupPath: args.backupPath,
    candidatePath: args.candidatePath,
    promotionManifestPath: args.promotionManifestPath,
    account,
  });
  process.stdout.write(`${JSON.stringify({ ...result, cliVersion: VERSION })}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    version: VERSION,
    status: "promotion_preflight_failed",
    errorCode: safeErrorCode(error),
    networkUsed: false,
    providerClientInstantiated: false,
    credentialsLoaded: false,
    providerContentRead: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    productionWorldStateMutated: false,
    promotionApplyAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  })}\n`);
  process.exitCode = 1;
}

function parseArgs(args) {
  const out = {
    sourcePath: null,
    stagePath: null,
    stageManifestPath: null,
    backupPath: null,
    candidatePath: null,
    promotionManifestPath: null,
    account: null,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--source" && out.sourcePath === null) out.sourcePath = boundedAbsolute(args[++index]);
    else if (arg === "--stage" && out.stagePath === null) out.stagePath = boundedAbsolute(args[++index]);
    else if (arg === "--stage-manifest" && out.stageManifestPath === null) out.stageManifestPath = boundedAbsolute(args[++index]);
    else if (arg === "--backup" && out.backupPath === null) out.backupPath = boundedAbsolute(args[++index]);
    else if (arg === "--candidate" && out.candidatePath === null) out.candidatePath = boundedAbsolute(args[++index]);
    else if (arg === "--manifest" && out.promotionManifestPath === null) out.promotionManifestPath = boundedAbsolute(args[++index]);
    else if (arg === "--account" && out.account === null) out.account = args[++index] || null;
    else throw errorWithCode("Unknown or duplicate Gmail promotion argument", "invalid_promotion_argument");
  }
  if (!out.sourcePath || !out.stagePath || !out.backupPath || !out.candidatePath) {
    throw errorWithCode("--source, --stage, --backup and --candidate are required", "invalid_promotion_argument");
  }
  return out;
}

function boundedAbsolute(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 4_096 || !path.isAbsolute(value)) {
    throw errorWithCode("Promotion path must be a bounded absolute path", "invalid_promotion_path");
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
    "active_ingestion_locks",
    "backup_replay_mismatch",
    "backup_source_digest_mismatch",
    "candidate_database_invalid",
    "candidate_gmail_evidence_mismatch",
    "candidate_not_promotable",
    "candidate_replay_mismatch",
    "candidate_stage_digest_mismatch",
    "external_write_authorized",
    "gmail_stage_account_ambiguous",
    "gmail_stage_account_discovery_failed",
    "invalid_account_id",
    "invalid_promotion_argument",
    "invalid_promotion_path",
    "invalid_promotion_time",
    "network_not_disabled",
    "non_gmail_digest_failed",
    "non_gmail_state_changed",
    "promotion_artifact_exists",
    "promotion_database_inspection_failed",
    "promotion_manifest_write_failed",
    "promotion_path_collision",
    "provider_credentials_present",
    "source_changed_after_stage_preflight",
    "source_replay_mismatch",
    "sqlite_sidecar_inspection_failed",
    "sqlite_wal_frames_present",
    "stage_binding_mismatch",
    "stage_database_invalid",
    "stage_manifest_invalid",
    "stage_not_promotable",
    "stage_not_verified",
    "stage_replay_mismatch",
    "stage_verification_digest_mismatch",
    "unsafe_operation_mode",
  ]);
  return allowed.has(error?.code) ? error.code : "gmail_promotion_preflight_error";
}
