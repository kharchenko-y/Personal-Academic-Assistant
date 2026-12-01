import { createGoogleCalendarListAdapter } from "../adapters/google-calendar-list.js";
import { loadConfig, ConfigurationError } from "../config.js";
import {
  createGoogleCalendarClientFromEnv,
  googleCalendarSecretValues,
  resolveGoogleCalendarConnectionId,
} from "../connectors/google-calendar-runtime.js";
import { runIngestion } from "../ingest.js";
import { createLogger } from "../logger.js";
import { openStore } from "../store.js";

const SCOPE = "calendar_registry";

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
      scope: SCOPE,
      adapter: stoppedAdapter(connectionId),
      triggerName: "cli",
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    if (!config.allowNetwork) throw new ConfigurationError("Google Calendar reads require JARVIS_ALLOW_NETWORK=true");
    const client = createGoogleCalendarClientFromEnv(process.env);
    const adapter = createGoogleCalendarListAdapter({ client, account: connectionId });
    const result = await runIngestion({
      store,
      config,
      logger,
      scope: SCOPE,
      adapter,
      triggerName: "cli",
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_google_calendar_registry_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function stoppedAdapter(connectionId) {
  return Object.freeze({
    sourceType: "google_calendar",
    sourceAccount: connectionId,
    readOnly: true,
    read: async () => { throw new Error("halt mode must never call a connector"); },
  });
}
