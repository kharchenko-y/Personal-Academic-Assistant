import { loadConfig } from "../config.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  const account = new URL(config.moodleBaseUrl).host;
  const identity = { sourceType: "vu_moodle", sourceAccount: account, scope: "active_grade_items" };
  store = openStore(config.dbPath);
  const projection = store.getProjectionScope(identity);
  const gradeItems = store.getCurrentEntities({ ...identity, entityType: "academic_grade_item" })
    .map((entity) => ({
      ...entity.payload,
      lastVerifiedAt: entity.lastVerifiedAt,
      verificationStatus: entity.verificationStatus,
    }))
    .sort(compareGradeItems);

  const summary = {
    total: gradeItems.length,
    courseTotals: gradeItems.filter((item) => item.itemType === "course").length,
    activityItems: gradeItems.filter((item) => item.itemType === "mod").length,
    withRawGrade: gradeItems.filter((item) => item.rawGrade !== null).length,
    withGradedTimestamp: gradeItems.filter((item) => item.gradedUnix !== null).length,
  };

  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    source: { type: identity.sourceType, account, scope: identity.scope },
    projection,
    summary,
    gradeItems: gradeItems.map(formatItem),
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_current_grades_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function compareGradeItems(left, right) {
  return String(left.courseName || "").localeCompare(String(right.courseName || ""))
    || itemOrder(left) - itemOrder(right)
    || String(left.name || "").localeCompare(String(right.name || ""))
    || left.id - right.id;
}

function itemOrder(item) {
  if (item.itemType === "mod") return 0;
  if (item.itemType === "category") return 1;
  if (item.itemType === "course") return 2;
  return 3;
}

function formatItem(item) {
  return {
    id: item.id,
    courseId: item.courseId,
    courseName: item.courseName,
    name: item.name,
    itemType: item.itemType,
    activityType: item.activityType,
    courseModuleId: item.courseModuleId,
    gradeDisplay: item.gradeDisplay,
    rawGrade: item.rawGrade,
    minimum: item.minimum,
    maximum: item.maximum,
    percentageDisplay: item.percentageDisplay,
    letterGradeDisplay: item.letterGradeDisplay,
    weightDisplay: item.weightDisplay,
    submittedAt: iso(item.submittedUnix),
    gradedAt: iso(item.gradedUnix),
    locked: item.locked,
    overridden: item.overridden,
    lastVerifiedAt: item.lastVerifiedAt,
    verificationStatus: item.verificationStatus,
  };
}

function iso(unix) {
  return Number.isInteger(unix) && unix > 0 ? new Date(unix * 1000).toISOString() : null;
}
