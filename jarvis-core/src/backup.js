import fs from "node:fs";
import path from "node:path";
import * as sqlite from "node:sqlite";

import {
  acquireWorldStateReadLease,
  acquireWorldStateWriteLease,
} from "./world-state-access-ownership.js";

const { DatabaseSync } = sqlite;

export async function createVerifiedSnapshot({
  sourcePath,
  targetPath,
  replace = false,
  ownerProof = null,
} = {}) {
  if (typeof sqlite.backup !== "function") {
    throw new Error("Verified SQLite backup requires Node.js 22.16.0 or newer");
  }

  const source = path.resolve(sourcePath);
  const target = path.resolve(targetPath);
  if (samePath(source, target)) throw new Error("Backup target must differ from the source database");
  if (!fs.existsSync(source)) throw new Error(`Source database does not exist: ${source}`);
  if (fs.existsSync(target) && !replace) throw new Error(`Backup target already exists: ${target}`);

  fs.mkdirSync(path.dirname(target), { recursive: true });
  const sourceLease = acquireWorldStateReadLease(source, {
    ownerProof,
    requireOwnerProofWhenOwned: true,
  });
  let targetLease;
  try {
    targetLease = acquireWorldStateWriteLease(target, { ownerProof });
  } catch (error) {
    sourceLease.release();
    throw error;
  }
  if (replace && fs.existsSync(target)) fs.rmSync(target, { force: true });

  const sourceDb = new DatabaseSync(source, { readOnly: true, timeout: 5_000 });
  try {
    sourceDb.exec("PRAGMA foreign_keys = ON;");
    const before = readJarvisSnapshotStatus(sourceDb);
    assertHealthy(before, "source");
    if (before.activeLocks !== 0) throw new Error("Refusing backup while an ingestion lock is active");

    const pages = await sqlite.backup(sourceDb, target, { rate: 100 });
    const after = readJarvisSnapshotStatus(sourceDb);
    assertHealthy(after, "source after backup");
    if (after.activeLocks !== 0) throw new Error("Source gained an ingestion lock during backup");

    const backupDb = new DatabaseSync(target, { timeout: 5_000 });
    try {
      backupDb.exec("PRAGMA foreign_keys = ON;");
      const snapshot = readJarvisSnapshotStatus(backupDb);
      assertHealthy(snapshot, "backup");
      assertEquivalent(after, snapshot);
      return Object.freeze({
        sourcePath: source,
        targetPath: target,
        pages,
        source: after,
        snapshot,
      });
    } finally {
      backupDb.close();
    }
  } catch (error) {
    if (fs.existsSync(target)) fs.rmSync(target, { force: true });
    throw error;
  } finally {
    try { sourceDb.close(); } finally {
      try { targetLease.release(); } finally { sourceLease.release(); }
    }
  }
}

export function readJarvisSnapshotStatus(db) {
  return Object.freeze({
    integrity: db.prepare("PRAGMA integrity_check").get().integrity_check,
    schemaVersion: Number(db.prepare("PRAGMA user_version").get().user_version),
    runs: count(db, "automation_run"),
    events: count(db, "observation_event"),
    checkpoints: count(db, "source_checkpoint"),
    currentEntities: count(db, "current_entity"),
    projectionScopes: count(db, "projection_scope"),
    scopeCommits: countIfPresent(db, "scope_commit"),
    scopeCommitMembers: countIfPresent(db, "scope_commit_member"),
    staleProjectionScopes: Number(db.prepare("SELECT COUNT(*) AS count FROM projection_scope WHERE status = 'stale'").get().count),
    activeLocks: count(db, "ingestion_lock"),
  });
}

function count(db, table) {
  return Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count);
}

function countIfPresent(db, table) {
  const exists = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return exists ? count(db, table) : 0;
}

function assertHealthy(status, label) {
  if (status.integrity !== "ok") throw new Error(`${label} database integrity check failed`);
  if (status.schemaVersion < 2) throw new Error(`${label} database schema is too old for verified World State backup`);
}

function assertEquivalent(source, snapshot) {
  for (const key of [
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
  ]) {
    if (source[key] !== snapshot[key]) {
      throw new Error(`Backup verification mismatch for ${key}: source=${source[key]} snapshot=${snapshot[key]}`);
    }
  }
}

function samePath(left, right) {
  if (process.platform === "win32") return left.toLowerCase() === right.toLowerCase();
  return left === right;
}
