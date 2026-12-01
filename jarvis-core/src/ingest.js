import { randomUUID } from "node:crypto";
import { canonicalJson, sha256 } from "./canonical.js";

export class IngestionError extends Error {
  constructor(message, code = "ingestion_error", cause) {
    super(message, { cause });
    this.name = "IngestionError";
    this.code = code;
  }
}

export async function runIngestion({
  store,
  adapter,
  config,
  logger,
  scope,
  triggerName = "manual",
  now = () => new Date(),
  createId = randomUUID,
}) {
  validateAdapter(adapter);
  const runId = createId();
  const startedAt = now().toISOString();
  const common = {
    id: runId,
    triggerName,
    sourceType: adapter.sourceType,
    sourceAccount: adapter.sourceAccount,
    scope,
    operationMode: config.operationMode,
    startedAt,
  };
  store.startRun(common);

  if (config.operationMode === "halt") {
    store.finishRun({ id: runId, status: "blocked", finishedAt: now().toISOString(), errorCode: "safe_mode_halt" });
    logger.warn("ingestion_blocked", { run_id: runId, reason: "safe_mode_halt" });
    return { runId, status: "blocked", inserted: 0, duplicates: 0 };
  }
  if (config.operationMode !== "read_only" || adapter.readOnly !== true) {
    store.finishRun({ id: runId, status: "blocked", finishedAt: now().toISOString(), errorCode: "policy_denied" });
    throw new IngestionError("Connector is not permitted by the read-only policy", "policy_denied");
  }

  const lockKey = `${adapter.sourceType}:${adapter.sourceAccount}:${scope}`;
  if (!store.acquireLock({ lockKey, runId, acquiredAt: startedAt })) {
    store.finishRun({ id: runId, status: "blocked", finishedAt: now().toISOString(), errorCode: "scope_locked" });
    return { runId, status: "blocked", inserted: 0, duplicates: 0 };
  }

  logger.info("ingestion_started", { run_id: runId, source: adapter.sourceType, scope });
  try {
    const previousCheckpoint = store.getCheckpoint({
      sourceType: adapter.sourceType,
      sourceAccount: adapter.sourceAccount,
      scope,
    });
    const observedAt = now().toISOString();
    const result = await adapter.read({ scope, checkpoint: previousCheckpoint?.cursor || null });
    if (!result || result.complete !== true || !Array.isArray(result.items)) {
      throw new IngestionError("Adapter did not return a complete scope", "incomplete_scope");
    }

    const events = result.items.map((item) => normalizeEvent(item, {
      sourceType: adapter.sourceType,
      sourceAccount: adapter.sourceAccount,
      scope,
    }));
    const finishedAt = now().toISOString();
    const committed = store.commitCompleteScope({
      runId,
      sourceType: adapter.sourceType,
      sourceAccount: adapter.sourceAccount,
      scope,
      observedAt,
      cursor: result.cursor || { observed_at: observedAt },
      events,
      finalizeRun: { finishedAt, lockKey },
    });
    const { runFinalized = false, ...stats } = committed;
    if (!runFinalized) {
      store.finishRun({ id: runId, status: "verified", finishedAt, stats });
    }
    logger.info("ingestion_verified", { run_id: runId, ...stats });
    return { runId, status: "verified", ...stats };
  } catch (cause) {
    const error = cause instanceof IngestionError
      ? cause
      : new IngestionError("Connector read failed", cause?.code || "connector_failure", cause);
    const failedAt = now().toISOString();
    try {
      store.markProjectionStale({
        sourceType: adapter.sourceType,
        sourceAccount: adapter.sourceAccount,
        scope,
        updatedAt: failedAt,
      });
    } catch (projectionError) {
      logger.error("projection_stale_mark_failed", {
        run_id: runId,
        message: projectionError?.message || "Projection stale mark failed",
      });
    }
    store.finishRun({ id: runId, status: "failed", finishedAt: failedAt, errorCode: error.code });
    logger.error("ingestion_failed", { run_id: runId, error_code: error.code, message: error.message });
    throw error;
  } finally {
    store.releaseLock(lockKey, runId);
  }
}

function normalizeEvent(item, context) {
  if (!item || typeof item.entityType !== "string" || typeof item.entityKey !== "string") {
    throw new IngestionError("Adapter item lacks entityType or entityKey", "invalid_adapter_item");
  }
  const preserveVerification = item.preserveVerification === true;
  const recordVerificationEvent = item.recordVerificationEvent === true;
  if (preserveVerification && recordVerificationEvent) {
    throw new IngestionError(
      "Adapter item cannot preserve and renew verification in the same read",
      "invalid_adapter_item",
    );
  }
  const payloadJson = canonicalJson(item.payload);
  const contentHash = sha256(payloadJson);
  const fingerprint = sha256({
    ...context,
    entityType: item.entityType,
    entityKey: item.entityKey,
    contentHash,
  });
  return {
    entityType: item.entityType,
    entityKey: item.entityKey,
    contentHash,
    fingerprint,
    payloadJson,
    evidenceJson: canonicalJson(item.evidence || {}),
    preserveVerification,
    recordVerificationEvent,
  };
}

function validateAdapter(adapter) {
  if (!adapter || typeof adapter.read !== "function" || !adapter.sourceType || !adapter.sourceAccount) {
    throw new IngestionError("Invalid connector adapter", "invalid_adapter");
  }
}
