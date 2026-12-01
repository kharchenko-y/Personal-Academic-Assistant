import { loadConfig } from "../config.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  const account = new URL(config.moodleBaseUrl).host;
  const identity = {
    sourceType: "vu_moodle",
    sourceAccount: account,
    scope: "activity_completion_states",
  };
  store = openStore(config.dbPath);
  const projection = store.getProjectionScope(identity);
  const activities = store.getCurrentEntities({ ...identity, entityType: "academic_activity_completion" })
    .map((entity) => ({
      ...entity.payload,
      completedAt: iso(entity.payload.completedUnix),
      lastVerifiedAt: entity.lastVerifiedAt,
      verificationStatus: entity.verificationStatus,
    }))
    .sort((left, right) => String(left.courseName || "").localeCompare(String(right.courseName || ""))
      || Number(left.courseModuleId || 0) - Number(right.courseModuleId || 0));

  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    source: { type: identity.sourceType, account, scope: identity.scope },
    projection,
    summary: {
      totalTracked: activities.length,
      incomplete: activities.filter((item) => item.state === "incomplete").length,
      complete: activities.filter((item) => ["complete", "complete_pass", "complete_fail"].includes(item.state)).length,
      passed: activities.filter((item) => item.state === "complete_pass").length,
      failed: activities.filter((item) => item.state === "complete_fail").length,
      unknown: activities.filter((item) => item.state === "unknown").length,
      automatic: activities.filter((item) => item.tracking === "automatic").length,
      manual: activities.filter((item) => item.tracking === "manual").length,
    },
    activities,
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_current_activity_completion_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function iso(unix) {
  return Number.isInteger(unix) && unix > 0 ? new Date(unix * 1000).toISOString() : null;
}
