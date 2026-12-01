import {
  assertGoogleCalendarPromotionOfflineBoundary,
  prepareGoogleCalendarProductionPromotion,
} from "../academic/google-calendar-production-promotion.js";

const VERSION = "google-calendar-production-promotion-preflight-v1";

try {
  assertGoogleCalendarPromotionOfflineBoundary(process.env);
  const args = parseArgs(process.argv.slice(2));
  const result = await prepareGoogleCalendarProductionPromotion(args);
  process.stdout.write(`${JSON.stringify({ ...result, version: VERSION })}\n`);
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
    calendarWriteAuthorized: false,
    productionWorldStateMutated: false,
    promotionApplyAuthorized: false,
  })}\n`);
  process.exitCode = 1;
}

function parseArgs(args) {
  const parsed = {
    sourcePath: null,
    stagePath: null,
    stageManifestPath: null,
    backupPath: null,
    candidatePath: null,
    promotionManifestPath: null,
    account: "default",
  };
  const mapping = new Map([
    ["--source", "sourcePath"],
    ["--stage", "stagePath"],
    ["--stage-manifest", "stageManifestPath"],
    ["--backup", "backupPath"],
    ["--candidate", "candidatePath"],
    ["--manifest", "promotionManifestPath"],
    ["--account", "account"],
  ]);
  const seen = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const key = mapping.get(arg);
    if (!key || seen.has(key)) throw Object.assign(new Error("Unknown or duplicate promotion argument"), { code: "invalid_promotion_argument" });
    seen.add(key);
    parsed[key] = args[++index] || null;
  }
  for (const key of ["sourcePath", "stagePath", "backupPath", "candidatePath"]) {
    if (!parsed[key]) throw Object.assign(new Error("Required promotion path is missing"), { code: "invalid_promotion_argument" });
  }
  if (!parsed.account) throw Object.assign(new Error("Promotion account must not be empty"), { code: "invalid_promotion_argument" });
  return parsed;
}

function safeErrorCode(error) {
  const allowed = new Set([
    "backup_replay_mismatch",
    "backup_source_digest_mismatch",
    "candidate_replay_mismatch",
    "candidate_stage_digest_mismatch",
    "external_write_authorized",
    "invalid_account_id",
    "invalid_promotion_argument",
    "invalid_promotion_path",
    "invalid_promotion_time",
    "network_not_disabled",
    "non_calendar_digest_failed",
    "non_calendar_state_changed",
    "promotion_artifact_exists",
    "promotion_manifest_write_failed",
    "promotion_path_collision",
    "provider_credentials_present",
    "source_replay_mismatch",
    "sqlite_sidecar_inspection_failed",
    "sqlite_wal_frames_present",
    "stage_binding_mismatch",
    "stage_manifest_invalid",
    "stage_not_verified",
    "stage_replay_mismatch",
    "unsafe_operation_mode",
  ]);
  return allowed.has(error?.code) ? error.code : "calendar_promotion_preflight_error";
}
