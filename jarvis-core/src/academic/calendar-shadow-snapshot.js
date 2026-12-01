import { verifyReplay } from "../replay.js";
import { openStore } from "../store.js";
import { buildLocalCalendarReadModel } from "./calendar-read-model.js";
import { buildCalendarShadowRefreshPlan } from "./calendar-shadow-plan.js";

const STATUS_COUNTERS = Object.freeze([
  "schemaVersion",
  "runs",
  "events",
  "checkpoints",
  "currentEntities",
  "projectionScopes",
  "scopeCommits",
  "scopeCommitMembers",
  "staleProjectionScopes",
  "activeLocks",
]);

export function captureCalendarShadowSnapshot({
  dbPath,
  account,
  nowUnix,
  horizonDays = 14,
  roleOverrides = {},
} = {}) {
  if (!dbPath || typeof dbPath !== "string") throw new TypeError("dbPath is required");
  if (!account || typeof account !== "string") throw new TypeError("account is required");
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 90) throw new RangeError("horizonDays must be between 1 and 90");

  let store;
  let databaseBefore;
  let calendar;
  try {
    store = openStore(dbPath);
    databaseBefore = store.getStatus();
    if (databaseBefore.activeLocks !== 0) {
      throw new CalendarShadowSnapshotError("Calendar shadow snapshot requires zero active ingestion locks", "calendar_shadow_snapshot_locked");
    }
    calendar = buildLocalCalendarReadModel({ store, account, nowUnix, horizonDays, roleOverrides });
  } finally {
    store?.close();
  }

  const replay = verifyReplay(dbPath);
  let databaseAfter;
  try {
    store = openStore(dbPath);
    databaseAfter = store.getStatus();
  } finally {
    store?.close();
  }

  const changedCounters = STATUS_COUNTERS.filter((key) => value(databaseBefore, key) !== value(databaseAfter, key));
  if (changedCounters.length > 0) {
    throw new CalendarShadowSnapshotError(
      `World State changed while Calendar snapshot was captured: ${changedCounters.join(", ")}`,
      "calendar_shadow_snapshot_raced",
    );
  }
  const plan = buildCalendarShadowRefreshPlan({ freshness: calendar.freshness, nowUnix });
  return Object.freeze({
    version: "calendar-shadow-snapshot-v1",
    generatedAtUnix: nowUnix,
    database: Object.freeze(databaseBefore),
    replay: Object.freeze(replay),
    calendar,
    plan,
  });
}

export class CalendarShadowSnapshotError extends Error {
  constructor(message, code = "calendar_shadow_snapshot_error") {
    super(message);
    this.name = "CalendarShadowSnapshotError";
    this.code = code;
  }
}

function value(status, key) {
  return status && Object.hasOwn(status, key) ? status[key] : null;
}
