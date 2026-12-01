import { MoodleClient } from "../../../vu-moodle-connector/src/moodle-client.js";
import { createMoodleCourseUpdatesAdapter } from "../adapters/moodle-course-updates.js";
import { requireVerifiedCapability } from "../capability-gate.js";
import { loadConfig, ConfigurationError } from "../config.js";
import { runIngestion } from "../ingest.js";
import { createLogger } from "../logger.js";
import { openStore } from "../store.js";

const COURSE_SCOPE = "active_courses";
const UPDATE_SCOPE = "recent_course_updates";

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
      scope: UPDATE_SCOPE,
      adapter: stoppedAdapter(),
      triggerName: "cli",
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    if (!config.allowNetwork) throw new ConfigurationError("Network reads require JARVIS_ALLOW_NETWORK=true");
    const account = new URL(config.moodleBaseUrl).host;
    requireVerifiedCapability({ store, sourceAccount: account, capability: "course_updates" });

    const courseIdentity = { sourceType: "vu_moodle", sourceAccount: account, scope: COURSE_SCOPE };
    const courseProjection = store.getProjectionScope(courseIdentity);
    if (courseProjection.status !== "verified") {
      throw new ConfigurationError("Course-update refresh requires a verified active_courses projection");
    }
    const courses = store.getCurrentEntities({ ...courseIdentity, entityType: "academic_course" })
      .map((entity) => entity.payload);

    const updateIdentity = { sourceType: "vu_moodle", sourceAccount: account, scope: UPDATE_SCOPE };
    const retainedEntities = store.getCurrentEntities({ ...updateIdentity, entityType: "academic_course_update" });
    const client = new MoodleClient({ baseUrl: config.moodleBaseUrl, token: process.env.VU_MOODLE_TOKEN });
    const adapter = createMoodleCourseUpdatesAdapter({
      client,
      account,
      courses,
      retainedEntities,
    });
    const result = await runIngestion({
      store,
      adapter,
      config,
      logger,
      scope: UPDATE_SCOPE,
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
