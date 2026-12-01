import { DatabaseSync } from "node:sqlite";
import {
  assertGoogleCalendarStageVerificationBoundary,
  verifyGoogleCalendarStageAfterExecution,
} from "../academic/google-calendar-stage.js";

const VERSION = "google-calendar-stage-verifier-v1";

try {
  assertGoogleCalendarStageVerificationBoundary(process.env);
  const args = parseArgs(process.argv.slice(2));
  const account = args.account || discoverAccount(args.stagePath);
  const result = verifyGoogleCalendarStageAfterExecution({
    stagePath: args.stagePath,
    manifestPath: args.manifestPath,
    account,
  });
  process.stdout.write(`${JSON.stringify({ ...result, version: VERSION, sourceAccount: account })}\n`);
  if (result.status !== "verified_stage_evidence") process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    version: VERSION,
    status: "stage_verification_failed",
    errorCode: safeErrorCode(error),
    networkUsed: false,
    providerClientInstantiated: false,
    credentialsLoaded: false,
    externalWriteAuthorized: false,
    calendarWriteAuthorized: false,
    productionWorldStateWriteAuthorized: false,
    stagePromotionAuthorized: false,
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
    else throw Object.assign(new Error("Unknown or duplicate Calendar verifier argument"), { code: "invalid_stage_argument" });
  }
  if (!stagePath) throw Object.assign(new Error("--stage is required"), { code: "invalid_stage_argument" });
  if (account && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(account)) {
    throw Object.assign(new Error("--account is invalid"), { code: "invalid_account_id" });
  }
  return { stagePath, manifestPath, account };
}

function discoverAccount(stagePath) {
  let db;
  try {
    db = new DatabaseSync(stagePath, { readOnly: true, timeout: 5_000 });
    db.exec("PRAGMA query_only = ON");
    const rows = db.prepare(`
      SELECT DISTINCT source_account
      FROM projection_scope
      WHERE source_type = 'google_calendar'
        AND scope IN ('calendar_registry', 'calendar_occurrences')
      ORDER BY source_account
    `).all();
    if (rows.length !== 1 || typeof rows[0].source_account !== "string") {
      throw Object.assign(new Error("Calendar stage account cannot be uniquely determined"), { code: "calendar_account_ambiguous" });
    }
    return rows[0].source_account;
  } catch (error) {
    if (error?.code === "calendar_account_ambiguous") throw error;
    throw Object.assign(new Error("Could not inspect Calendar stage account"), { code: "stage_inspection_failed" });
  } finally {
    db?.close();
  }
}

function safeErrorCode(error) {
  const allowed = new Set([
    "active_ingestion_locks",
    "calendar_account_ambiguous",
    "database_integrity_failed",
    "external_write_authorized",
    "invalid_account_id",
    "invalid_stage_argument",
    "invalid_stage_path",
    "network_not_disabled",
    "provider_credentials_present",
    "source_replay_mismatch",
    "source_world_state_changed",
    "stage_inspection_failed",
    "stage_manifest_invalid",
    "stage_manifest_path_mismatch",
    "stage_path_collision",
    "stage_replay_mismatch",
    "unsafe_operation_mode",
  ]);
  return allowed.has(error?.code) ? error.code : "calendar_stage_verifier_error";
}
