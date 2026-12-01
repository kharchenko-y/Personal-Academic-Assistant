import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { acquireWorldStateReadLease, WorldStateOwnershipError } from "./world-state-access-ownership.js";

export class ReadOnlySnapshotGuardError extends Error {
  constructor(message, code = "read_only_snapshot_guard_error", cause) {
    super(message, { cause });
    this.name = "ReadOnlySnapshotGuardError";
    this.code = code;
  }
}

/**
 * Hold a read-only SQLite snapshot open while independent verification readers
 * inspect the same World State file. SQLite PRAGMA data_version is sampled on
 * this connection after the snapshot is materialized and again immediately
 * after COMMIT. A change means another connection committed during the
 * verification window.
 *
 * This deliberately does not fingerprint WAL/SHM files. Opening a WAL-mode
 * database read-only can legitimately create an empty WAL and SHM coordination
 * files without changing durable World State.
 */
export function openReadOnlySnapshotGuard(dbPath) {
  validatePath(dbPath);
  let accessLease;
  let db;
  let transactionOpen = false;
  let closed = false;
  let baselineDataVersion;

  try {
    accessLease = acquireWorldStateReadLease(dbPath);
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
    db.exec("PRAGMA query_only = ON; BEGIN");
    transactionOpen = true;

    // Force SQLite to establish a concrete read snapshot before the baseline
    // data_version is captured.
    db.prepare("SELECT COUNT(*) AS count FROM sqlite_master").get();
    baselineDataVersion = readDataVersion(db);
  } catch (cause) {
    try {
      if (transactionOpen) db?.exec("ROLLBACK");
    } catch { /* preserve the original bounded error */ }
    db?.close();
    try { accessLease?.release(); } catch { /* preserve bounded error */ }
    if (cause instanceof ReadOnlySnapshotGuardError) throw cause;
    if (cause instanceof WorldStateOwnershipError) {
      throw new ReadOnlySnapshotGuardError(
        "World State verification snapshot is temporarily unavailable",
        "database_read_failed",
        cause,
      );
    }
    throw new ReadOnlySnapshotGuardError(
      "Could not establish a read-only World State verification snapshot",
      "database_read_failed",
      cause,
    );
  }

  return Object.freeze({
    databaseReadOnly: true,
    verifyAndClose() {
      if (closed) {
        throw new ReadOnlySnapshotGuardError(
          "World State verification snapshot is already closed",
          "database_read_failed",
        );
      }

      let afterDataVersion;
      try {
        db.exec("COMMIT");
        transactionOpen = false;
        afterDataVersion = readDataVersion(db);
      } catch (cause) {
        if (cause instanceof ReadOnlySnapshotGuardError) throw cause;
        throw new ReadOnlySnapshotGuardError(
          "Could not finalize the read-only World State verification snapshot",
          "database_read_failed",
          cause,
        );
      } finally {
        closed = true;
        try { db.close(); } finally { accessLease.release(); }
      }

      if (afterDataVersion !== baselineDataVersion) {
        throw new ReadOnlySnapshotGuardError(
          "World State changed during Gmail Morning Shadow verification",
          "world_state_changed_during_verification",
        );
      }

      return Object.freeze({
        snapshotConsistencyVerified: true,
        concurrentCommitDetected: false,
      });
    },
    abortAndClose() {
      if (closed) return;
      closed = true;
      try {
        if (transactionOpen) db.exec("ROLLBACK");
      } finally {
        try { db.close(); } finally { accessLease.release(); }
      }
    },
  });
}

function readDataVersion(db) {
  const value = Number(db.prepare("PRAGMA data_version").get().data_version);
  if (!Number.isInteger(value) || value < 0) {
    throw new ReadOnlySnapshotGuardError(
      "SQLite data_version is unavailable",
      "database_read_failed",
    );
  }
  return value;
}

function validatePath(dbPath) {
  if (typeof dbPath !== "string" || dbPath.length < 1 || dbPath.length > 4_096 || !path.isAbsolute(dbPath)) {
    throw new ReadOnlySnapshotGuardError("An absolute bounded World State path is required", "invalid_database_path");
  }
  if (!existsSync(dbPath) || !statSync(dbPath).isFile()) {
    throw new ReadOnlySnapshotGuardError("World State database does not exist", "database_not_found");
  }
}
