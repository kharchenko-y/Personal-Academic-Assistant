import { MoodleClient } from "../../../vu-moodle-connector/src/moodle-client.js";
import { createMoodleCapabilitiesAdapter } from "../adapters/moodle-capabilities.js";
import { loadConfig, ConfigurationError } from "../config.js";
import { runIngestion } from "../ingest.js";
import { createLogger } from "../logger.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, secrets: [process.env.VU_MOODLE_TOKEN] });
  store = openStore(config.dbPath);

  if (config.operationMode === "halt") {
    const result = await runIngestion({
      store,
      config,
      logger,
      scope: "source_capabilities",
      adapter: stoppedAdapter(),
      triggerName: "cli",
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    if (!config.allowNetwork) throw new ConfigurationError("Network reads require JARVIS_ALLOW_NETWORK=true");
    const client = new MoodleClient({
      baseUrl: config.moodleBaseUrl,
      token: process.env.VU_MOODLE_TOKEN,
    });
    const adapter = createMoodleCapabilitiesAdapter({
      client,
      account: new URL(config.moodleBaseUrl).host,
    });
    const result = await runIngestion({
      store,
      adapter,
      config,
      logger,
      scope: "source_capabilities",
      triggerName: "cli",
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_cli_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function stoppedAdapter() {
  return Object.freeze({
    sourceType: "vu_moodle",
    sourceAccount: "not_opened",
    readOnly: true,
    read: async () => { throw new Error("halt mode must never call a connector"); },
  });
}
