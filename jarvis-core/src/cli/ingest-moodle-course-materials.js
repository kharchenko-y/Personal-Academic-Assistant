import { MoodleClient } from "../../../vu-moodle-connector/src/moodle-client.js";
import { createMoodleCourseMaterialsAdapter } from "../adapters/moodle-course-materials.js";
import { requireMoodleMaximumContextSurface } from "../academic/moodle-maximum-context-gate.js";
import { loadConfig, ConfigurationError } from "../config.js";
import { runIngestion } from "../ingest.js";
import { createLogger } from "../logger.js";
import { openStore } from "../store.js";

const COURSE_SCOPE = "active_courses";
const SURFACE_SCOPES = Object.freeze({
  resource_files: "course_resources",
  pages: "course_pages",
  urls: "course_urls",
  labels: "course_labels",
  books: "course_books",
});

let store;
try {
  const surfaceId = process.argv[2];
  const scope = SURFACE_SCOPES[surfaceId];
  if (!scope) {
    throw new ConfigurationError(
      `Material surface must be one of: ${Object.keys(SURFACE_SCOPES).join(", ")}`,
    );
  }

  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, secrets: [process.env.VU_MOODLE_TOKEN] });
  store = openStore(config.dbPath);

  if (config.operationMode === "halt") {
    const result = await runIngestion({
      store,
      config,
      logger,
      scope,
      adapter: stoppedAdapter(surfaceId),
      triggerName: "cli",
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    if (!config.allowNetwork) throw new ConfigurationError("Network reads require JARVIS_ALLOW_NETWORK=true");
    const account = new URL(config.moodleBaseUrl).host;
    requireMoodleMaximumContextSurface({ store, sourceAccount: account, surfaceId });

    const courseIdentity = { sourceType: "vu_moodle", sourceAccount: account, scope: COURSE_SCOPE };
    const courseProjection = store.getProjectionScope(courseIdentity);
    if (courseProjection?.status !== "verified") {
      throw new ConfigurationError(`${surfaceId} refresh requires a verified active_courses projection`);
    }
    const courses = store.getCurrentEntities({ ...courseIdentity, entityType: "academic_course" })
      .map((entity) => entity.payload);

    const client = new MoodleClient({ baseUrl: config.moodleBaseUrl, token: process.env.VU_MOODLE_TOKEN });
    const adapter = createMoodleCourseMaterialsAdapter({ client, account, courses, surfaceId });
    const result = await runIngestion({
      store,
      adapter,
      config,
      logger,
      scope,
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

function stoppedAdapter(surfaceId) {
  return Object.freeze({
    sourceType: "vu_moodle",
    sourceAccount: "not_opened",
    readOnly: true,
    read: async () => { throw new Error(`halt mode must never call ${surfaceId}`); },
  });
}
