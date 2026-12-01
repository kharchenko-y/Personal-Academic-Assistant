import {
  assertGoogleCalendarPromotionOfflineBoundary,
  executeGoogleCalendarProductionPromotion,
} from "../academic/google-calendar-production-promotion.js";

const VERSION = "google-calendar-production-promotion-apply-v1";

try {
  assertGoogleCalendarPromotionOfflineBoundary(process.env);
  const args = parseArgs(process.argv.slice(2));
  if (!args.apply) throw Object.assign(new Error("Calendar production promotion requires explicit --apply"), { code: "promotion_apply_not_authorized" });
  const result = executeGoogleCalendarProductionPromotion({ promotionManifestPath: args.manifestPath });
  process.stdout.write(`${JSON.stringify({ ...result, version: VERSION })}\n`);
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
    calendarWriteAuthorized: false,
  })}\n`);
  process.exitCode = 1;
}

function parseArgs(args) {
  let manifestPath = null;
  let apply = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--manifest" && manifestPath === null) manifestPath = args[++index] || null;
    else if (arg === "--apply" && apply === false) apply = true;
    else throw Object.assign(new Error("Unknown or duplicate promotion apply argument"), { code: "invalid_promotion_argument" });
  }
  if (!manifestPath) throw Object.assign(new Error("--manifest is required"), { code: "invalid_promotion_argument" });
  return { manifestPath, apply };
}

function safeErrorCode(error) {
  const allowed = new Set([
    "active_ingestion_locks",
    "backup_changed_after_promotion_preflight",
    "backup_replay_mismatch",
    "calendar_entity_type_invalid",
    "candidate_changed_after_promotion_preflight",
    "candidate_replay_mismatch",
    "external_write_authorized",
    "invalid_promotion_argument",
    "invalid_promotion_path",
    "network_not_disabled",
    "non_calendar_digest_failed",
    "non_calendar_state_changed",
    "production_inspection_failed",
    "production_replay_mismatch",
    "production_stage_digest_mismatch",
    "production_verification_failed",
    "promotion_apply_failed",
    "promotion_apply_not_authorized",
    "promotion_artifact_exists",
    "promotion_artifact_missing",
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
    "stage_replay_mismatch",
    "unsafe_operation_mode",
  ]);
  return allowed.has(error?.code) ? error.code : "calendar_promotion_apply_error";
}
