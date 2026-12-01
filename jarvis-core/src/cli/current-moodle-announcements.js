import { loadConfig } from "../config.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  const account = new URL(config.moodleBaseUrl).host;
  const identity = {
    sourceType: "vu_moodle",
    sourceAccount: account,
    scope: "recent_announcements",
  };
  store = openStore(config.dbPath);
  const projection = store.getProjectionScope(identity);
  const nowUnix = Math.floor(Date.now() / 1000);
  const announcements = store.getCurrentEntities({ ...identity, entityType: "academic_announcement" })
    .map((entity) => ({
      ...entity.payload,
      lastVerifiedAt: entity.lastVerifiedAt,
      verificationStatus: entity.verificationStatus,
    }))
    .sort((left, right) => timestamp(right) - timestamp(left)
      || String(left.courseName || "").localeCompare(String(right.courseName || ""))
      || String(left.title || "").localeCompare(String(right.title || "")));

  const courseIds = new Set(announcements.map((item) => item.courseId));
  const within7Days = announcements.filter((item) => timestamp(item) >= nowUnix - 7 * 86_400).length;
  const within24Hours = announcements.filter((item) => timestamp(item) >= nowUnix - 86_400).length;

  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    source: { type: identity.sourceType, account, scope: identity.scope },
    projection,
    summary: {
      total: announcements.length,
      coursesWithAnnouncements: courseIds.size,
      within24Hours,
      within7Days,
    },
    announcements: announcements.map((item) => ({
      ...item,
      createdAt: iso(item.createdUnix),
      modifiedAt: iso(item.modifiedUnix),
    })),
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_current_announcements_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function timestamp(item) {
  return Number.isInteger(item?.modifiedUnix) ? item.modifiedUnix
    : Number.isInteger(item?.createdUnix) ? item.createdUnix
      : 0;
}

function iso(unix) {
  return Number.isInteger(unix) && unix > 0 ? new Date(unix * 1000).toISOString() : null;
}
