import { loadConfig } from "../config.js";
import { openStore } from "../store.js";
import { buildMoodleCourseContext } from "../academic/moodle-course-context.js";

let store;
try {
  const config = loadConfig();
  if (config.operationMode !== "halt" || config.allowNetwork !== false) {
    const error = new Error("Course context view requires halt mode with network disabled");
    error.code = "unsafe_course_context_mode";
    throw error;
  }

  const account = new URL(config.moodleBaseUrl).host;
  store = openStore(config.dbPath);
  const model = buildMoodleCourseContext({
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
    event: "jarvis_current_moodle_course_context_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}
