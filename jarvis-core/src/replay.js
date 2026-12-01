import { DatabaseSync } from "node:sqlite";
import { sha256 } from "./canonical.js";
import {
  acquireWorldStateReadLease,
  acquireWorldStateWriteLease,
  assertWorldStatePublicationInspection,
  WorldStateOwnershipError,
} from "./world-state-access-ownership.js";

export class ReplayError extends Error {
  constructor(message, code = "replay_error", cause) {
    super(message, { cause });
    this.name = "ReplayError";
    this.code = code;
  }
}

export function verifyReplay(dbPath, {
  ownerProof = null,
  publicationBarrierId = null,
} = {}) {
  let accessLease = null;
  let db;
  try {
    if (publicationBarrierId !== null) {
      assertWorldStatePublicationInspection({ dbPath, ownerProof, publicationBarrierId });
    } else {
      accessLease = acquireWorldStateReadLease(dbPath);
    }
    db = openReplayDatabase(dbPath, { readOnly: true });
    assertReplaySchema(db);
    assertNoActiveLocks(db);
    db.exec("BEGIN");
    try {
      const expected = buildExpectedWorldState(db);
      const actual = readCurrentWorldState(db, expected.identities);
      const comparison = compareWorldStates(expected.state, actual);
      const coverage = replayCoverage(db, expected.identities);
      const matched = comparison.matched && hasCompleteReplayCoverage(coverage);
      db.exec("COMMIT");
      return {
        mode: "verify",
        matched,
        expectedDigest: comparison.expectedDigest,
        actualDigest: comparison.actualDigest,
        replayableScopes: expected.state.scopes.length,
        replayableEntities: expected.state.scopes.reduce((sum, item) => sum + item.entities.length, 0),
        scopeCommits: Number(db.prepare("SELECT COUNT(*) AS count FROM scope_commit").get().count),
        migrationBaselines: Number(db.prepare("SELECT COUNT(*) AS count FROM scope_commit WHERE commit_kind = 'migration_baseline'").get().count),
        coverage,
      };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } catch (cause) {
    if (cause instanceof ReplayError) throw cause;
    if (cause instanceof WorldStateOwnershipError) {
      throw new ReplayError("Replay verification access is unavailable", "replay_access_unavailable", cause);
    }
    throw cause;
  } finally {
    db?.close();
    accessLease?.release();
  }
}

export function rebuildReplay(dbPath) {
  let accessLease;
  let db;
  try {
    try {
      accessLease = acquireWorldStateWriteLease(dbPath);
    } catch (cause) {
      if (cause instanceof WorldStateOwnershipError) {
        throw new ReplayError("Replay rebuild is blocked by World State ownership", "replay_ownership_conflict", cause);
      }
      throw cause;
    }
    db = openReplayDatabase(dbPath, { readOnly: false });
    assertReplaySchema(db);
    db.exec("BEGIN IMMEDIATE");
    try {
      assertNoActiveLocks(db);
      const expected = buildExpectedWorldState(db);
      const coverage = replayCoverage(db, expected.identities);
      if (!hasCompleteReplayCoverage(coverage)) {
        throw new ReplayError(
          "Current World State contains projection data without a replay commit",
          "unreplayable_current_state",
        );
      }

      const before = readCurrentWorldState(db, expected.identities);
      const beforeDigest = sha256(before);
      db.prepare("UPDATE replay_control SET suppress_scope_commit = 1 WHERE id = 1").run();

      for (const identity of expected.identities) {
        db.prepare(`
          DELETE FROM current_entity
          WHERE source_type = ? AND source_account = ? AND scope = ?
        `).run(identity.sourceType, identity.sourceAccount, identity.scope);
        db.prepare(`
          DELETE FROM projection_scope
          WHERE source_type = ? AND source_account = ? AND scope = ?
        `).run(identity.sourceType, identity.sourceAccount, identity.scope);
        db.prepare(`
          DELETE FROM source_checkpoint
          WHERE source_type = ? AND source_account = ? AND scope = ?
        `).run(identity.sourceType, identity.sourceAccount, identity.scope);
      }

      const insertCurrent = db.prepare(`
        INSERT INTO current_entity
          (source_type, source_account, scope, entity_type, entity_key, content_hash, payload_json, evidence_json,
           first_observed_at, last_verified_at, last_event_id, last_run_id, verification_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified')
      `);
      const insertProjection = db.prepare(`
        INSERT INTO projection_scope
          (source_type, source_account, scope, status, last_complete_run_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      const insertCheckpoint = db.prepare(`
        INSERT INTO source_checkpoint
          (source_type, source_account, scope, cursor_json, last_complete_run_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);

      for (const scopeState of expected.state.scopes) {
        const identity = scopeState.identity;
        for (const entity of scopeState.entities) {
          insertCurrent.run(
            identity.sourceType,
            identity.sourceAccount,
            identity.scope,
            entity.entityType,
            entity.entityKey,
            entity.contentHash,
            JSON.stringify(entity.payload),
            JSON.stringify(entity.evidence),
            entity.firstObservedAt,
            entity.lastVerifiedAt,
            entity.lastEventId,
            entity.lastRunId,
          );
        }
        insertProjection.run(
          identity.sourceType,
          identity.sourceAccount,
          identity.scope,
          scopeState.projection.status,
          scopeState.projection.lastCompleteRunId,
          scopeState.projection.updatedAt,
        );
        insertCheckpoint.run(
          identity.sourceType,
          identity.sourceAccount,
          identity.scope,
          JSON.stringify(scopeState.checkpoint.cursor),
          scopeState.checkpoint.lastCompleteRunId,
          scopeState.checkpoint.updatedAt,
        );
      }

      db.prepare("UPDATE replay_control SET suppress_scope_commit = 0 WHERE id = 1").run();
      const after = readCurrentWorldState(db, expected.identities);
      const comparison = compareWorldStates(expected.state, after);
      if (!comparison.matched) {
        throw new ReplayError("Rebuilt World State does not match replay expectation", "rebuild_verification_failed");
      }

      const scopeCommitCount = Number(db.prepare("SELECT COUNT(*) AS count FROM scope_commit").get().count);
      db.exec("COMMIT");
      return {
        mode: "rebuild",
        matched: true,
        beforeDigest,
        expectedDigest: comparison.expectedDigest,
        afterDigest: comparison.actualDigest,
        scopesRebuilt: expected.state.scopes.length,
        entitiesRebuilt: expected.state.scopes.reduce((sum, item) => sum + item.entities.length, 0),
        scopeCommits: scopeCommitCount,
      };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db?.close();
    accessLease?.release();
  }
}

function buildExpectedWorldState(db) {
  const commits = db.prepare(`
    SELECT sc.id, sc.source_type, sc.source_account, sc.scope, sc.run_id, sc.committed_at,
           sc.cursor_json, sc.max_event_id, sc.entity_count, sc.commit_kind
    FROM scope_commit sc
    JOIN (
      SELECT source_type, source_account, scope, MAX(id) AS latest_id
      FROM scope_commit
      GROUP BY source_type, source_account, scope
    ) latest ON latest.latest_id = sc.id
    ORDER BY sc.source_type, sc.source_account, sc.scope
  `).all();

  const identities = commits.map((commit) => identityFromRow(commit));
  const scopes = commits.map((commit) => expectedScopeFromCommit(db, commit));
  return { identities, state: { scopes } };
}

function expectedScopeFromCommit(db, commit) {
  const identity = identityFromRow(commit);
  const members = db.prepare(`
    SELECT entity_type, entity_key, content_hash, payload_json, evidence_json,
           first_observed_at, last_event_id
    FROM scope_commit_member
    WHERE commit_id = ?
    ORDER BY entity_type, entity_key
  `).all(commit.id);
  if (members.length !== Number(commit.entity_count)) {
    throw new ReplayError(
      `Scope commit ${commit.id} member count does not match its entity_count`,
      "scope_commit_member_count_mismatch",
    );
  }

  const commitRun = db.prepare("SELECT rowid AS ordinal, status FROM automation_run WHERE id = ?").get(commit.run_id);
  if (!commitRun || commitRun.status !== "verified") {
    throw new ReplayError(`Scope commit ${commit.id} does not reference a verified run`, "invalid_scope_commit_run");
  }

  const entities = members.map((member) => {
    if (Number(member.last_event_id) > Number(commit.max_event_id)) {
      throw new ReplayError(
        `Scope commit ${commit.id} references an event beyond its journal boundary`,
        "scope_commit_event_boundary_violation",
      );
    }
    const event = db.prepare(`
      SELECT source_type, source_account, scope, entity_type, entity_key, content_hash,
             operation, run_id, observed_at, evidence_json
      FROM observation_event WHERE id = ?
    `).get(member.last_event_id);
    if (!event
      || event.source_type !== identity.sourceType
      || event.source_account !== identity.sourceAccount
      || event.scope !== identity.scope
      || event.entity_type !== member.entity_type
      || event.entity_key !== member.entity_key
      || event.content_hash !== member.content_hash
      || event.operation === "removed") {
      throw new ReplayError(
        `Scope commit ${commit.id} has an invalid member event reference`,
        "invalid_scope_commit_member",
      );
    }

    let lastVerifiedAt = commit.committed_at;
    let lastRunId = commit.run_id;
    if (event.operation === "verified") {
      lastVerifiedAt = event.observed_at;
      lastRunId = event.run_id;
    } else if (event.operation === "carried") {
      const preservation = parseVerificationPreservation(event.evidence_json, commit.id);
      const preservedRun = db.prepare("SELECT status FROM automation_run WHERE id = ?").get(preservation.preservedLastRunId);
      if (!preservedRun || preservedRun.status !== "verified") {
        throw new ReplayError(
          `Scope commit ${commit.id} carries verification from a non-verified run`,
          "invalid_verification_preservation",
        );
      }
      if (Date.parse(preservation.preservedLastVerifiedAt) > Date.parse(commit.committed_at)) {
        throw new ReplayError(
          `Scope commit ${commit.id} carries verification from the future`,
          "invalid_verification_preservation",
        );
      }
      lastVerifiedAt = preservation.preservedLastVerifiedAt;
      lastRunId = preservation.preservedLastRunId;
    }

    return {
      entityType: member.entity_type,
      entityKey: member.entity_key,
      contentHash: member.content_hash,
      payload: JSON.parse(member.payload_json),
      evidence: JSON.parse(member.evidence_json),
      firstObservedAt: member.first_observed_at,
      lastVerifiedAt,
      lastEventId: Number(member.last_event_id),
      lastRunId,
      verificationStatus: "verified",
    };
  });

  const latestOutcome = db.prepare(`
    SELECT rowid AS ordinal, id, status, finished_at
    FROM automation_run
    WHERE source_type = ? AND source_account = ? AND scope = ?
      AND status IN ('verified', 'failed')
    ORDER BY rowid DESC
    LIMIT 1
  `).get(identity.sourceType, identity.sourceAccount, identity.scope);

  let projectionStatus = "verified";
  let projectionUpdatedAt = commit.committed_at;
  if (latestOutcome && Number(latestOutcome.ordinal) > Number(commitRun.ordinal)) {
    if (latestOutcome.status === "failed") {
      projectionStatus = "stale";
      projectionUpdatedAt = latestOutcome.finished_at;
    } else {
      throw new ReplayError(
        `Verified run ${latestOutcome.id} has no corresponding scope commit`,
        "verified_run_missing_scope_commit",
      );
    }
  }

  return {
    identity,
    projection: {
      status: projectionStatus,
      lastCompleteRunId: commit.run_id,
      updatedAt: projectionUpdatedAt,
    },
    checkpoint: {
      cursor: JSON.parse(commit.cursor_json),
      lastCompleteRunId: commit.run_id,
      updatedAt: commit.committed_at,
    },
    entities,
  };
}

function parseVerificationPreservation(evidenceJson, commitId) {
  let evidence;
  try {
    evidence = JSON.parse(evidenceJson);
  } catch {
    throw new ReplayError(
      `Scope commit ${commitId} has malformed verification preservation evidence`,
      "invalid_verification_preservation",
    );
  }
  if (!evidence
    || evidence.journal !== "verification-preservation-v1"
    || typeof evidence.preservedLastVerifiedAt !== "string"
    || !Number.isFinite(Date.parse(evidence.preservedLastVerifiedAt))
    || typeof evidence.preservedLastRunId !== "string"
    || evidence.preservedLastRunId.length === 0) {
    throw new ReplayError(
      `Scope commit ${commitId} has invalid verification preservation evidence`,
      "invalid_verification_preservation",
    );
  }
  return evidence;
}

function readCurrentWorldState(db, identities) {
  const scopes = identities.map((identity) => {
    const projectionRow = db.prepare(`
      SELECT status, last_complete_run_id, updated_at
      FROM projection_scope
      WHERE source_type = ? AND source_account = ? AND scope = ?
    `).get(identity.sourceType, identity.sourceAccount, identity.scope);
    const checkpointRow = db.prepare(`
      SELECT cursor_json, last_complete_run_id, updated_at
      FROM source_checkpoint
      WHERE source_type = ? AND source_account = ? AND scope = ?
    `).get(identity.sourceType, identity.sourceAccount, identity.scope);
    const rows = db.prepare(`
      SELECT entity_type, entity_key, content_hash, payload_json, evidence_json,
             first_observed_at, last_verified_at, last_event_id, last_run_id, verification_status
      FROM current_entity
      WHERE source_type = ? AND source_account = ? AND scope = ?
      ORDER BY entity_type, entity_key
    `).all(identity.sourceType, identity.sourceAccount, identity.scope);

    return {
      identity,
      projection: projectionRow ? {
        status: projectionRow.status,
        lastCompleteRunId: projectionRow.last_complete_run_id,
        updatedAt: projectionRow.updated_at,
      } : null,
      checkpoint: checkpointRow ? {
        cursor: JSON.parse(checkpointRow.cursor_json),
        lastCompleteRunId: checkpointRow.last_complete_run_id,
        updatedAt: checkpointRow.updated_at,
      } : null,
      entities: rows.map((row) => ({
        entityType: row.entity_type,
        entityKey: row.entity_key,
        contentHash: row.content_hash,
        payload: JSON.parse(row.payload_json),
        evidence: JSON.parse(row.evidence_json),
        firstObservedAt: row.first_observed_at,
        lastVerifiedAt: row.last_verified_at,
        lastEventId: Number(row.last_event_id),
        lastRunId: row.last_run_id,
        verificationStatus: row.verification_status,
      })),
    };
  });
  return { scopes };
}

function compareWorldStates(expected, actual) {
  const expectedDigest = sha256(expected);
  const actualDigest = sha256(actual);
  return {
    matched: expectedDigest === actualDigest,
    expectedDigest,
    actualDigest,
  };
}

function replayCoverage(db, identities) {
  const replayable = new Set(identities.map(identityKey));
  const projectionScopes = db.prepare(`
    SELECT source_type, source_account, scope FROM projection_scope
    ORDER BY source_type, source_account, scope
  `).all().map(identityFromRow);
  const checkpointScopes = db.prepare(`
    SELECT source_type, source_account, scope FROM source_checkpoint
    ORDER BY source_type, source_account, scope
  `).all().map(identityFromRow);
  const currentEntityScopes = db.prepare(`
    SELECT DISTINCT source_type, source_account, scope FROM current_entity
    ORDER BY source_type, source_account, scope
  `).all().map(identityFromRow);
  return {
    unreplayableProjectionScopes: projectionScopes.filter((identity) => !replayable.has(identityKey(identity))),
    unreplayableCheckpointScopes: checkpointScopes.filter((identity) => !replayable.has(identityKey(identity))),
    unreplayableCurrentEntityScopes: currentEntityScopes.filter((identity) => !replayable.has(identityKey(identity))),
  };
}

function hasCompleteReplayCoverage(coverage) {
  return coverage.unreplayableProjectionScopes.length === 0
    && coverage.unreplayableCheckpointScopes.length === 0
    && coverage.unreplayableCurrentEntityScopes.length === 0;
}

function assertReplaySchema(db) {
  const version = Number(db.prepare("PRAGMA user_version").get().user_version);
  if (version < 3) throw new ReplayError("Replay requires database schema version 3", "replay_schema_unavailable");
  const table = db.prepare(`
    SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'scope_commit'
  `).get();
  if (!table) throw new ReplayError("scope_commit journal is unavailable", "replay_schema_unavailable");
}

function assertNoActiveLocks(db) {
  const count = Number(db.prepare("SELECT COUNT(*) AS count FROM ingestion_lock").get().count);
  if (count !== 0) throw new ReplayError("Replay is blocked while ingestion locks are active", "replay_scope_locked");
}

function openReplayDatabase(dbPath, { readOnly = false } = {}) {
  const db = readOnly
    ? new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 })
    : new DatabaseSync(dbPath);
  if (readOnly) {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA query_only = ON;");
  } else {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
  }
  return db;
}

function identityFromRow(row) {
  return {
    sourceType: row.source_type,
    sourceAccount: row.source_account,
    scope: row.scope,
  };
}

function identityKey(identity) {
  return JSON.stringify([identity.sourceType, identity.sourceAccount, identity.scope]);
}
