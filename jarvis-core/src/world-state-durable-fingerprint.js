import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalJson, sha256 } from "./canonical.js";
import {
  acquireWorldStateReadLease,
  assertWorldStatePublicationInspection,
} from "./world-state-access-ownership.js";

export const WORLD_STATE_DURABLE_FINGERPRINT_VERSION = "world-state-durable-fingerprint-v1";

export class WorldStateDurableFingerprintError extends Error {
  constructor(message, code = "world_state_durable_fingerprint_error", cause) {
    super(message, { cause });
    this.name = "WorldStateDurableFingerprintError";
    this.code = code;
  }
}

export function computeWorldStateDurableFingerprint(dbPath, {
  ownerProof = null,
  publicationBarrierId = null,
} = {}) {
  const normalized = normalizeAbsolutePath(dbPath);
  let accessLease = null;
  let db;
  try {
    if (publicationBarrierId !== null) {
      assertWorldStatePublicationInspection({
        dbPath: normalized,
        ownerProof,
        publicationBarrierId,
      });
    } else {
      accessLease = acquireWorldStateReadLease(normalized);
    }

    db = new DatabaseSync(normalized, { readOnly: true, timeout: 5_000 });
    db.exec("PRAGMA query_only = ON; BEGIN");

    const userVersion = Number(db.prepare("PRAGMA user_version").get().user_version);
    const applicationId = Number(db.prepare("PRAGMA application_id").get().application_id);
    const schema = db.prepare(`
      SELECT type, name, tbl_name, sql
      FROM sqlite_master
      WHERE name NOT LIKE 'sqlite_%'
      ORDER BY type, name
    `).all().map((row) => ({
      type: row.type,
      name: row.name,
      tableName: row.tbl_name,
      sql: row.sql,
    }));

    const tables = schema
      .filter((entry) => entry.type === "table")
      .map((entry) => snapshotTable(db, entry.name));

    const sqliteSequenceExists = db.prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'"
    ).get();
    const sqliteSequence = sqliteSequenceExists
      ? db.prepare("SELECT name, seq FROM sqlite_sequence ORDER BY name").all().map((row) => ({
          name: row.name,
          seq: Number(row.seq),
        }))
      : [];

    const snapshot = {
      version: WORLD_STATE_DURABLE_FINGERPRINT_VERSION,
      userVersion,
      applicationId,
      schema,
      sqliteSequence,
      tables,
    };

    db.exec("COMMIT");
    return sha256(canonicalJson(snapshot));
  } catch (cause) {
    try { db?.exec("ROLLBACK"); } catch {}
    if (cause instanceof WorldStateDurableFingerprintError) throw cause;
    throw new WorldStateDurableFingerprintError(
      "Could not compute complete durable World State fingerprint",
      "durable_fingerprint_failed",
      cause,
    );
  } finally {
    try { db?.close(); } finally { accessLease?.release(); }
  }
}

function snapshotTable(db, tableName) {
  const columns = db.prepare(`PRAGMA table_info(${quoteIdentifier(tableName)})`).all()
    .map((row) => ({
      cid: Number(row.cid),
      name: row.name,
      type: row.type,
      notNull: Number(row.notnull),
      defaultValue: row.dflt_value,
      primaryKeyOrdinal: Number(row.pk),
    }));
  if (columns.length === 0) {
    throw new WorldStateDurableFingerprintError(
      `World State table has no visible columns: ${tableName}`,
      "durable_fingerprint_schema_invalid",
    );
  }

  const semanticHiddenColumns = tableName === "automation_run"
    ? [{ sql: "rowid", key: "__jarvis_semantic_rowid" }]
    : [];
  const selectList = [
    ...semanticHiddenColumns.map((column) => `${column.sql} AS ${quoteIdentifier(column.key)}`),
    ...columns.map((column) => quoteIdentifier(column.name)),
  ].join(", ");
  const rows = db.prepare(
    `SELECT ${selectList} FROM ${quoteIdentifier(tableName)}`
  ).all().map((row) => ({
    ...Object.fromEntries(
      semanticHiddenColumns.map((column) => [column.key, normalizeSqliteValue(row[column.key])]),
    ),
    ...Object.fromEntries(
      columns.map((column) => [column.name, normalizeSqliteValue(row[column.name])]),
    ),
  }));
  rows.sort((left, right) => {
    const leftKey = canonicalJson(left);
    const rightKey = canonicalJson(right);
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });

  return {
    name: tableName,
    columns,
    rows,
  };
}

function normalizeSqliteValue(value) {
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  throw new WorldStateDurableFingerprintError(
    "Unsupported SQLite value encountered while fingerprinting World State",
    "durable_fingerprint_value_invalid",
  );
}

function quoteIdentifier(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 256) {
    throw new WorldStateDurableFingerprintError(
      "World State identifier is invalid",
      "durable_fingerprint_schema_invalid",
    );
  }
  return `"${value.replaceAll('"', '""')}"`;
}

function normalizeAbsolutePath(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 4_096 || !path.isAbsolute(value)) {
    throw new WorldStateDurableFingerprintError(
      "A bounded absolute World State path is required",
      "invalid_database_path",
    );
  }
  return path.resolve(value);
}
