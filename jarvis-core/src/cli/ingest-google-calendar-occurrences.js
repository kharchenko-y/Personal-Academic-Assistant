import { createGoogleCalendarOccurrencesAdapter } from "../adapters/google-calendar-occurrences.js";
import { loadConfig, ConfigurationError } from "../config.js";
import {
  createGoogleCalendarClientFromEnv,
  googleCalendarSecretValues,
  resolveGoogleCalendarConnectionId,
} from "../connectors/google-calendar-runtime.js";
import { runIngestion } from "../ingest.js";
import { createLogger } from "../logger.js";
import { openStore } from "../store.js";

const REGISTRY_SCOPE = "calendar_registry";
const OCCURRENCE_SCOPE = "calendar_occurrences";

let store;
try {
  const config = loadConfig();
  const connectionId = resolveGoogleCalendarConnectionId(process.env);
  const logger = createLogger({ level: config.logLevel, secrets: googleCalendarSecretValues(process.env) });
  store = openStore(config.dbPath);

  if (config.operationMode === "halt") {
    const result = await runIngestion({
      store,
      config,
      logger,
      scope: OCCURRENCE_SCOPE,
      adapter: stoppedAdapter(connectionId),
      triggerName: "cli",
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    if (!config.allowNetwork) throw new ConfigurationError("Google Calendar reads require JARVIS_ALLOW_NETWORK=true");
    const registryIdentity = {
      sourceType: "google_calendar",
      sourceAccount: connectionId,
      scope: REGISTRY_SCOPE,
    };
    const registryProjection = store.getProjectionScope(registryIdentity);
    if (registryProjection.status !== "verified") {
      throw new ConfigurationError("Calendar occurrence refresh requires a verified calendar_registry projection");
    }
    const calendars = store.getCurrentEntities({ ...registryIdentity, entityType: "calendar_source" })
      .map((entity) => entity.payload);
    if (calendars.length > 10) {
      throw new ConfigurationError("Calendar occurrence refresh requires explicit selection when more than 10 visible calendars exist");
    }

    const client = createGoogleCalendarClientFromEnv(process.env);
    const adapter = createGoogleCalendarOccurrencesAdapter({
      client,
      account: connectionId,
      calendars,
      horizonDays: parseHorizon(process.argv.slice(2)),
    });
    const result = await runIngestion({
      store,
      config,
      logger,
      scope: OCCURRENCE_SCOPE,
      adapter,
      triggerName: "cli",
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_google_calendar_occurrences_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function parseHorizon(args) {
  if (args.length === 0) return 14;
  if (args.length > 1) throw new RangeError("Calendar occurrence ingestion accepts at most one horizon argument");
  const parsed = Number(args[0]);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) {
    throw new RangeError("Calendar occurrence horizon must be an integer between 1 and 90 days");
  }
  return parsed;
}

function stoppedAdapter(connectionId) {
  return Object.freeze({
    sourceType: "google_calendar",
    sourceAccount: connectionId,
    readOnly: true,
    read: async () => { throw new Error("halt mode must never call a connector"); },
  });
}
