import { MoodleClient } from "../../../vu-moodle-connector/src/moodle-client.js";
import { createMoodleSubmissionStatesAdapter } from "../adapters/moodle-submission-states.js";
import { requireVerifiedCapability } from "../capability-gate.js";
import { loadConfig, ConfigurationError } from "../config.js";
import { runIngestion } from "../ingest.js";
import { createLogger } from "../logger.js";
import { openStore } from "../store.js";

const ASSIGNMENT_SCOPE = "active_assignments";
const SUBMISSION_SCOPE = "assignment_submission_states";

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
      scope: SUBMISSION_SCOPE,
      adapter: stoppedAdapter(),
      triggerName: "cli",
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    if (!config.allowNetwork) throw new ConfigurationError("Network reads require JARVIS_ALLOW_NETWORK=true");
    const account = new URL(config.moodleBaseUrl).host;
    requireVerifiedCapability({ store, sourceAccount: account, capability: "assignment_status" });

    const assignmentIdentity = { sourceType: "vu_moodle", sourceAccount: account, scope: ASSIGNMENT_SCOPE };
    const assignmentProjection = store.getProjectionScope(assignmentIdentity);
    if (assignmentProjection.status !== "verified") {
      throw new ConfigurationError("Submission-state refresh requires a verified active_assignments projection");
    }
    const assignments = store.getCurrentEntities({ ...assignmentIdentity, entityType: "academic_assignment" })
      .map((entity) => entity.payload);
    const client = new MoodleClient({
      baseUrl: config.moodleBaseUrl,
      token: process.env.VU_MOODLE_TOKEN,
    });
    const adapter = createMoodleSubmissionStatesAdapter({ client, account, assignments });
    const result = await runIngestion({
      store,
      adapter,
      config,
      logger,
      scope: SUBMISSION_SCOPE,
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
