import { buildMoodleCourseMaterialsReadModel } from "../academic/moodle-course-materials-read-model.js";
import { loadConfig, ConfigurationError } from "../config.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  if (config.operationMode !== "halt" || config.allowNetwork) {
    throw new ConfigurationError("Current Moodle material view requires halt mode with network disabled");
  }
  const account = new URL(config.moodleBaseUrl).host;
  store = openStore(config.dbPath);
  const model = buildMoodleCourseMaterialsReadModel({
    store,
    sourceAccount: account,
    nowUnix: Math.floor(Date.now() / 1000),
  });
  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    externalWriteAuthorized: false,
    source: { type: "vu_moodle", account },
    ...model,
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_current_moodle_course_materials_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}
