import { verifyReplay } from "../replay.js";
import { openStore } from "../store.js";
import { buildLocalAcademicReadModel } from "./local-read-model.js";
import { buildAcademicShadowEvidence } from "./shadow-evidence.js";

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

export function captureAcademicShadowSnapshot({
  dbPath,
  account,
  nowUnix,
  horizonDays = 14,
} = {}) {
  if (!dbPath || typeof dbPath !== "string") throw new TypeError("dbPath is required");
  if (!account || typeof account !== "string") throw new TypeError("account is required");
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 90) {
    throw new RangeError("horizonDays must be between 1 and 90");
  }

  let store;
  let databaseBefore;
  let model;
  try {
    store = openStore(dbPath);
    databaseBefore = store.getStatus();
    if (databaseBefore.activeLocks !== 0) {
      throw new ShadowSnapshotError("Shadow evidence snapshot requires zero active ingestion locks", "shadow_snapshot_locked");
    }
    model = buildLocalAcademicReadModel({
      store,
      account,
      nowUnix,
      horizonDays,
    });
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
    throw new ShadowSnapshotError(
      `World State changed while shadow snapshot was being captured: ${changedCounters.join(", ")}`,
      "shadow_snapshot_raced",
    );
  }

  const evidence = buildAcademicShadowEvidence({
    generatedAtUnix: nowUnix,
    plan: model.shadowPlan,
    brief: model.brief,
    replay,
    database: databaseBefore,
  });

  return Object.freeze({
    version: "shadow-snapshot-v1",
    generatedAtUnix: nowUnix,
    database: Object.freeze(databaseBefore),
    replay: Object.freeze(replay),
    model,
    evidence,
  });
}

export class ShadowSnapshotError extends Error {
  constructor(message, code = "shadow_snapshot_error") {
    super(message);
    this.name = "ShadowSnapshotError";
    this.code = code;
  }
}

function value(status, key) {
  return status && Object.hasOwn(status, key) ? status[key] : null;
}
