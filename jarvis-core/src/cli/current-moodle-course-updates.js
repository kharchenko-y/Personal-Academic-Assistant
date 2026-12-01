import { deriveCourseUpdateFact, summarizeCourseUpdates } from "../academic/course-updates.js";
import { loadConfig } from "../config.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  const account = new URL(config.moodleBaseUrl).host;
  const identity = {
    sourceType: "vu_moodle",
    sourceAccount: account,
    scope: "recent_course_updates",
  };
  store = openStore(config.dbPath);
  const projection = store.getProjectionScope(identity);
  const nowUnix = Math.floor(Date.now() / 1000);
  const updates = store.getCurrentEntities({ ...identity, entityType: "academic_course_update" })
    .map((entity) => ({
      ...deriveCourseUpdateFact(entity),
      lastVerifiedAt: entity.lastVerifiedAt,
      verificationStatus: entity.verificationStatus,
    }))
    .sort(compareUpdates);
  const coverageGaps = store.getCurrentEntities({ ...identity, entityType: "academic_course_update_gap" })
    .map((entity) => ({
      ...entity.payload,
      lastVerifiedAt: entity.lastVerifiedAt,
      verificationStatus: entity.verificationStatus,
    }))
    .sort((left, right) => String(left.courseName || "").localeCompare(String(right.courseName || ""))
      || Number(left.courseModuleId || 0) - Number(right.courseModuleId || 0));
  const summary = summarizeCourseUpdates({ updates, coverageGaps, nowUnix });

  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    source: { type: identity.sourceType, account, scope: identity.scope },
    projection,
    summary,
    updates: updates.map((item) => ({
      ...item,
      changedAt: iso(item.changedAtUnix),
      firstSeenAt: iso(item.firstSeenUnix),
      observedSince: iso(item.observedSinceUnix),
      observedUntil: iso(item.observedUntilUnix),
    })),
    coverageGaps,
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_current_course_updates_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function compareUpdates(left, right) {
  const precisionOrder = { provider_timestamp: 0, query_interval: 1 };
  return (precisionOrder[left.timingPrecision] ?? 9) - (precisionOrder[right.timingPrecision] ?? 9)
    || sortTimestamp(right) - sortTimestamp(left)
    || String(left.courseName || "").localeCompare(String(right.courseName || ""))
    || String(left.name || "").localeCompare(String(right.name || ""));
}

function sortTimestamp(item) {
  if (Number.isInteger(item?.changedAtUnix)) return item.changedAtUnix;
  if (Number.isInteger(item?.observedUntilUnix)) return item.observedUntilUnix;
  if (Number.isInteger(item?.firstSeenUnix)) return item.firstSeenUnix;
  return 0;
}

function iso(unix) {
  return Number.isInteger(unix) && unix > 0 ? new Date(unix * 1000).toISOString() : null;
}
