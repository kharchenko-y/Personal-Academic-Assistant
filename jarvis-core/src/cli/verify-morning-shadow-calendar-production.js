import { assertMorningShadowCalendarOfflineBoundary, verifyMorningShadowCalendarProductionIntegration } from "../academic/morning-shadow-calendar-production-verifier.js";
import { ConfigurationError, loadConfig } from "../config.js";
import { resolveGoogleCalendarConnectionId } from "../connectors/google-calendar-runtime.js";
import { openStore } from "../store.js";

const VERSION = "morning-shadow-calendar-production-verifier-cli-v1";

let store;
try {
  assertMorningShadowCalendarOfflineBoundary(process.env);
  const config = loadConfig();
  const { horizonDays } = parseArgs(process.argv.slice(2));
  const moodleAccount = new URL(config.moodleBaseUrl).host;
  const calendarAccount = resolveGoogleCalendarConnectionId(process.env);
  const nowUnix = Math.floor(Date.now() / 1000);

  store = openStore(config.dbPath);
  const manualAccount = hasManualWorldState(store, config.instanceId) ? config.instanceId : null;
  const result = verifyMorningShadowCalendarProductionIntegration({
    store,
    moodleAccount,
    calendarAccount,
    manualAccount,
    nowUnix,
    horizonDays,
  });

  process.stdout.write(`${JSON.stringify({
    ...result,
    cliVersion: VERSION,
  })}\n`);
  if (result.status !== "verified_calendar_morning_shadow_integration") process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    version: VERSION,
    status: "calendar_morning_shadow_verification_failed",
    errorCode: safeErrorCode(error),
    providerReadPerformed: false,
    networkUsed: false,
    providerClientInstantiated: false,
    credentialsLoaded: false,
    providerContentReturnedToOperator: false,
    providerContentLogged: false,
    productionWorldStateMutated: false,
    externalWriteAuthorized: false,
    calendarWriteAuthorized: false,
    absenceClaimAllowed: false,
    scheduleAbsenceClaimAllowed: false,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function hasManualWorldState(store, account) {
  return store.getProjectionScope({
    sourceType: "manual_academic",
    sourceAccount: account,
    scope: "manual_commitments",
  }).status !== "uninitialized";
}

function parseArgs(args) {
  let horizonDays = 14;
  for (const arg of args) {
    const parsed = Number(arg);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) {
      throw new RangeError("Morning Shadow Calendar verifier horizon must be an integer between 1 and 90 days");
    }
    horizonDays = parsed;
  }
  return { horizonDays };
}

function safeErrorCode(error) {
  if (error instanceof ConfigurationError) return "configuration_error";
  const allowed = new Set([
    "calendar_busy_time_semantics_mismatch",
    "calendar_world_state_unavailable",
    "calendar_world_state_uninitialized",
    "external_write_flag_present",
    "morning_shadow_calendar_contract_mismatch",
    "network_not_disabled",
    "provider_credentials_present",
    "unsafe_operation_mode",
  ]);
  return allowed.has(error?.code) ? error.code : "calendar_morning_shadow_verifier_error";
}
