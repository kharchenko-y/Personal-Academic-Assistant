import { buildLocalMorningShadowReadModel } from "../academic/morning-shadow-read-model.js";
import { renderAcademicMorningShadowText } from "../academic/morning-shadow-text.js";
import { ConfigurationError, loadConfig } from "../config.js";
import { resolveGoogleCalendarConnectionId } from "../connectors/google-calendar-runtime.js";
import { openStore } from "../store.js";

const ACCOUNT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

let store;
try {
  const config = loadConfig();
  if (config.operationMode !== "halt" || config.allowNetwork !== false) {
    throw new ConfigurationError("Cross-source Morning Shadow requires JARVIS_OPERATION_MODE=halt and JARVIS_ALLOW_NETWORK=false");
  }

  const { horizonDays, format, gmailAccount: requestedGmailAccount } = parseArgs(process.argv.slice(2));
  const moodleAccount = new URL(config.moodleBaseUrl).host;
  const candidateCalendarAccount = resolveGoogleCalendarConnectionId(process.env);
  const nowUnix = Math.floor(Date.now() / 1000);
  store = openStore(config.dbPath);
  const calendarAccount = hasCalendarWorldState(store, candidateCalendarAccount)
    ? candidateCalendarAccount
    : null;
  const manualAccount = hasManualWorldState(store, config.instanceId)
    ? config.instanceId
    : null;
  const gmailAccount = resolveRequestedGmailAccount(store, requestedGmailAccount);
  const model = buildLocalMorningShadowReadModel({
    store,
    moodleAccount,
    gmailAccount,
    calendarAccount,
    manualAccount,
    nowUnix,
    horizonDays,
  });

  if (format === "text") {
    process.stdout.write(renderAcademicMorningShadowText(model.morning));
  } else {
    process.stdout.write(`${JSON.stringify({
      instanceId: config.instanceId,
      operationMode: config.operationMode,
      networkUsed: false,
      externalWriteAuthorized: false,
      version: model.morning.version,
      readModelVersion: model.version,
      generatedAt: iso(model.generatedAtUnix),
      horizonDays,
      sources: {
        moodle: { account: moodleAccount, freshness: model.academic.freshness.workloadFreshness || model.academic.brief.freshness },
        gmail: model.gmail ? {
          account: gmailAccount,
          freshness: model.gmail.freshness.state,
          freshnessPolicyId: model.gmail.freshness.policyId,
          coverageClaim: model.gmail.coverageClaim,
          semanticContentAvailable: false,
          absenceClaimAllowed: false,
          teamsAbsenceClaimAllowed: false,
        } : null,
        calendar: model.calendar ? {
          account: calendarAccount,
          freshness: model.calendar.freshness.state,
          freshnessPolicyId: model.calendar.freshness.policyId,
          rolePolicyId: model.calendar.calendarRolePolicyId,
        } : null,
        manual: model.manual ? {
          account: manualAccount,
          status: model.manual.status,
        } : null,
      },
      health: {
        academic: model.morning.academicHealth,
        gmail: model.morning.sourceHealth?.gmail?.status || "not_connected",
        calendar: model.morning.calendarHealth,
        manual: model.morning.manualHealth,
        overall: model.morning.overallHealth,
      },
      sourceHealthVersion: model.morning.sourceHealthVersion,
      sourceHealth: model.morning.sourceHealth,
      summary: model.morning.summary,
      schedule: model.morning.schedule,
      referenceSchedule: model.morning.referenceSchedule,
      manualCommitments: model.morning.manualCommitments,
      crossSourceAcademic: model.morning.crossSourceAcademic,
      nextActions: model.morning.nextActions.map(formatAction),
      urgentItems: model.morning.urgentItems.map(formatAction),
      announcements: model.morning.announcements,
      sourceConflicts: model.morning.sourceConflicts,
      signals: model.morning.signals,
      calendarRoles: model.morning.calendarRoles,
      limitations: model.morning.limitations,
    }, null, 2)}\n`);
  }
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_cross_source_morning_shadow_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function hasCalendarWorldState(store, account) {
  const identities = [
    { sourceType: "google_calendar", sourceAccount: account, scope: "calendar_registry" },
    { sourceType: "google_calendar", sourceAccount: account, scope: "calendar_occurrences" },
  ];
  return identities.some((identity) => store.getProjectionScope(identity).status !== "uninitialized");
}

function hasGmailWorldState(store, account) {
  return store.getProjectionScope({
    sourceType: "gmail",
    sourceAccount: account,
    scope: "academic_mail_receipts",
  }).status !== "uninitialized";
}

function resolveRequestedGmailAccount(store, account) {
  if (account === null) return null;
  if (!hasGmailWorldState(store, account)) {
    const error = new ConfigurationError("Requested Gmail World State account is uninitialized; refusing to present it as connected");
    error.code = "gmail_world_state_uninitialized";
    throw error;
  }
  return account;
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
  let format = "json";
  let gmailAccount = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--text") {
      format = "text";
      continue;
    }
    if (arg === "--json") {
      format = "json";
      continue;
    }
    if (arg === "--gmail-account") {
      if (gmailAccount !== null) throw new RangeError("--gmail-account may be specified only once");
      const value = args[++index];
      if (typeof value !== "string" || !ACCOUNT.test(value)) {
        throw new RangeError("--gmail-account requires a bounded source account identifier");
      }
      gmailAccount = value;
      continue;
    }
    const parsed = Number(arg);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) {
      throw new RangeError("Morning Shadow horizon must be an integer between 1 and 90 days; flags are --text, --json, and --gmail-account <id>");
    }
    horizonDays = parsed;
  }
  return { horizonDays, format, gmailAccount };
}

function formatAction(item) {
  return {
    ...item,
    timestamp: iso(item.timestampUnix),
    opens: iso(item.opensUnix),
    effectiveDeadline: iso(item.effectiveDeadlineUnix),
  };
}

function iso(unix) {
  return Number.isInteger(unix) && unix > 0 ? new Date(unix * 1000).toISOString() : null;
}
