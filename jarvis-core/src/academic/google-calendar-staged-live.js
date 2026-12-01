import { createGoogleCalendarListAdapter } from "../adapters/google-calendar-list.js";
import { createGoogleCalendarOccurrencesAdapter } from "../adapters/google-calendar-occurrences.js";
import { runIngestion } from "../ingest.js";
import { openStore } from "../store.js";
import {
  verifyGoogleCalendarStageAfterExecution,
  verifyGoogleCalendarStagePreExecution,
} from "./google-calendar-stage.js";

const READABLE_EVENT_ROLES = new Set(["reader", "writer", "owner"]);

export async function runGoogleCalendarStagedLiveIngestion({
  stagePath,
  manifestPath = null,
  client,
  account,
  logger,
  now = Date.now,
  horizonDays = 14,
  lookbackSeconds = 86_400,
  pageSize = 100,
} = {}) {
  if (!client || typeof client.listCalendars !== "function" || typeof client.listOccurrences !== "function") {
    throw new TypeError("Google Calendar read client is required");
  }
  if (!logger || typeof logger.info !== "function" || typeof logger.warn !== "function" || typeof logger.error !== "function") {
    throw new TypeError("Jarvis logger is required");
  }
  if (typeof account !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(account)) {
    throw new TypeError("Google Calendar account identifier is invalid");
  }
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 30) throw new RangeError("horizonDays must be between 1 and 30");
  if (!Number.isInteger(lookbackSeconds) || lookbackSeconds < 0 || lookbackSeconds > 3 * 86_400) throw new RangeError("lookbackSeconds must be between 0 and 3 days");
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 250) throw new RangeError("pageSize must be between 1 and 250");

  verifyGoogleCalendarStagePreExecution({ stagePath, manifestPath });

  const config = Object.freeze({ operationMode: "read_only", allowNetwork: true });
  let store = openStore(stagePath);
  try {
    const registryAdapter = createGoogleCalendarListAdapter({ client, account, includeHidden: false, maxCalendars: 10, now });
    const registryResult = await runIngestion({
      store,
      adapter: registryAdapter,
      config,
      logger,
      scope: "calendar_registry",
      triggerName: "calendar_stage_live",
      now: () => new Date(now()),
    });
    if (registryResult.status !== "verified") throw new Error("Calendar registry stage ingestion did not verify");

    const projection = store.getProjectionScope({ sourceType: "google_calendar", sourceAccount: account, scope: "calendar_registry" });
    if (projection.status !== "verified") throw new Error("Calendar registry projection is not verified in stage");

    const calendars = store.getCurrentEntities({
      sourceType: "google_calendar",
      sourceAccount: account,
      scope: "calendar_registry",
      entityType: "calendar_source",
    }).map((entity) => entity.payload)
      .filter((calendar) => READABLE_EVENT_ROLES.has(calendar.accessRole));

    if (calendars.length < 1) {
      const error = new Error("No event-readable calendars are available in stage");
      error.code = "no_eligible_calendars";
      throw error;
    }
    if (calendars.length > 10) {
      const error = new Error("Calendar stage exceeds event-readable calendar bound");
      error.code = "calendar_scope_limit_exceeded";
      throw error;
    }

    const occurrenceAdapter = createGoogleCalendarOccurrencesAdapter({
      client,
      account,
      calendars,
      now,
      horizonDays,
      lookbackSeconds,
      concurrency: 2,
      pageSize,
    });
    const occurrenceResult = await runIngestion({
      store,
      adapter: occurrenceAdapter,
      config,
      logger,
      scope: "calendar_occurrences",
      triggerName: "calendar_stage_live",
      now: () => new Date(now()),
    });
    if (occurrenceResult.status !== "verified") throw new Error("Calendar occurrence stage ingestion did not verify");
  } finally {
    store.close();
    store = null;
  }

  const verified = verifyGoogleCalendarStageAfterExecution({ stagePath, manifestPath, account });
  if (verified.status !== "verified_stage_evidence") {
    const error = new Error("Calendar staged World State verification failed");
    error.code = "stage_verification_failed";
    error.verification = verified;
    throw error;
  }

  return Object.freeze({
    version: "google-calendar-staged-live-v1",
    status: "verified_stage_evidence",
    account,
    horizonDays,
    lookbackSeconds,
    pageSize,
    maxPagesPerRead: 1,
    registryCount: verified.registryCount,
    occurrenceCount: verified.occurrenceCount,
    sourceWorldStateUnchanged: verified.sourceWorldStateUnchanged,
    stageReplayMatched: verified.stageReplayMatched,
    databaseIntegrity: verified.databaseIntegrity,
    activeLocks: verified.activeLocks,
    providerContentPersistedToStage: true,
    providerContentPersistedToProduction: false,
    providerContentReturnedToOperator: false,
    providerContentLogged: false,
    contentTrust: "untrusted",
    instructionAuthority: "none",
    absenceClaimAllowed: false,
    scheduleAbsenceClaimAllowed: false,
    externalWriteAuthorized: false,
    calendarWriteAuthorized: false,
    productionWorldStateWriteAuthorized: false,
    stagePromotionAuthorized: false,
  });
}
