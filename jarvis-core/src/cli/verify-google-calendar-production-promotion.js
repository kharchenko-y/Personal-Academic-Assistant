import {
  assertGoogleCalendarPromotionOfflineBoundary,
  verifyGoogleCalendarProductionPromotion,
} from "../academic/google-calendar-production-promotion.js";

const VERSION = "google-calendar-production-promotion-verifier-v1";

try {
  assertGoogleCalendarPromotionOfflineBoundary(process.env);
  const args = parseArgs(process.argv.slice(2));
  const result = verifyGoogleCalendarProductionPromotion({ promotionManifestPath: args.manifestPath });
  process.stdout.write(`${JSON.stringify({ ...result, version: VERSION })}\n`);
  if (result.status !== "verified_production_calendar_state") process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    version: VERSION,
    status: "promotion_verification_failed",
    errorCode: safeErrorCode(error),
    networkUsed: false,
    providerClientInstantiated: false,
    credentialsLoaded: false,
    externalWriteAuthorized: false,
    calendarWriteAuthorized: false,
  })}\n`);
  process.exitCode = 1;
}

function parseArgs(args) {
  let manifestPath = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--manifest" && manifestPath === null) manifestPath = args[++index] || null;
    else throw Object.assign(new Error("Unknown or duplicate promotion verifier argument"), { code: "invalid_promotion_argument" });
  }
  if (!manifestPath) throw Object.assign(new Error("--manifest is required"), { code: "invalid_promotion_argument" });
  return { manifestPath };
}

function safeErrorCode(error) {
  const allowed = new Set([
    "active_ingestion_locks",
    "calendar_entity_type_invalid",
    "external_write_authorized",
    "invalid_promotion_argument",
    "invalid_promotion_path",
    "network_not_disabled",
    "non_calendar_digest_failed",
    "production_inspection_failed",
    "production_replay_mismatch",
    "production_stage_digest_mismatch",
    "promotion_manifest_invalid",
    "provider_credentials_present",
    "unsafe_operation_mode",
  ]);
  return allowed.has(error?.code) ? error.code : "calendar_promotion_verifier_error";
}
