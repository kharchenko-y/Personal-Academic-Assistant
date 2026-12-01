import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createBoundedMorningReadSession } from "../src/academic/morning-shadow-materialization-read-session.js";
import { BoundedReadSessionError, openReadOnlyStore } from "../src/read-only-store.js";

const LIMITS = Object.freeze({
  maxStoreScalarUtf8Bytes: 1_024,
  maxPayloadJsonUtf8BytesPerEntity: 16_384,
  maxSourceCapabilitySnapshotPayloadJsonUtf8Bytes: 32_768,
  maxEvidenceJsonUtf8BytesPerEntity: 8_192,
  maxCheckpointCursorJsonUtf8Bytes: 16_384,
  maxLatestRunStatsJsonUtf8Bytes: 16_384,
  maxCurrentEntityReadUtf8Bytes: 16_777_216,
  maxNonEntityWorldStateReadUtf8Bytes: 1_048_576,
  json: Object.freeze({
    maxDepth: 64, maxVisitedNodes: 4_096, maxObjectKeys: 256, maxArrayLength: 2_048,
    maxKeyUtf8Bytes: 1_024, maxStringUtf8Bytes: 16_384,
  }),
});

test("bounded read session returns the exact complete admitted scope and matching non-entity material", () => {
  withDb((dbPath) => {
    seedScope(dbPath, { rows: [{ entityKey: "one", payloadJson: JSON.stringify({ name: "Žalias" }) }] });
    const store = openReadOnlyStore(dbPath);
    try {
      const session = store.createBoundedMorningReadSession({ plan: plan(1), limits: LIMITS });
      const rows = session.getCurrentEntities(identity({ entityType: "academic_course" }));
      assert.equal(rows.length, 1);
      assert.deepEqual(rows[0].payload, { name: "Žalias" });
      assert.equal(session.getProjectionScope(identity()).status, "verified");
      assert.deepEqual(session.getCheckpoint(identity()).cursor, { cursor: "ok" });
      assert.deepEqual(session.getLatestRunForScope(identity()).stats, { count: 1 });
    } finally { store.close(); }
  });
});

test("N+1 row preflight fails the whole scope and never returns an admitted prefix", () => {
  withDb((dbPath) => {
    seedScope(dbPath, { rows: [
      { entityKey: "one", payloadJson: "{}" }, { entityKey: "two", payloadJson: "{}" },
    ] });
    const store = openReadOnlyStore(dbPath);
    try {
      const error = capture(() => store.createBoundedMorningReadSession({ plan: plan(1), limits: LIMITS }));
      assert.ok(error instanceof BoundedReadSessionError);
      assert.equal(error.code, "bounded_read_row_limit_exceeded");
      assert.equal(error.details.limit, 1);
      assert.equal(error.details.observedLowerBound, 2);
    } finally { store.close(); }
  });
});

test("scope-wide aggregate ceiling rejects many unexpected types before GROUP BY allocation", () => {
  withDb((dbPath) => {
    seedScope(dbPath, {
      rows: Array.from({ length: 64 }, (_, index) => ({
        entityType: `unexpected_type_${index}`,
        entityKey: `unexpected-${index}`,
        payloadJson: "{}",
      })),
    });
    withTracedDb(dbPath, ({ db, preparedSql }) => {
      const error = capture(() => createBoundedMorningReadSession(db, plan(1), LIMITS));
      assert.ok(error instanceof BoundedReadSessionError);
      assert.equal(error.code, "bounded_read_row_limit_exceeded");
      assert.equal(error.details.limit, 1);
      assert.equal(error.details.observedLowerBound, 2);
      assert.equal(preparedSql.some((sql) => sql.includes("GROUP BY entity_type")), false);
    });
  });
});

test("type-group sentinel bounds unexpected type allocation when scope row count is otherwise legal", () => {
  withDb((dbPath) => {
    seedScope(dbPath, {
      rows: Array.from({ length: 32 }, (_, index) => ({
        entityType: `unexpected_type_${index}`,
        entityKey: `unexpected-${index}`,
        payloadJson: "{}",
      })),
    });
    withTracedDb(dbPath, ({ db, preparedSql, groupAllArgs }) => {
      const error = capture(() => createBoundedMorningReadSession(db, plan(64), LIMITS));
      assert.ok(error instanceof BoundedReadSessionError);
      assert.equal(error.code, "bounded_read_scope_contract_violation");
      assert.equal(error.details.resource, "scope_types");
      const groupSql = preparedSql.find((sql) => sql.includes("GROUP BY entity_type"));
      assert.match(groupSql, /LIMIT \?/);
      assert.equal(groupAllArgs.length, 1);
      assert.equal(groupAllArgs[0].at(-1), 2);
    });
  });
});

test("scope-wide row ceiling legal boundary preserves every planned type", () => {
  withDb((dbPath) => {
    seedScope(dbPath, { rows: [
      { entityType: "academic_course", entityKey: "course", payloadJson: "{}" },
      { entityType: "academic_assignment", entityKey: "assignment", payloadJson: "{}" },
    ] });
    const store = openReadOnlyStore(dbPath);
    try {
      const base = identity();
      const boundedPlan = {
        currentEntities: [
          { ...base, entityType: "academic_course", maxRows: 1 },
          { ...base, entityType: "academic_assignment", maxRows: 1 },
        ],
        projections: [base], checkpoints: [base], latestRuns: [base],
      };
      const session = store.createBoundedMorningReadSession({ plan: boundedPlan, limits: LIMITS });
      assert.equal(session.getCurrentEntities(identity({ entityType: "academic_course" })).length, 1);
      assert.equal(session.getCurrentEntities(identity({ entityType: "academic_assignment" })).length, 1);
      assert.equal(session.getCurrentEntities(identity()).length, 2);
    } finally { store.close(); }
  });
});

test("oversized payload is rejected during preflight before JSON parse", () => {
  withDb((dbPath) => {
    seedScope(dbPath, { rows: [{ entityKey: "one", payloadJson: JSON.stringify({ secret: "x".repeat(80) }) }] });
    const store = openReadOnlyStore(dbPath);
    try {
      const limits = { ...LIMITS, maxPayloadJsonUtf8BytesPerEntity: 16 };
      const error = capture(() => store.createBoundedMorningReadSession({ plan: plan(1), limits }));
      assert.equal(error.code, "bounded_read_payload_json_limit_exceeded");
      assert.equal(error.details.limit, 16);
      assert.equal(error.details.observedLowerBound, 17);
    } finally { store.close(); }
  });
});

test("ordinary entity payload at exactly 16384 bytes remains admitted", () => {
  withDb((dbPath) => {
    const payloadJson = payloadJsonOfUtf8Bytes(16_384);
    seedScope(dbPath, { rows: [{ entityKey: "one", payloadJson }] });
    const store = openReadOnlyStore(dbPath);
    try {
      const session = store.createBoundedMorningReadSession({ plan: plan(1), limits: LIMITS });
      assert.equal(session.getCurrentEntities(identity({ entityType: "academic_course" })).length, 1);
    } finally { store.close(); }
  });
});

test("ordinary entity payload at 16385 bytes fails closed at the ordinary ceiling", () => {
  withDb((dbPath) => {
    seedScope(dbPath, { rows: [{ entityKey: "one", payloadJson: payloadJsonOfUtf8Bytes(16_385) }] });
    const store = openReadOnlyStore(dbPath);
    try {
      const error = capture(() => store.createBoundedMorningReadSession({ plan: plan(1), limits: LIMITS }));
      assert.equal(error.code, "bounded_read_payload_json_limit_exceeded");
      assert.equal(error.details.stage, "preflight");
      assert.equal(error.details.limit, 16_384);
      assert.equal(error.details.observedLowerBound, 16_385);
    } finally { store.close(); }
  });
});

test("exact Moodle capability snapshot admits observed-size payload above the ordinary ceiling", () => {
  withDb((dbPath) => {
    const identityValue = capabilityIdentity();
    seedScope(dbPath, {
      sourceType: identityValue.sourceType,
      sourceAccount: identityValue.sourceAccount,
      scope: identityValue.scope,
      rows: [{ entityType: identityValue.entityType, entityKey: "capabilities", payloadJson: payloadJsonOfUtf8Bytes(17_197) }],
    });
    const store = openReadOnlyStore(dbPath);
    try {
      const session = store.createBoundedMorningReadSession({
        plan: planForIdentity(identityValue),
        limits: LIMITS,
      });
      assert.equal(session.getCurrentEntities(identityValue).length, 1);
    } finally { store.close(); }
  });
});

test("exact Moodle capability snapshot admits the exact 32768-byte boundary", () => {
  withDb((dbPath) => {
    const identityValue = capabilityIdentity();
    seedScope(dbPath, {
      sourceType: identityValue.sourceType,
      sourceAccount: identityValue.sourceAccount,
      scope: identityValue.scope,
      rows: [{ entityType: identityValue.entityType, entityKey: "capabilities", payloadJson: payloadJsonOfUtf8Bytes(32_768) }],
    });
    const store = openReadOnlyStore(dbPath);
    try {
      const session = store.createBoundedMorningReadSession({
        plan: planForIdentity(identityValue),
        limits: LIMITS,
      });
      assert.equal(session.getCurrentEntities(identityValue).length, 1);
    } finally { store.close(); }
  });
});

test("exact Moodle capability snapshot at 32769 bytes fails whole-session preflight", () => {
  withDb((dbPath) => {
    const identityValue = capabilityIdentity();
    seedScope(dbPath, {
      sourceType: identityValue.sourceType,
      sourceAccount: identityValue.sourceAccount,
      scope: identityValue.scope,
      rows: [{ entityType: identityValue.entityType, entityKey: "capabilities", payloadJson: payloadJsonOfUtf8Bytes(32_769) }],
    });
    const store = openReadOnlyStore(dbPath);
    try {
      const error = capture(() => store.createBoundedMorningReadSession({
        plan: planForIdentity(identityValue),
        limits: LIMITS,
      }));
      assert.equal(error.code, "bounded_read_payload_json_limit_exceeded");
      assert.equal(error.details.stage, "preflight");
      assert.equal(error.details.limit, 32_768);
      assert.equal(error.details.observedLowerBound, 32_769);
    } finally { store.close(); }
  });
});

test("unplanned entity type fails closed before any capability payload exception is considered", () => {
  withDb((dbPath) => {
    const scopeIdentity = { sourceType: "vu_moodle", sourceAccount: "test-account", scope: "source_capabilities" };
    seedScope(dbPath, {
      ...scopeIdentity,
      rows: [{ entityType: "source_capability_snapshot", entityKey: "unplanned-capabilities", payloadJson: payloadJsonOfUtf8Bytes(17_197) }],
    });
    const store = openReadOnlyStore(dbPath);
    try {
      const error = capture(() => store.createBoundedMorningReadSession({
        plan: planForIdentity({ ...scopeIdentity, entityType: "academic_course" }),
        limits: LIMITS,
      }));
      assert.equal(error.code, "bounded_read_scope_contract_violation");
      assert.equal(error.details.resource, "scope_types");
    } finally { store.close(); }
  });
});

test("different entity type does not inherit the capability snapshot payload ceiling", () => {
  withDb((dbPath) => {
    const identityValue = {
      sourceType: "vu_moodle",
      sourceAccount: "test-account",
      scope: "source_capabilities",
      entityType: "academic_course",
    };
    seedScope(dbPath, {
      sourceType: identityValue.sourceType,
      sourceAccount: identityValue.sourceAccount,
      scope: identityValue.scope,
      rows: [{ entityType: identityValue.entityType, entityKey: "wrong-type", payloadJson: payloadJsonOfUtf8Bytes(17_197) }],
    });
    const store = openReadOnlyStore(dbPath);
    try {
      const error = capture(() => store.createBoundedMorningReadSession({
        plan: planForIdentity(identityValue),
        limits: LIMITS,
      }));
      assert.equal(error.code, "bounded_read_payload_json_limit_exceeded");
      assert.equal(error.details.limit, 16_384);
      assert.equal(error.details.observedLowerBound, 16_385);
    } finally { store.close(); }
  });
});

test("source capability snapshot under the wrong source or scope does not inherit the exception", () => {
  const identities = [
    {
      sourceType: "fixture",
      sourceAccount: "test-account",
      scope: "source_capabilities",
      entityType: "source_capability_snapshot",
    },
    {
      sourceType: "vu_moodle",
      sourceAccount: "test-account",
      scope: "active_courses",
      entityType: "source_capability_snapshot",
    },
  ];

  for (const identityValue of identities) {
    withDb((dbPath) => {
      seedScope(dbPath, {
        sourceType: identityValue.sourceType,
        sourceAccount: identityValue.sourceAccount,
        scope: identityValue.scope,
        rows: [{ entityType: identityValue.entityType, entityKey: "wrong-identity", payloadJson: payloadJsonOfUtf8Bytes(17_197) }],
      });
      const store = openReadOnlyStore(dbPath);
      try {
        const error = capture(() => store.createBoundedMorningReadSession({
          plan: planForIdentity(identityValue),
          limits: LIMITS,
        }));
        assert.equal(error.code, "bounded_read_payload_json_limit_exceeded");
        assert.equal(error.details.limit, 16_384);
        assert.equal(error.details.observedLowerBound, 16_385);
      } finally { store.close(); }
    });
  }
});

test("malformed bounded JSON fails closed instead of materializing an empty value", () => {
  withDb((dbPath) => {
    seedScope(dbPath, { rows: [{ entityKey: "one", payloadJson: "{bad" }] });
    const store = openReadOnlyStore(dbPath);
    try {
      const error = capture(() => store.createBoundedMorningReadSession({ plan: plan(1), limits: LIMITS }));
      assert.equal(error.code, "bounded_read_json_invalid");
    } finally { store.close(); }
  });
});

function plan(maxRows) {
  const base = identity();
  return {
    currentEntities: [{ ...base, entityType: "academic_course", maxRows }],
    projections: [base], checkpoints: [base], latestRuns: [base],
  };
}
function planForIdentity(identityValue, maxRows = 1) {
  const base = {
    sourceType: identityValue.sourceType,
    sourceAccount: identityValue.sourceAccount,
    scope: identityValue.scope,
  };
  return {
    currentEntities: [{ ...base, entityType: identityValue.entityType, maxRows }],
    projections: [base], checkpoints: [base], latestRuns: [base],
  };
}
function identity(extra = {}) {
  return { sourceType: "vu_moodle", sourceAccount: "test-account", scope: "active_courses", ...extra };
}
function capabilityIdentity() {
  return {
    sourceType: "vu_moodle",
    sourceAccount: "test-account",
    scope: "source_capabilities",
    entityType: "source_capability_snapshot",
  };
}
function payloadJsonOfUtf8Bytes(targetBytes) {
  const chunks = ["", "", ""];
  const emptyBytes = Buffer.byteLength(JSON.stringify({ chunks }), "utf8");
  let remaining = targetBytes - emptyBytes;
  assert.ok(remaining >= 0);
  for (let index = 0; index < chunks.length && remaining > 0; index += 1) {
    const size = Math.min(12_000, remaining);
    chunks[index] = "x".repeat(size);
    remaining -= size;
  }
  assert.equal(remaining, 0);
  assert.equal(chunks.every((value) => Buffer.byteLength(value, "utf8") <= 16_384), true);
  const payloadJson = JSON.stringify({ chunks });
  assert.equal(Buffer.byteLength(payloadJson, "utf8"), targetBytes);
  return payloadJson;
}
function withDb(run) {
  const dir = mkdtempSync(path.join(tmpdir(), "jarvis-morning-materialization-"));
  const dbPath = path.join(dir, "world-state.sqlite");
  try { createSchema(dbPath); run(dbPath); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}
function withTracedDb(dbPath, run) {
  const db = new DatabaseSync(dbPath);
  const preparedSql = [];
  const groupAllArgs = [];
  try {
    db.exec("PRAGMA query_only = ON; BEGIN");
    const tracedDb = {
      prepare(sql) {
        preparedSql.push(sql);
        const statement = db.prepare(sql);
        if (!sql.includes("GROUP BY entity_type")) return statement;
        return {
          all(...args) {
            groupAllArgs.push(args);
            return statement.all(...args);
          },
        };
      },
    };
    run({ db: tracedDb, preparedSql, groupAllArgs });
  } finally {
    try { db.exec("ROLLBACK"); } catch {}
    db.close();
  }
}
function createSchema(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA user_version = 3;
      CREATE TABLE automation_run (
        id TEXT, trigger_name TEXT, source_type TEXT, source_account TEXT, scope TEXT,
        operation_mode TEXT, status TEXT, started_at TEXT, finished_at TEXT, error_code TEXT, stats_json TEXT
      );
      CREATE TABLE observation_event (id INTEGER);
      CREATE TABLE source_checkpoint (
        source_type TEXT, source_account TEXT, scope TEXT, cursor_json TEXT, last_complete_run_id TEXT, updated_at TEXT
      );
      CREATE TABLE current_entity (
        source_type TEXT, source_account TEXT, scope TEXT, entity_type TEXT, entity_key TEXT, content_hash TEXT,
        payload_json TEXT, evidence_json TEXT, first_observed_at TEXT, last_verified_at TEXT, last_event_id INTEGER,
        last_run_id TEXT, verification_status TEXT
      );
      CREATE TABLE projection_scope (
        source_type TEXT, source_account TEXT, scope TEXT, status TEXT, last_complete_run_id TEXT, updated_at TEXT
      );
      CREATE TABLE scope_commit (id INTEGER);
      CREATE TABLE ingestion_lock (lock_key TEXT);
    `);
  } finally { db.close(); }
}
function seedScope(dbPath, {
  rows,
  sourceType = "vu_moodle",
  sourceAccount = "test-account",
  scope = "active_courses",
}) {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(`INSERT INTO projection_scope VALUES (?, ?, ?, ?, ?, ?)`).run(
      sourceType, sourceAccount, scope, "verified", "run-1", "2026-09-09T00:00:00.000Z",
    );
    db.prepare(`INSERT INTO source_checkpoint VALUES (?, ?, ?, ?, ?, ?)`).run(
      sourceType, sourceAccount, scope, JSON.stringify({ cursor: "ok" }), "run-1", "2026-09-09T00:00:00.000Z",
    );
    db.prepare(`INSERT INTO automation_run VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      "run-1", "test", sourceType, sourceAccount, scope, "read_only", "verified",
      "2026-09-09T00:00:00.000Z", "2026-09-09T00:00:01.000Z", null, JSON.stringify({ count: 1 }),
    );
    const insert = db.prepare(`INSERT INTO current_entity VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const [index, row] of rows.entries()) {
      insert.run(
        sourceType, sourceAccount, scope, row.entityType ?? "academic_course", row.entityKey,
        `hash-${index}`, row.payloadJson, "{}", "2026-09-09T00:00:00.000Z", "2026-09-09T00:00:00.000Z",
        index + 1, "run-1", "verified",
      );
    }
  } finally { db.close(); }
}
function capture(fn) {
  try { fn(); assert.fail("expected bounded read failure"); }
  catch (error) { if (error?.code === "ERR_ASSERTION") throw error; return error; }
}