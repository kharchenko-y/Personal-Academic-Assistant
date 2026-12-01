export class BoundedReadSessionError extends Error {
  constructor(message, code, details = null, cause = undefined) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "BoundedReadSessionError";
    this.code = code;
    this.details = details === null ? null : Object.freeze({ ...details });
  }
}

export function createBoundedMorningReadSession(db, rawPlan, rawLimits) {
  const plan = normalizeBoundedReadPlan(rawPlan);
  const limits = normalizeBoundedReadLimits(rawLimits);
  try {
    const encoding = String(db.prepare("PRAGMA encoding").get().encoding || "").toUpperCase();
    if (encoding !== "UTF-8") {
      throw bounded("World State encoding is outside the bounded Morning domain", "bounded_read_encoding_invalid", {
        stage: "preflight",
        resource: "encoding",
      });
    }

    const currentPreflight = preflightCurrentEntityScopes(db, plan.currentEntityScopes, limits);
    const nonEntityPreflight = preflightNonEntityReads(db, plan, limits);
    const currentCache = readAdmittedCurrentEntityScopes(db, plan.currentEntityScopes, currentPreflight, limits);
    const projectionCache = readAdmittedProjectionScopes(db, plan.projections, nonEntityPreflight.projections, limits);
    const checkpointCache = readAdmittedCheckpoints(db, plan.checkpoints, nonEntityPreflight.checkpoints, limits);
    const latestRunCache = readAdmittedLatestRuns(db, plan.latestRuns, nonEntityPreflight.latestRuns, limits);

    return boundedSessionFacade({ plan, currentCache, projectionCache, checkpointCache, latestRunCache });
  } catch (cause) {
    if (cause instanceof BoundedReadSessionError) throw cause;
    throw bounded("Bounded Morning read session failed", "bounded_read_failed", {
      stage: "read",
      resource: "read",
    }, cause);
  }
}

function preflightCurrentEntityScopes(db, scopes, limits) {
  const result = new Map();
  let cumulativeBytes = 0;

  for (const scopePlan of scopes) {
    const aggregate = db.prepare(`
      SELECT
        COUNT(*) AS row_count,
        COALESCE(MAX(length(CAST(entity_type AS BLOB))), 0) AS max_entity_type_bytes,
        COALESCE(MAX(length(CAST(entity_key AS BLOB))), 0) AS max_entity_key_bytes,
        COALESCE(MAX(length(CAST(content_hash AS BLOB))), 0) AS max_content_hash_bytes,
        COALESCE(MAX(length(CAST(evidence_json AS BLOB))), 0) AS max_evidence_bytes,
        COALESCE(MAX(length(CAST(first_observed_at AS BLOB))), 0) AS max_first_observed_bytes,
        COALESCE(MAX(length(CAST(last_verified_at AS BLOB))), 0) AS max_last_verified_bytes,
        COALESCE(MAX(length(CAST(last_run_id AS BLOB))), 0) AS max_last_run_id_bytes,
        COALESCE(MAX(length(CAST(verification_status AS BLOB))), 0) AS max_verification_status_bytes,
        COALESCE(SUM(
          length(CAST(entity_type AS BLOB)) +
          length(CAST(entity_key AS BLOB)) +
          length(CAST(content_hash AS BLOB)) +
          length(CAST(payload_json AS BLOB)) +
          length(CAST(evidence_json AS BLOB)) +
          length(CAST(first_observed_at AS BLOB)) +
          length(CAST(last_verified_at AS BLOB)) +
          length(CAST(last_run_id AS BLOB)) +
          length(CAST(verification_status AS BLOB))
        ), 0) AS selected_text_bytes
      FROM current_entity
      WHERE source_type = ? AND source_account = ? AND scope = ?
    `).get(scopePlan.sourceType, scopePlan.sourceAccount, scopePlan.scope);

    let scopeMaxRows = 0;
    for (const typePlan of scopePlan.entityTypes.values()) {
      scopeMaxRows += typePlan.maxRows;
      if (!Number.isSafeInteger(scopeMaxRows)) {
        throw bounded("Current-entity scope row ceiling is not safely representable", "bounded_read_scope_contract_violation", details(scopePlan, {
          stage: "preflight",
          resource: "row_count",
        }));
      }
    }
    const scopeRowCount = Number(aggregate.row_count);
    if (!Number.isSafeInteger(scopeRowCount) || scopeRowCount > scopeMaxRows) {
      throw bounded("Current-entity scope exceeds bounded Morning row ceiling", "bounded_read_row_limit_exceeded", details(scopePlan, {
        stage: "preflight",
        resource: "row_count",
        limit: scopeMaxRows,
        observedLowerBound: scopeMaxRows + 1,
      }));
    }

    const scalarMaxima = [
      aggregate.max_entity_type_bytes,
      aggregate.max_entity_key_bytes,
      aggregate.max_content_hash_bytes,
      aggregate.max_first_observed_bytes,
      aggregate.max_last_verified_bytes,
      aggregate.max_last_run_id_bytes,
      aggregate.max_verification_status_bytes,
    ].map(Number);
    if (scalarMaxima.some((value) => value > limits.maxStoreScalarUtf8Bytes)) {
      throw bounded("Current-entity scalar exceeds bounded Morning limit", "bounded_read_store_scalar_limit_exceeded", details(scopePlan, {
        stage: "preflight",
        resource: "store_scalar_utf8_bytes",
        limit: limits.maxStoreScalarUtf8Bytes,
        observedLowerBound: limits.maxStoreScalarUtf8Bytes + 1,
      }));
    }
    if (Number(aggregate.max_evidence_bytes) > limits.maxEvidenceJsonUtf8BytesPerEntity) {
      throw bounded("Current-entity evidence JSON exceeds bounded Morning limit", "bounded_read_evidence_json_limit_exceeded", details(scopePlan, {
        stage: "preflight",
        resource: "evidence_json_utf8_bytes",
        limit: limits.maxEvidenceJsonUtf8BytesPerEntity,
        observedLowerBound: limits.maxEvidenceJsonUtf8BytesPerEntity + 1,
      }));
    }

    const plannedEntityTypeCount = scopePlan.entityTypes.size;
    const groups = db.prepare(`
      SELECT
        entity_type,
        COUNT(*) AS row_count,
        COALESCE(MAX(length(CAST(payload_json AS BLOB))), 0) AS max_payload_bytes
      FROM current_entity
      WHERE source_type = ? AND source_account = ? AND scope = ?
      GROUP BY entity_type
      ORDER BY entity_type
      LIMIT ?
    `).all(scopePlan.sourceType, scopePlan.sourceAccount, scopePlan.scope, plannedEntityTypeCount + 1);
    if (groups.length > plannedEntityTypeCount) {
      throw bounded("Current-entity scope contains more type groups than the bounded plan", "bounded_read_scope_contract_violation", details(scopePlan, {
        stage: "preflight",
        resource: "scope_types",
      }));
    }

    let accountedRows = 0;
    for (const group of groups) {
      const entityType = group.entity_type;
      const typePlan = scopePlan.entityTypes.get(entityType);
      if (!typePlan) {
        throw bounded("Current-entity scope contains an unplanned entity type", "bounded_read_scope_contract_violation", details(scopePlan, {
          stage: "preflight",
          resource: "scope_types",
        }));
      }
      const payloadLimit = effectivePayloadJsonUtf8Limit(typePlan, limits);
      if (Number(group.max_payload_bytes) > payloadLimit) {
        throw bounded("Current-entity payload JSON exceeds bounded Morning limit", "bounded_read_payload_json_limit_exceeded", details(typePlan, {
          stage: "preflight",
          resource: "payload_json_utf8_bytes",
          limit: payloadLimit,
          observedLowerBound: payloadLimit + 1,
        }));
      }
      const count = Number(group.row_count);
      accountedRows += count;
      if (count > typePlan.maxRows) {
        throw bounded("Current-entity type exceeds bounded Morning row ceiling", "bounded_read_row_limit_exceeded", details(typePlan, {
          stage: "preflight",
          resource: "row_count",
          limit: typePlan.maxRows,
          observedLowerBound: typePlan.maxRows + 1,
        }));
      }
      if (typePlan.exactRows !== null && count !== typePlan.exactRows) {
        throw bounded("Current-entity type violates exact bounded Morning cardinality", "bounded_read_scope_contract_violation", details(typePlan, {
          stage: "preflight",
          resource: "row_count",
          limit: typePlan.exactRows,
          observedLowerBound: count,
        }));
      }
    }
    if (accountedRows !== Number(aggregate.row_count)) {
      throw bounded("Current-entity type accounting disagrees with scope count", "bounded_read_snapshot_mismatch", details(scopePlan, {
        stage: "preflight",
        resource: "row_count",
      }));
    }
    for (const typePlan of scopePlan.entityTypes.values()) {
      if (typePlan.exactRows !== null && !groups.some((group) => group.entity_type === typePlan.entityType) && typePlan.exactRows !== 0) {
        throw bounded("Required current-entity type is absent", "bounded_read_scope_contract_violation", details(typePlan, {
          stage: "preflight",
          resource: "row_count",
          limit: typePlan.exactRows,
          observedLowerBound: 0,
        }));
      }
    }

    const selectedTextBytes = Number(aggregate.selected_text_bytes);
    cumulativeBytes += selectedTextBytes;
    if (!Number.isSafeInteger(cumulativeBytes) || cumulativeBytes > limits.maxCurrentEntityReadUtf8Bytes) {
      throw bounded("Current-entity Morning session exceeds cumulative byte ceiling", "bounded_read_bytes_limit_exceeded", {
        stage: "preflight",
        sourceType: "world_state",
        scope: "all_sources",
        entityType: null,
        resource: "current_entity_utf8_bytes",
        limit: limits.maxCurrentEntityReadUtf8Bytes,
        observedLowerBound: limits.maxCurrentEntityReadUtf8Bytes + 1,
      });
    }
    result.set(scopePlan.key, Object.freeze({ rowCount: Number(aggregate.row_count), selectedTextBytes }));
  }

  return Object.freeze({ byScope: result, cumulativeBytes });
}

function preflightNonEntityReads(db, plan, limits) {
  const projections = new Map();
  const checkpoints = new Map();
  const latestRuns = new Map();
  let cumulativeBytes = 0;

  for (const identity of plan.projections) {
    const row = db.prepare(`
      SELECT
        length(CAST(status AS BLOB)) AS status_bytes,
        length(CAST(last_complete_run_id AS BLOB)) AS run_id_bytes,
        length(CAST(updated_at AS BLOB)) AS updated_at_bytes
      FROM projection_scope
      WHERE source_type = ? AND source_account = ? AND scope = ?
    `).get(identity.sourceType, identity.sourceAccount, identity.scope);
    const bytes = row ? sumNullable(row.status_bytes, row.run_id_bytes, row.updated_at_bytes) : 0;
    if (row && [row.status_bytes, row.run_id_bytes, row.updated_at_bytes].some((value) => Number(value) > limits.maxStoreScalarUtf8Bytes)) {
      throw bounded("Projection scalar exceeds bounded Morning limit", "bounded_read_store_scalar_limit_exceeded", details(identity, {
        stage: "preflight",
        resource: "store_scalar_utf8_bytes",
        limit: limits.maxStoreScalarUtf8Bytes,
        observedLowerBound: limits.maxStoreScalarUtf8Bytes + 1,
      }));
    }
    cumulativeBytes = addNonEntityBytes(cumulativeBytes, bytes, limits);
    projections.set(identity.key, Object.freeze({ bytes }));
  }

  for (const identity of plan.checkpoints) {
    const row = db.prepare(`
      SELECT
        length(CAST(cursor_json AS BLOB)) AS cursor_bytes,
        length(CAST(last_complete_run_id AS BLOB)) AS run_id_bytes,
        length(CAST(updated_at AS BLOB)) AS updated_at_bytes
      FROM source_checkpoint
      WHERE source_type = ? AND source_account = ? AND scope = ?
    `).get(identity.sourceType, identity.sourceAccount, identity.scope);
    if (row && Number(row.cursor_bytes) > limits.maxCheckpointCursorJsonUtf8Bytes) {
      throw bounded("Checkpoint JSON exceeds bounded Morning limit", "bounded_read_checkpoint_json_limit_exceeded", details(identity, {
        stage: "preflight",
        resource: "checkpoint_json_utf8_bytes",
        limit: limits.maxCheckpointCursorJsonUtf8Bytes,
        observedLowerBound: limits.maxCheckpointCursorJsonUtf8Bytes + 1,
      }));
    }
    if (row && [row.run_id_bytes, row.updated_at_bytes].some((value) => Number(value) > limits.maxStoreScalarUtf8Bytes)) {
      throw bounded("Checkpoint scalar exceeds bounded Morning limit", "bounded_read_store_scalar_limit_exceeded", details(identity, {
        stage: "preflight",
        resource: "store_scalar_utf8_bytes",
        limit: limits.maxStoreScalarUtf8Bytes,
        observedLowerBound: limits.maxStoreScalarUtf8Bytes + 1,
      }));
    }
    const bytes = row ? sumNullable(row.cursor_bytes, row.run_id_bytes, row.updated_at_bytes) : 0;
    cumulativeBytes = addNonEntityBytes(cumulativeBytes, bytes, limits);
    checkpoints.set(identity.key, Object.freeze({ bytes }));
  }

  for (const identity of plan.latestRuns) {
    const row = db.prepare(`
      SELECT
        length(CAST(id AS BLOB)) AS id_bytes,
        length(CAST(trigger_name AS BLOB)) AS trigger_bytes,
        length(CAST(source_type AS BLOB)) AS source_type_bytes,
        length(CAST(source_account AS BLOB)) AS source_account_bytes,
        length(CAST(scope AS BLOB)) AS scope_bytes,
        length(CAST(operation_mode AS BLOB)) AS operation_mode_bytes,
        length(CAST(status AS BLOB)) AS status_bytes,
        length(CAST(started_at AS BLOB)) AS started_at_bytes,
        length(CAST(finished_at AS BLOB)) AS finished_at_bytes,
        length(CAST(error_code AS BLOB)) AS error_code_bytes,
        length(CAST(stats_json AS BLOB)) AS stats_bytes
      FROM automation_run
      WHERE source_type = ? AND source_account = ? AND scope = ?
        AND status IN ('verified', 'failed')
      ORDER BY started_at DESC, rowid DESC
      LIMIT 1
    `).get(identity.sourceType, identity.sourceAccount, identity.scope);
    if (row && Number(row.stats_bytes) > limits.maxLatestRunStatsJsonUtf8Bytes) {
      throw bounded("Latest-run stats JSON exceeds bounded Morning limit", "bounded_read_run_stats_json_limit_exceeded", details(identity, {
        stage: "preflight",
        resource: "run_stats_json_utf8_bytes",
        limit: limits.maxLatestRunStatsJsonUtf8Bytes,
        observedLowerBound: limits.maxLatestRunStatsJsonUtf8Bytes + 1,
      }));
    }
    const scalarFields = row ? [
      row.id_bytes, row.trigger_bytes, row.source_type_bytes, row.source_account_bytes, row.scope_bytes,
      row.operation_mode_bytes, row.status_bytes, row.started_at_bytes, row.finished_at_bytes, row.error_code_bytes,
    ] : [];
    if (scalarFields.some((value) => value !== null && Number(value) > limits.maxStoreScalarUtf8Bytes)) {
      throw bounded("Latest-run scalar exceeds bounded Morning limit", "bounded_read_store_scalar_limit_exceeded", details(identity, {
        stage: "preflight",
        resource: "store_scalar_utf8_bytes",
        limit: limits.maxStoreScalarUtf8Bytes,
        observedLowerBound: limits.maxStoreScalarUtf8Bytes + 1,
      }));
    }
    const bytes = row ? sumNullable(...scalarFields, row.stats_bytes) : 0;
    cumulativeBytes = addNonEntityBytes(cumulativeBytes, bytes, limits);
    latestRuns.set(identity.key, Object.freeze({ bytes }));
  }

  return Object.freeze({ projections, checkpoints, latestRuns, cumulativeBytes });
}

function readAdmittedCurrentEntityScopes(db, scopes, preflight, limits) {
  const byScope = new Map();
  const byType = new Map();
  let cumulativeNodeBytes = 0;

  for (const scopePlan of scopes) {
    const rows = db.prepare(`
      SELECT
        entity_type, entity_key, content_hash, payload_json, evidence_json,
        first_observed_at, last_verified_at, last_event_id, last_run_id, verification_status,
        length(CAST(entity_type AS BLOB)) AS entity_type_bytes,
        length(CAST(entity_key AS BLOB)) AS entity_key_bytes,
        length(CAST(content_hash AS BLOB)) AS content_hash_bytes,
        length(CAST(payload_json AS BLOB)) AS payload_bytes,
        length(CAST(evidence_json AS BLOB)) AS evidence_bytes,
        length(CAST(first_observed_at AS BLOB)) AS first_observed_bytes,
        length(CAST(last_verified_at AS BLOB)) AS last_verified_bytes,
        length(CAST(last_run_id AS BLOB)) AS last_run_id_bytes,
        length(CAST(verification_status AS BLOB)) AS verification_status_bytes
      FROM current_entity
      WHERE source_type = ? AND source_account = ? AND scope = ?
      ORDER BY entity_type, entity_key
    `).all(scopePlan.sourceType, scopePlan.sourceAccount, scopePlan.scope);

    const expected = preflight.byScope.get(scopePlan.key);
    if (!expected || rows.length !== expected.rowCount) {
      throw bounded("Current-entity row count changed inside bounded read snapshot", "bounded_read_snapshot_mismatch", details(scopePlan, {
        stage: "read",
        resource: "row_count",
      }));
    }

    let scopeNodeBytes = 0;
    const materialized = [];
    const typed = new Map([...scopePlan.entityTypes.keys()].map((entityType) => [entityType, []]));
    for (const row of rows) {
      const typePlan = scopePlan.entityTypes.get(row.entity_type);
      if (!typePlan) {
        throw bounded("Current-entity type changed inside bounded read snapshot", "bounded_read_snapshot_mismatch", details(scopePlan, {
          stage: "read",
          resource: "scope_types",
        }));
      }
      scopeNodeBytes += verifyCurrentEntityRowBytes(row, limits, typePlan);
      const payload = parseBoundedJson(row.payload_json, Number(row.payload_bytes), limits.json, typePlan, "payload_json_utf8_bytes");
      const evidence = parseBoundedJson(row.evidence_json, Number(row.evidence_bytes), limits.json, typePlan, "evidence_json_utf8_bytes");
      const entity = Object.freeze({
        entityType: row.entity_type,
        entityKey: row.entity_key,
        contentHash: row.content_hash,
        payload,
        evidence,
        firstObservedAt: row.first_observed_at,
        lastVerifiedAt: row.last_verified_at,
        lastEventId: Number(row.last_event_id),
        lastRunId: row.last_run_id,
        verificationStatus: row.verification_status,
      });
      materialized.push(entity);
      typed.get(row.entity_type).push(entity);
    }
    if (scopeNodeBytes !== expected.selectedTextBytes) {
      throw bounded("Current-entity byte accounting changed inside bounded read snapshot", "bounded_read_snapshot_mismatch", details(scopePlan, {
        stage: "read",
        resource: "current_entity_utf8_bytes",
      }));
    }
    cumulativeNodeBytes += scopeNodeBytes;
    byScope.set(scopePlan.key, Object.freeze(materialized));
    for (const [entityType, values] of typed) byType.set(typedKey(scopePlan, entityType), Object.freeze(values));
  }

  if (cumulativeNodeBytes !== preflight.cumulativeBytes) {
    throw bounded("Current-entity cumulative byte accounting changed inside bounded read snapshot", "bounded_read_snapshot_mismatch", {
      stage: "read",
      sourceType: "world_state",
      scope: "all_sources",
      entityType: null,
      resource: "current_entity_utf8_bytes",
    });
  }
  return Object.freeze({ byScope, byType });
}

function readAdmittedProjectionScopes(db, identities, preflight, limits) {
  const cache = new Map();
  for (const identity of identities) {
    const row = db.prepare(`
      SELECT
        status, last_complete_run_id, updated_at,
        length(CAST(status AS BLOB)) AS status_bytes,
        length(CAST(last_complete_run_id AS BLOB)) AS run_id_bytes,
        length(CAST(updated_at AS BLOB)) AS updated_at_bytes
      FROM projection_scope
      WHERE source_type = ? AND source_account = ? AND scope = ?
    `).get(identity.sourceType, identity.sourceAccount, identity.scope);
    const expected = preflight.get(identity.key);
    const bytes = row ? sumVerifiedScalars(row, [
      ["status", "status_bytes"],
      ["last_complete_run_id", "run_id_bytes"],
      ["updated_at", "updated_at_bytes"],
    ], limits.maxStoreScalarUtf8Bytes, identity) : 0;
    if (!expected || bytes !== expected.bytes) {
      throw bounded("Projection byte accounting changed inside bounded read snapshot", "bounded_read_snapshot_mismatch", details(identity, {
        stage: "read",
        resource: "non_entity_utf8_bytes",
      }));
    }
    cache.set(identity.key, row ? Object.freeze({
      status: row.status,
      lastCompleteRunId: row.last_complete_run_id,
      updatedAt: row.updated_at,
    }) : Object.freeze({ status: "uninitialized", lastCompleteRunId: null, updatedAt: null }));
  }
  return cache;
}

function readAdmittedCheckpoints(db, identities, preflight, limits) {
  const cache = new Map();
  for (const identity of identities) {
    const row = db.prepare(`
      SELECT
        cursor_json, last_complete_run_id, updated_at,
        length(CAST(cursor_json AS BLOB)) AS cursor_bytes,
        length(CAST(last_complete_run_id AS BLOB)) AS run_id_bytes,
        length(CAST(updated_at AS BLOB)) AS updated_at_bytes
      FROM source_checkpoint
      WHERE source_type = ? AND source_account = ? AND scope = ?
    `).get(identity.sourceType, identity.sourceAccount, identity.scope);
    const expected = preflight.get(identity.key);
    let bytes = 0;
    if (row) {
      bytes += verifySqlUtf8(row.cursor_json, row.cursor_bytes, limits.maxCheckpointCursorJsonUtf8Bytes, identity, "checkpoint_json_utf8_bytes");
      bytes += verifySqlUtf8(row.last_complete_run_id, row.run_id_bytes, limits.maxStoreScalarUtf8Bytes, identity, "store_scalar_utf8_bytes");
      bytes += verifySqlUtf8(row.updated_at, row.updated_at_bytes, limits.maxStoreScalarUtf8Bytes, identity, "store_scalar_utf8_bytes");
    }
    if (!expected || bytes !== expected.bytes) {
      throw bounded("Checkpoint byte accounting changed inside bounded read snapshot", "bounded_read_snapshot_mismatch", details(identity, {
        stage: "read",
        resource: "non_entity_utf8_bytes",
      }));
    }
    cache.set(identity.key, row ? Object.freeze({
      cursor: parseBoundedJson(row.cursor_json, Number(row.cursor_bytes), limits.json, identity, "checkpoint_json_utf8_bytes"),
      lastCompleteRunId: row.last_complete_run_id,
      updatedAt: row.updated_at,
    }) : null);
  }
  return cache;
}

function readAdmittedLatestRuns(db, identities, preflight, limits) {
  const cache = new Map();
  for (const identity of identities) {
    const row = db.prepare(`
      SELECT
        id, trigger_name, source_type, source_account, scope, operation_mode, status,
        started_at, finished_at, error_code, stats_json,
        length(CAST(id AS BLOB)) AS id_bytes,
        length(CAST(trigger_name AS BLOB)) AS trigger_bytes,
        length(CAST(source_type AS BLOB)) AS source_type_bytes,
        length(CAST(source_account AS BLOB)) AS source_account_bytes,
        length(CAST(scope AS BLOB)) AS scope_bytes,
        length(CAST(operation_mode AS BLOB)) AS operation_mode_bytes,
        length(CAST(status AS BLOB)) AS status_bytes,
        length(CAST(started_at AS BLOB)) AS started_at_bytes,
        length(CAST(finished_at AS BLOB)) AS finished_at_bytes,
        length(CAST(error_code AS BLOB)) AS error_code_bytes,
        length(CAST(stats_json AS BLOB)) AS stats_bytes
      FROM automation_run
      WHERE source_type = ? AND source_account = ? AND scope = ?
        AND status IN ('verified', 'failed')
      ORDER BY started_at DESC, rowid DESC
      LIMIT 1
    `).get(identity.sourceType, identity.sourceAccount, identity.scope);
    const expected = preflight.get(identity.key);
    let bytes = 0;
    if (row) {
      for (const [field, byteField] of [
        ["id", "id_bytes"],
        ["trigger_name", "trigger_bytes"],
        ["source_type", "source_type_bytes"],
        ["source_account", "source_account_bytes"],
        ["scope", "scope_bytes"],
        ["operation_mode", "operation_mode_bytes"],
        ["status", "status_bytes"],
        ["started_at", "started_at_bytes"],
        ["finished_at", "finished_at_bytes"],
        ["error_code", "error_code_bytes"],
      ]) bytes += verifySqlUtf8(row[field], row[byteField], limits.maxStoreScalarUtf8Bytes, identity, "store_scalar_utf8_bytes");
      bytes += verifySqlUtf8(row.stats_json, row.stats_bytes, limits.maxLatestRunStatsJsonUtf8Bytes, identity, "run_stats_json_utf8_bytes");
    }
    if (!expected || bytes !== expected.bytes) {
      throw bounded("Latest-run byte accounting changed inside bounded read snapshot", "bounded_read_snapshot_mismatch", details(identity, {
        stage: "read",
        resource: "non_entity_utf8_bytes",
      }));
    }
    cache.set(identity.key, row ? Object.freeze({
      id: row.id,
      triggerName: row.trigger_name,
      sourceType: row.source_type,
      sourceAccount: row.source_account,
      scope: row.scope,
      operationMode: row.operation_mode,
      status: row.status,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      errorCode: row.error_code,
      stats: parseBoundedJson(row.stats_json || "{}", Number(row.stats_bytes), limits.json, identity, "run_stats_json_utf8_bytes"),
    }) : null);
  }
  return cache;
}

function boundedSessionFacade({ plan, currentCache, projectionCache, checkpointCache, latestRunCache }) {
  const projectionKeys = new Set(plan.projections.map((item) => item.key));
  const checkpointKeys = new Set(plan.checkpoints.map((item) => item.key));
  const latestRunKeys = new Set(plan.latestRuns.map((item) => item.key));
  const scopeKeys = new Set(plan.currentEntityScopes.map((item) => item.key));
  const typeKeys = new Set();
  for (const scopePlan of plan.currentEntityScopes) {
    for (const entityType of scopePlan.entityTypes.keys()) typeKeys.add(typedKey(scopePlan, entityType));
  }

  return Object.freeze({
    databaseReadOnly: true,
    boundedMorningSession: true,
    getProjectionScope(identity) {
      const key = identityKey(identity);
      if (!projectionKeys.has(key)) throw unplanned(identity, "projection_scope");
      return projectionCache.get(key);
    },
    getCheckpoint(identity) {
      const key = identityKey(identity);
      if (!checkpointKeys.has(key)) throw unplanned(identity, "source_checkpoint");
      return checkpointCache.get(key);
    },
    getCurrentEntities({ sourceType, sourceAccount, scope, entityType = null }) {
      const identity = { sourceType, sourceAccount, scope };
      const scopeKey = identityKey(identity);
      if (!scopeKeys.has(scopeKey)) throw unplanned(identity, "current_entity");
      if (entityType === null) return currentCache.byScope.get(scopeKey);
      const key = typedKey(identity, entityType);
      if (!typeKeys.has(key)) throw unplanned({ ...identity, entityType }, "current_entity");
      return currentCache.byType.get(key);
    },
    getLatestRunForScope(identity) {
      const key = identityKey(identity);
      if (!latestRunKeys.has(key)) throw unplanned(identity, "automation_run");
      return latestRunCache.get(key);
    },
  });
}

function normalizeBoundedReadPlan(plan) {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    throw bounded("Bounded read plan is required", "bounded_read_scope_contract_violation", { stage: "preflight", resource: "scope_types" });
  }
  const currentEntities = arrayField(plan.currentEntities, "currentEntities").map((entry) => {
    const identity = normalizeIdentity(entry);
    if (typeof entry.entityType !== "string" || entry.entityType.length === 0) {
      throw bounded("Current-entity plan requires entityType", "bounded_read_scope_contract_violation", { stage: "preflight", resource: "scope_types" });
    }
    if (!Number.isSafeInteger(entry.maxRows) || entry.maxRows < 0) {
      throw bounded("Current-entity plan requires a finite row ceiling", "bounded_read_scope_contract_violation", details(entry, { stage: "preflight", resource: "row_count" }));
    }
    const exactRows = entry.exactRows === undefined || entry.exactRows === null ? null : entry.exactRows;
    if (exactRows !== null && (!Number.isSafeInteger(exactRows) || exactRows < 0 || exactRows > entry.maxRows)) {
      throw bounded("Current-entity exact row contract is invalid", "bounded_read_scope_contract_violation", details(entry, { stage: "preflight", resource: "row_count" }));
    }
    return Object.freeze({ ...identity, entityType: entry.entityType, maxRows: entry.maxRows, exactRows });
  });

  const scopeMap = new Map();
  for (const entry of currentEntities) {
    let scopePlan = scopeMap.get(entry.key);
    if (!scopePlan) {
      scopePlan = { key: entry.key, sourceType: entry.sourceType, sourceAccount: entry.sourceAccount, scope: entry.scope, entityTypes: new Map() };
      scopeMap.set(entry.key, scopePlan);
    }
    if (scopePlan.entityTypes.has(entry.entityType)) {
      throw bounded("Duplicate current-entity plan entry", "bounded_read_scope_contract_violation", details(entry, { stage: "preflight", resource: "scope_types" }));
    }
    scopePlan.entityTypes.set(entry.entityType, entry);
  }

  const currentEntityScopes = [...scopeMap.values()].map((entry) => Object.freeze({ ...entry, entityTypes: entry.entityTypes }));
  return Object.freeze({
    currentEntityScopes: Object.freeze(currentEntityScopes),
    projections: normalizeIdentityList(plan.projections),
    checkpoints: normalizeIdentityList(plan.checkpoints),
    latestRuns: normalizeIdentityList(plan.latestRuns),
  });
}

function normalizeBoundedReadLimits(limits) {
  if (!limits || typeof limits !== "object" || Array.isArray(limits)) {
    throw bounded("Bounded read limits are required", "bounded_read_scope_contract_violation", { stage: "preflight", resource: "read" });
  }
  const names = [
    "maxStoreScalarUtf8Bytes", "maxPayloadJsonUtf8BytesPerEntity", "maxSourceCapabilitySnapshotPayloadJsonUtf8Bytes",
    "maxEvidenceJsonUtf8BytesPerEntity", "maxCheckpointCursorJsonUtf8Bytes", "maxLatestRunStatsJsonUtf8Bytes",
    "maxCurrentEntityReadUtf8Bytes", "maxNonEntityWorldStateReadUtf8Bytes",
  ];
  const normalized = {};
  for (const name of names) {
    if (!Number.isSafeInteger(limits[name]) || limits[name] < 0) {
      throw bounded("Bounded read limit is invalid", "bounded_read_scope_contract_violation", { stage: "preflight", resource: "read" });
    }
    normalized[name] = limits[name];
  }
  normalized.json = normalizeJsonLimits(limits.json);
  return Object.freeze(normalized);
}

function normalizeJsonLimits(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw bounded("Decoded JSON limits are required", "bounded_read_scope_contract_violation", { stage: "preflight", resource: "json_structure" });
  }
  const result = {};
  for (const name of ["maxDepth", "maxVisitedNodes", "maxObjectKeys", "maxArrayLength", "maxKeyUtf8Bytes", "maxStringUtf8Bytes"]) {
    if (!Number.isSafeInteger(value[name]) || value[name] < 0) {
      throw bounded("Decoded JSON limit is invalid", "bounded_read_scope_contract_violation", { stage: "preflight", resource: "json_structure" });
    }
    result[name] = value[name];
  }
  return Object.freeze(result);
}

function normalizeIdentityList(value) {
  const seen = new Set();
  const output = [];
  for (const entry of arrayField(value, "identity list")) {
    const identity = normalizeIdentity(entry);
    if (seen.has(identity.key)) continue;
    seen.add(identity.key);
    output.push(identity);
  }
  return Object.freeze(output);
}

function normalizeIdentity(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || typeof value.sourceType !== "string" || value.sourceType.length === 0
    || typeof value.sourceAccount !== "string" || value.sourceAccount.length === 0
    || typeof value.scope !== "string" || value.scope.length === 0) {
    throw bounded("Bounded read identity is invalid", "bounded_read_scope_contract_violation", { stage: "preflight", resource: "scope_types" });
  }
  return Object.freeze({ sourceType: value.sourceType, sourceAccount: value.sourceAccount, scope: value.scope, key: identityKey(value) });
}

function verifyCurrentEntityRowBytes(row, limits, typePlan) {
  let total = 0;
  for (const [field, byteField] of [
    ["entity_type", "entity_type_bytes"], ["entity_key", "entity_key_bytes"], ["content_hash", "content_hash_bytes"],
    ["first_observed_at", "first_observed_bytes"], ["last_verified_at", "last_verified_bytes"],
    ["last_run_id", "last_run_id_bytes"], ["verification_status", "verification_status_bytes"],
  ]) total += verifySqlUtf8(row[field], row[byteField], limits.maxStoreScalarUtf8Bytes, typePlan, "store_scalar_utf8_bytes");
  total += verifySqlUtf8(
    row.payload_json,
    row.payload_bytes,
    effectivePayloadJsonUtf8Limit(typePlan, limits),
    typePlan,
    "payload_json_utf8_bytes",
  );
  total += verifySqlUtf8(row.evidence_json, row.evidence_bytes, limits.maxEvidenceJsonUtf8BytesPerEntity, typePlan, "evidence_json_utf8_bytes");
  return total;
}

function effectivePayloadJsonUtf8Limit(identity, limits) {
  return identity?.sourceType === "vu_moodle"
    && identity?.scope === "source_capabilities"
    && identity?.entityType === "source_capability_snapshot"
    ? limits.maxSourceCapabilitySnapshotPayloadJsonUtf8Bytes
    : limits.maxPayloadJsonUtf8BytesPerEntity;
}

function sumVerifiedScalars(row, pairs, limit, identity) {
  let total = 0;
  for (const [field, byteField] of pairs) total += verifySqlUtf8(row[field], row[byteField], limit, identity, "store_scalar_utf8_bytes");
  return total;
}

function verifySqlUtf8(value, sqlBytes, limit, identity, resource) {
  if (value === null || value === undefined) {
    if (sqlBytes !== null && sqlBytes !== undefined) {
      throw bounded("SQLite/Node null byte accounting mismatch", "bounded_read_snapshot_mismatch", details(identity, { stage: "read", resource }));
    }
    return 0;
  }
  if (typeof value !== "string") {
    throw bounded("Bounded TEXT material is not a string", "bounded_read_snapshot_mismatch", details(identity, { stage: "read", resource }));
  }
  const nodeBytes = Buffer.byteLength(value, "utf8");
  if (nodeBytes !== Number(sqlBytes)) {
    throw bounded("SQLite/Node UTF-8 byte accounting mismatch", "bounded_read_snapshot_mismatch", details(identity, { stage: "read", resource }));
  }
  if (nodeBytes > limit) {
    throw bounded("Bounded TEXT material exceeded its admitted byte ceiling", "bounded_read_snapshot_mismatch", details(identity, {
      stage: "read", resource, limit, observedLowerBound: limit + 1,
    }));
  }
  return nodeBytes;
}

function parseBoundedJson(text, sqlBytes, jsonLimits, identity, resource) {
  if (Buffer.byteLength(text, "utf8") !== Number(sqlBytes)) {
    throw bounded("SQLite/Node UTF-8 byte accounting mismatch", "bounded_read_snapshot_mismatch", details(identity, { stage: "read", resource }));
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw bounded("Stored bounded JSON is malformed", "bounded_read_json_invalid", details(identity, { stage: "parse", resource }), cause);
  }
  admitDecodedJson(value, jsonLimits, identity);
  return value;
}

function admitDecodedJson(root, limits, identity) {
  const stack = [{ value: root, depth: 0 }];
  let visited = 0;
  while (stack.length > 0) {
    const entry = stack.pop();
    visited += 1;
    if (visited > limits.maxVisitedNodes) throw jsonStructure(identity, "json_nodes", limits.maxVisitedNodes);
    if (entry.depth > limits.maxDepth) throw jsonStructure(identity, "json_depth", limits.maxDepth);
    const value = entry.value;
    if (typeof value === "string") {
      if (Buffer.byteLength(value, "utf8") > limits.maxStringUtf8Bytes) throw jsonStructure(identity, "json_string_utf8_bytes", limits.maxStringUtf8Bytes);
      continue;
    }
    if (value === null || typeof value !== "object") continue;
    if (Array.isArray(value)) {
      if (value.length > limits.maxArrayLength) throw jsonStructure(identity, "json_array_length", limits.maxArrayLength);
      for (let index = value.length - 1; index >= 0; index -= 1) stack.push({ value: value[index], depth: entry.depth + 1 });
      continue;
    }
    const keys = Object.keys(value);
    if (keys.length > limits.maxObjectKeys) throw jsonStructure(identity, "json_object_keys", limits.maxObjectKeys);
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      const key = keys[index];
      if (Buffer.byteLength(key, "utf8") > limits.maxKeyUtf8Bytes) throw jsonStructure(identity, "json_key_utf8_bytes", limits.maxKeyUtf8Bytes);
      stack.push({ value: value[key], depth: entry.depth + 1 });
    }
  }
}

function jsonStructure(identity, resource, limit) {
  return bounded("Decoded JSON exceeds bounded Morning structural domain", "bounded_read_json_structure_limit_exceeded", details(identity, {
    stage: "json_structure", resource, limit, observedLowerBound: limit + 1,
  }));
}

function addNonEntityBytes(current, added, limits) {
  const next = current + added;
  if (!Number.isSafeInteger(next) || next > limits.maxNonEntityWorldStateReadUtf8Bytes) {
    throw bounded("Non-entity Morning session exceeds cumulative byte ceiling", "bounded_read_bytes_limit_exceeded", {
      stage: "preflight",
      sourceType: "world_state",
      scope: "all_sources",
      entityType: null,
      resource: "non_entity_utf8_bytes",
      limit: limits.maxNonEntityWorldStateReadUtf8Bytes,
      observedLowerBound: limits.maxNonEntityWorldStateReadUtf8Bytes + 1,
    });
  }
  return next;
}

function sumNullable(...values) {
  return values.reduce((total, value) => total + (value === null || value === undefined ? 0 : Number(value)), 0);
}

function arrayField(value, name) {
  if (!Array.isArray(value)) {
    throw bounded(`${name} must be an array`, "bounded_read_scope_contract_violation", { stage: "preflight", resource: "scope_types" });
  }
  return value;
}

function identityKey({ sourceType, sourceAccount, scope }) {
  return `${sourceType}\u0000${sourceAccount}\u0000${scope}`;
}

function typedKey(identity, entityType) {
  return `${identityKey(identity)}\u0000${entityType}`;
}

function unplanned(identity, resource) {
  return bounded("Bounded Morning session rejected an unplanned read", "bounded_read_scope_contract_violation", details(identity, {
    stage: "read",
    resource,
  }));
}

function details(identity, extra = {}) {
  return {
    sourceType: typeof identity?.sourceType === "string" ? identity.sourceType : null,
    scope: typeof identity?.scope === "string" ? identity.scope : null,
    entityType: typeof identity?.entityType === "string" ? identity.entityType : null,
    ...extra,
  };
}

function bounded(message, code, detailsValue, cause = undefined) {
  return new BoundedReadSessionError(message, code, detailsValue, cause);
}