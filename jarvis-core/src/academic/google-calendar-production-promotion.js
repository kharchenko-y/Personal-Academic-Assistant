import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createVerifiedSnapshot } from "../backup.js";
import { canonicalJson, sha256 } from "../canonical.js";
import { verifyReplay } from "../replay.js";
import { computeWorldStateDurableFingerprint } from "../world-state-durable-fingerprint.js";
import {
  acquireWorldStateReadLease,
  assertWorldStateOwnerProofOrUnowned,
  assertWorldStatePublicationInspection,
  assertWorldStatePublicationReady,
  WorldStateOwnershipError,
} from "../world-state-access-ownership.js";
import { verifyGoogleCalendarStageAfterExecution } from "./google-calendar-stage.js";

export const GOOGLE_CALENDAR_PROMOTION_VERSION = "google-calendar-production-promotion-v1";
export const GOOGLE_CALENDAR_PROMOTION_MANIFEST_SUFFIX = ".calendar-promotion.json";

const STAGE_MANIFEST_VERSION = "google-calendar-stage-v1";
const EXPECTED_SCHEMA_VERSION = 3;
const ACCOUNT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const CALENDAR_CREDENTIAL_NAMES = Object.freeze([
  "GOOGLE_CALENDAR_ACCESS_TOKEN",
  "GOOGLE_OAUTH_CLIENT_ID",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "GOOGLE_CALENDAR_REFRESH_TOKEN",
]);
const WRITE_AUTHORITY_NAMES = Object.freeze([
  "JARVIS_EXTERNAL_WRITE_AUTHORIZED",
  "JARVIS_ALLOW_WRITES",
  "JARVIS_ALLOW_EXTERNAL_WRITES",
]);

export class GoogleCalendarPromotionError extends Error {
  constructor(message, code = "google_calendar_promotion_error", cause) {
    super(message, { cause });
    this.name = "GoogleCalendarPromotionError";
    this.code = code;
  }
}

export function assertGoogleCalendarPromotionOfflineBoundary(env = process.env) {
  if (env.JARVIS_OPERATION_MODE !== "halt") {
    throw new GoogleCalendarPromotionError("Calendar production promotion requires halt mode", "unsafe_operation_mode");
  }
  if (env.JARVIS_ALLOW_NETWORK !== "false") {
    throw new GoogleCalendarPromotionError("Calendar production promotion requires disabled networking", "network_not_disabled");
  }
  if (CALENDAR_CREDENTIAL_NAMES.some((name) => hasValue(env[name]))) {
    throw new GoogleCalendarPromotionError("Calendar provider credentials are forbidden during promotion", "provider_credentials_present");
  }
  if (WRITE_AUTHORITY_NAMES.some((name) => hasTruthyValue(env[name]))) {
    throw new GoogleCalendarPromotionError("External write authority is forbidden during Calendar promotion", "external_write_authorized");
  }
}

export async function prepareGoogleCalendarProductionPromotion({
  sourcePath,
  stagePath,
  stageManifestPath = null,
  backupPath,
  candidatePath,
  promotionManifestPath = null,
  account = "default",
  nowUnix = Math.floor(Date.now() / 1000),
  ownerProof = null,
} = {}) {
  const paths = normalizePreparationPaths({
    sourcePath,
    stagePath,
    stageManifestPath,
    backupPath,
    candidatePath,
    promotionManifestPath,
    nowUnix,
  });
  validateAccount(account);
  requirePromotionOwnership(paths.sourcePath, ownerProof, null, false);
  if (!Number.isInteger(nowUnix) || nowUnix < 0) {
    throw new GoogleCalendarPromotionError("Promotion preparation time is invalid", "invalid_promotion_time");
  }
  for (const target of [paths.backupPath, paths.candidatePath, paths.originalArchivePath, paths.failedCandidatePath, paths.promotionManifestPath]) {
    if (fs.existsSync(target)) {
      throw new GoogleCalendarPromotionError("Promotion artifact already exists", "promotion_artifact_exists");
    }
  }

  const stageBinding = readStageBindingManifest(paths.stageManifestPath);
  if (!samePath(stageBinding.sourcePath, paths.sourcePath) || !samePath(stageBinding.stagePath, paths.stagePath)) {
    throw new GoogleCalendarPromotionError("Stage manifest is not bound to the requested production source/stage", "stage_binding_mismatch");
  }

  const stageVerification = verifyGoogleCalendarStageAfterExecution({
    stagePath: paths.stagePath,
    manifestPath: paths.stageManifestPath,
    account,
  });
  if (stageVerification.status !== "verified_stage_evidence") {
    throw new GoogleCalendarPromotionError("Calendar stage is not verified promotion evidence", "stage_not_verified");
  }

  const sourceReplay = requireMatchedReplay(paths.sourcePath, "source_replay_mismatch");
  const sourceDurableFingerprint = computeWorldStateDurableFingerprint(paths.sourcePath);
  if (sourceDurableFingerprint !== stageBinding.sourceDurableFingerprint) {
    throw new GoogleCalendarPromotionError(
      "Production durable base changed after Calendar stage creation",
      "source_durable_base_changed",
    );
  }
  const stageReplay = requireMatchedReplay(paths.stagePath, "stage_replay_mismatch");
  const sourceNonCalendarDigest = durableNonCalendarDigest(paths.sourcePath);
  const stageNonCalendarDigest = durableNonCalendarDigest(paths.stagePath);
  if (sourceNonCalendarDigest !== stageNonCalendarDigest) {
    throw new GoogleCalendarPromotionError("Stage modified non-Calendar durable state", "non_calendar_state_changed");
  }

  const backup = await createVerifiedSnapshot({
    sourcePath: paths.sourcePath,
    targetPath: paths.backupPath,
    replace: false,
    ownerProof,
  });
  const candidate = await createVerifiedSnapshot({
    sourcePath: paths.stagePath,
    targetPath: paths.candidatePath,
    replace: false,
    ownerProof,
  });
  const backupReplay = requireMatchedReplay(paths.backupPath, "backup_replay_mismatch");
  const candidateReplay = requireMatchedReplay(paths.candidatePath, "candidate_replay_mismatch");
  requireReplayEqual(sourceReplay, backupReplay, "backup_source_digest_mismatch");
  if (computeWorldStateDurableFingerprint(paths.backupPath) !== sourceDurableFingerprint) {
    throw new GoogleCalendarPromotionError(
      "Production backup does not match the complete durable source base",
      "backup_durable_base_mismatch",
    );
  }
  requireReplayEqual(stageReplay, candidateReplay, "candidate_stage_digest_mismatch");

  const candidateNonCalendarDigest = durableNonCalendarDigest(paths.candidatePath);
  if (candidateNonCalendarDigest !== sourceNonCalendarDigest) {
    throw new GoogleCalendarPromotionError("Promotion candidate changed non-Calendar durable state", "non_calendar_state_changed");
  }

  assertNoPendingSqliteWalFrames(paths.sourcePath);
  assertNoPendingSqliteWalFrames(paths.candidatePath);

  const manifest = Object.freeze({
    version: GOOGLE_CALENDAR_PROMOTION_VERSION,
    createdAtUnix: nowUnix,
    account,
    sourcePath: paths.sourcePath,
    stagePath: paths.stagePath,
    stageManifestPath: paths.stageManifestPath,
    backupPath: paths.backupPath,
    candidatePath: paths.candidatePath,
    originalArchivePath: paths.originalArchivePath,
    failedCandidatePath: paths.failedCandidatePath,
    sourceExpectedDigest: sourceReplay.expectedDigest,
    sourceActualDigest: sourceReplay.actualDigest,
    sourceDurableFingerprint,
    stageExpectedDigest: stageReplay.expectedDigest,
    stageActualDigest: stageReplay.actualDigest,
    backupExpectedDigest: backupReplay.expectedDigest,
    backupActualDigest: backupReplay.actualDigest,
    candidateExpectedDigest: candidateReplay.expectedDigest,
    candidateActualDigest: candidateReplay.actualDigest,
    nonCalendarDigest: sourceNonCalendarDigest,
    schemaVersion: backup.snapshot.schemaVersion,
    registryCount: stageVerification.registryCount,
    occurrenceCount: stageVerification.occurrenceCount,
  });
  writeExclusiveJson(paths.promotionManifestPath, manifest);

  return Object.freeze({
    version: GOOGLE_CALENDAR_PROMOTION_VERSION,
    status: "promotion_candidate_verified",
    account,
    schemaVersion: manifest.schemaVersion,
    registryCount: manifest.registryCount,
    occurrenceCount: manifest.occurrenceCount,
    sourceReplayMatched: true,
    stageReplayMatched: true,
    backupReplayMatched: true,
    candidateReplayMatched: true,
    sourceBackupDigestMatch: true,
    stageCandidateDigestMatch: true,
    nonCalendarStateUnchanged: true,
    productionBackupCreated: true,
    promotionCandidateCreated: true,
    promotionManifestCreated: true,
    databaseIntegrity: "ok",
    activeLocks: 0,
    networkUsed: false,
    providerClientInstantiated: false,
    credentialsLoaded: false,
    providerContentRead: false,
    externalWriteAuthorized: false,
    calendarWriteAuthorized: false,
    productionWorldStateMutated: false,
    promotionApplyAuthorized: false,
  });
}

export function executeGoogleCalendarProductionPromotion({
  promotionManifestPath,
  ownerProof = null,
  publicationBarrierId = null,
  expectedManifestBinding = null,
} = {}) {
  const manifestPath = normalizeAbsolutePath(promotionManifestPath, "promotionManifestPath");
  const manifest = readPromotionManifest(manifestPath, expectedManifestBinding);
  validateManifestFiles(manifest);
  const ownership = requirePromotionOwnership(
    manifest.sourcePath,
    ownerProof,
    publicationBarrierId,
    true,
  );
  if (expectedManifestBinding !== null && ownership.owned !== true) {
    throw new GoogleCalendarPromotionError(
      "Bound publication requires the exact owned production source",
      "publication_owner_required",
    );
  }
  const sourceAccess = ownership.owned
    ? { ownerProof, publicationBarrierId }
    : {};

  const sourceReplay = requireMatchedReplay(manifest.sourcePath, "source_replay_mismatch", sourceAccess);
  const stageReplay = requireMatchedReplay(manifest.stagePath, "stage_replay_mismatch");
  const backupReplay = requireMatchedReplay(manifest.backupPath, "backup_replay_mismatch");
  const candidateReplay = requireMatchedReplay(manifest.candidatePath, "candidate_replay_mismatch");
  requireManifestReplay(sourceReplay, manifest.sourceExpectedDigest, manifest.sourceActualDigest, "source_changed_after_promotion_preflight");
  if (computeWorldStateDurableFingerprint(manifest.sourcePath, sourceAccess) !== manifest.sourceDurableFingerprint) {
    throw new GoogleCalendarPromotionError(
      "Production durable base changed after Calendar promotion preflight",
      "source_durable_base_changed",
    );
  }
  requireManifestReplay(stageReplay, manifest.stageExpectedDigest, manifest.stageActualDigest, "stage_changed_after_promotion_preflight");
  requireManifestReplay(backupReplay, manifest.backupExpectedDigest, manifest.backupActualDigest, "backup_changed_after_promotion_preflight");
  requireManifestReplay(candidateReplay, manifest.candidateExpectedDigest, manifest.candidateActualDigest, "candidate_changed_after_promotion_preflight");

  if (durableNonCalendarDigest(manifest.sourcePath, sourceAccess) !== manifest.nonCalendarDigest
    || durableNonCalendarDigest(manifest.stagePath) !== manifest.nonCalendarDigest
    || durableNonCalendarDigest(manifest.candidatePath) !== manifest.nonCalendarDigest) {
    throw new GoogleCalendarPromotionError("Non-Calendar durable state changed after promotion preflight", "non_calendar_state_changed");
  }
  if (expectedManifestBinding !== null
    && computeWorldStateDurableFingerprint(manifest.candidatePath) !== expectedManifestBinding.candidateDurableFingerprint) {
    throw new GoogleCalendarPromotionError(
      "Promotion candidate complete durable state changed after binding",
      "candidate_durable_changed_after_binding",
    );
  }
  assertNoPendingSqliteWalFrames(manifest.sourcePath);
  assertNoPendingSqliteWalFrames(manifest.candidatePath);
  if (fs.existsSync(manifest.originalArchivePath) || fs.existsSync(manifest.failedCandidatePath)) {
    throw new GoogleCalendarPromotionError("Promotion recovery path already exists", "promotion_artifact_exists");
  }

  removeInertSqliteSidecars(manifest.sourcePath);
  removeInertSqliteSidecars(manifest.candidatePath);

  let sourceArchived = false;
  let candidateInstalled = false;
  try {
    fs.renameSync(manifest.sourcePath, manifest.originalArchivePath);
    sourceArchived = true;
    fs.renameSync(manifest.candidatePath, manifest.sourcePath);
    candidateInstalled = true;

    const verification = verifyPromotedProduction(manifest, sourceAccess);
    if (verification.status !== "verified_production_calendar_state") {
      throw new GoogleCalendarPromotionError("Promoted production verification failed", "production_verification_failed");
    }
    removeInertSqliteSidecars(manifest.sourcePath);
    return Object.freeze({
      ...verification,
      version: GOOGLE_CALENDAR_PROMOTION_VERSION,
      promotionApplyAuthorized: true,
      productionWorldStateMutated: true,
      rollbackArchiveRetained: true,
      verifiedBackupRetained: true,
      stageEvidenceRetained: true,
      networkUsed: false,
      providerClientInstantiated: false,
      credentialsLoaded: false,
      providerContentRead: false,
      externalWriteAuthorized: false,
      calendarWriteAuthorized: false,
    });
  } catch (cause) {
    const rollback = rollbackPromotion({
      manifest,
      sourceArchived,
      candidateInstalled,
      sourceAccess,
    });
    if (!rollback.restored) {
      throw new GoogleCalendarPromotionError("Calendar promotion failed and automatic rollback could not be verified", "promotion_rollback_failed", cause);
    }
    if (cause instanceof GoogleCalendarPromotionError) throw cause;
    throw new GoogleCalendarPromotionError("Calendar promotion failed and production was restored", "promotion_apply_failed", cause);
  }
}

export function verifyGoogleCalendarProductionPromotion({ promotionManifestPath } = {}) {
  const manifestPath = normalizeAbsolutePath(promotionManifestPath, "promotionManifestPath");
  const manifest = readPromotionManifest(manifestPath);
  return verifyPromotedProduction(manifest);
}

export function durableNonCalendarDigest(dbPath, {
  ownerProof = null,
  publicationBarrierId = null,
} = {}) {
  const normalized = normalizeAbsolutePath(dbPath, "dbPath");
  let accessLease = null;
  let db;
  try {
    if (publicationBarrierId !== null) {
      assertWorldStatePublicationInspection({ dbPath: normalized, ownerProof, publicationBarrierId });
    } else {
      accessLease = acquireWorldStateReadLease(normalized);
    }
    db = new DatabaseSync(normalized, { readOnly: true, timeout: 5_000 });
    db.exec("PRAGMA query_only = ON; BEGIN");
    const state = {
      schemaVersion: Number(db.prepare("PRAGMA user_version").get().user_version),
      schemaMigrations: rows(db, "SELECT version, applied_at FROM schema_migration ORDER BY version"),
      replayControl: rows(db, "SELECT id, suppress_scope_commit FROM replay_control ORDER BY id"),
      runs: rows(db, `
        SELECT id, trigger_name, source_type, source_account, scope, operation_mode, status,
               started_at, finished_at, error_code, stats_json
        FROM automation_run WHERE source_type <> 'google_calendar' ORDER BY rowid
      `),
      events: rows(db, `
        SELECT id, event_fingerprint, run_id, source_type, source_account, scope, entity_type, entity_key,
               observed_at, content_hash, payload_json, evidence_json, schema_version, operation
        FROM observation_event WHERE source_type <> 'google_calendar' ORDER BY id
      `),
      checkpoints: rows(db, `
        SELECT source_type, source_account, scope, cursor_json, last_complete_run_id, updated_at
        FROM source_checkpoint WHERE source_type <> 'google_calendar'
        ORDER BY source_type, source_account, scope
      `),
      entities: rows(db, `
        SELECT source_type, source_account, scope, entity_type, entity_key, content_hash, payload_json, evidence_json,
               first_observed_at, last_verified_at, last_event_id, last_run_id, verification_status
        FROM current_entity WHERE source_type <> 'google_calendar'
        ORDER BY source_type, source_account, scope, entity_type, entity_key
      `),
      projections: rows(db, `
        SELECT source_type, source_account, scope, status, last_complete_run_id, updated_at
        FROM projection_scope WHERE source_type <> 'google_calendar'
        ORDER BY source_type, source_account, scope
      `),
      commits: rows(db, `
        SELECT id, source_type, source_account, scope, run_id, committed_at, cursor_json,
               max_event_id, entity_count, commit_kind
        FROM scope_commit WHERE source_type <> 'google_calendar' ORDER BY id
      `),
      commitMembers: rows(db, `
        SELECT m.commit_id, m.entity_type, m.entity_key, m.content_hash, m.payload_json, m.evidence_json,
               m.first_observed_at, m.last_event_id
        FROM scope_commit_member m
        JOIN scope_commit c ON c.id = m.commit_id
        WHERE c.source_type <> 'google_calendar'
        ORDER BY m.commit_id, m.entity_type, m.entity_key
      `),
    };
    db.exec("COMMIT");
    return sha256(canonicalJson(state));
  } catch (cause) {
    try { db?.exec("ROLLBACK"); } catch { /* preserve original failure */ }
    throw new GoogleCalendarPromotionError("Could not compute non-Calendar durable digest", "non_calendar_digest_failed", cause);
  } finally {
    try { db?.close(); } finally { accessLease?.release(); }
  }
}

export function defaultGoogleCalendarPromotionManifestPath(candidatePath) {
  return `${normalizeAbsolutePath(candidatePath, "candidatePath")}${GOOGLE_CALENDAR_PROMOTION_MANIFEST_SUFFIX}`;
}

function verifyPromotedProduction(manifest, sourceAccess = {}) {
  const productionReplay = requireMatchedReplay(manifest.sourcePath, "production_replay_mismatch", sourceAccess);
  requireReplayEqual(productionReplay, {
    expectedDigest: manifest.stageExpectedDigest,
    actualDigest: manifest.stageActualDigest,
  }, "production_stage_digest_mismatch");
  const nonCalendarDigest = durableNonCalendarDigest(manifest.sourcePath, sourceAccess);
  const snapshot = inspectProductionCalendarScopes(manifest.sourcePath, manifest.account, sourceAccess);
  const failureCodes = [];
  if (nonCalendarDigest !== manifest.nonCalendarDigest) failureCodes.push("non_calendar_state_changed");
  if (snapshot.integrity !== "ok") failureCodes.push("database_integrity_failed");
  if (snapshot.schemaVersion !== EXPECTED_SCHEMA_VERSION) failureCodes.push("database_schema_invalid");
  if (snapshot.activeLocks !== 0) failureCodes.push("active_ingestion_locks");
  if (snapshot.registryProjectionStatus !== "verified") failureCodes.push("calendar_registry_not_verified");
  if (snapshot.occurrenceProjectionStatus !== "verified") failureCodes.push("calendar_occurrences_not_verified");
  if (!snapshot.registryCheckpointPresent) failureCodes.push("calendar_registry_checkpoint_missing");
  if (!snapshot.occurrenceCheckpointPresent) failureCodes.push("calendar_occurrence_checkpoint_missing");
  if (!snapshot.registryCommitAligned) failureCodes.push("calendar_registry_commit_misaligned");
  if (!snapshot.occurrenceCommitAligned) failureCodes.push("calendar_occurrence_commit_misaligned");
  if (snapshot.registryCount !== manifest.registryCount) failureCodes.push("calendar_registry_count_changed");
  if (snapshot.occurrenceCount !== manifest.occurrenceCount) failureCodes.push("calendar_occurrence_count_changed");

  return Object.freeze({
    status: failureCodes.length === 0 ? "verified_production_calendar_state" : "invalid_production_calendar_state",
    sourceAccount: manifest.account,
    replayMatched: true,
    replayDigest: productionReplay.actualDigest,
    stageReplayDigestMatch: productionReplay.actualDigest === manifest.stageActualDigest,
    nonCalendarStateUnchanged: nonCalendarDigest === manifest.nonCalendarDigest,
    databaseIntegrity: snapshot.integrity,
    schemaVersion: snapshot.schemaVersion,
    activeLocks: snapshot.activeLocks,
    registryProjectionStatus: snapshot.registryProjectionStatus,
    occurrenceProjectionStatus: snapshot.occurrenceProjectionStatus,
    registryCheckpointPresent: snapshot.registryCheckpointPresent,
    occurrenceCheckpointPresent: snapshot.occurrenceCheckpointPresent,
    registryCommitAligned: snapshot.registryCommitAligned,
    occurrenceCommitAligned: snapshot.occurrenceCommitAligned,
    registryCount: snapshot.registryCount,
    occurrenceCount: snapshot.occurrenceCount,
    failureCodes: Object.freeze(failureCodes.sort()),
    absenceClaimAllowed: false,
    scheduleAbsenceClaimAllowed: false,
    stagePromotionAuthorized: false,
  });
}

function rollbackPromotion({ manifest, sourceArchived, candidateInstalled, sourceAccess = {} }) {
  try {
    if (!sourceArchived) return { restored: true };
    if (candidateInstalled && fs.existsSync(manifest.sourcePath)) {
      if (fs.existsSync(manifest.failedCandidatePath)) return { restored: false };
      assertNoPendingSqliteWalFrames(manifest.sourcePath);
      removeInertSqliteSidecars(manifest.sourcePath);
      fs.renameSync(manifest.sourcePath, manifest.failedCandidatePath);
    }
    if (!fs.existsSync(manifest.originalArchivePath)) return { restored: false };
    fs.renameSync(manifest.originalArchivePath, manifest.sourcePath);
    const replay = requireMatchedReplay(manifest.sourcePath, "rollback_replay_mismatch", sourceAccess);
    requireManifestReplay(replay, manifest.sourceExpectedDigest, manifest.sourceActualDigest, "rollback_digest_mismatch");
    return { restored: true };
  } catch {
    return { restored: false };
  }
}

function inspectProductionCalendarScopes(dbPath, account, {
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
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
    db.exec("PRAGMA query_only = ON; BEGIN");
    const integrity = db.prepare("PRAGMA integrity_check").get().integrity_check;
    const schemaVersion = Number(db.prepare("PRAGMA user_version").get().user_version);
    const activeLocks = Number(db.prepare("SELECT COUNT(*) AS count FROM ingestion_lock").get().count);
    const registry = readCalendarScope(db, account, "calendar_registry", "calendar_source");
    const occurrences = readCalendarScope(db, account, "calendar_occurrences", "calendar_occurrence");
    db.exec("COMMIT");
    return Object.freeze({
      integrity,
      schemaVersion,
      activeLocks,
      registryProjectionStatus: registry.projectionStatus,
      occurrenceProjectionStatus: occurrences.projectionStatus,
      registryCheckpointPresent: registry.checkpointPresent,
      occurrenceCheckpointPresent: occurrences.checkpointPresent,
      registryCommitAligned: registry.commitAligned,
      occurrenceCommitAligned: occurrences.commitAligned,
      registryCount: registry.entityCount,
      occurrenceCount: occurrences.entityCount,
    });
  } catch (cause) {
    try { db?.exec("ROLLBACK"); } catch { /* preserve original failure */ }
    throw new GoogleCalendarPromotionError("Could not inspect promoted production Calendar state", "production_inspection_failed", cause);
  } finally {
    try { db?.close(); } finally { accessLease?.release(); }
  }
}

function readCalendarScope(db, account, scope, expectedEntityType) {
  const projection = db.prepare(`
    SELECT status, last_complete_run_id FROM projection_scope
    WHERE source_type = 'google_calendar' AND source_account = ? AND scope = ?
  `).get(account, scope);
  const checkpoint = db.prepare(`
    SELECT last_complete_run_id FROM source_checkpoint
    WHERE source_type = 'google_calendar' AND source_account = ? AND scope = ?
  `).get(account, scope);
  const commit = db.prepare(`
    SELECT run_id FROM scope_commit
    WHERE source_type = 'google_calendar' AND source_account = ? AND scope = ?
    ORDER BY id DESC LIMIT 1
  `).get(account, scope);
  const entityCount = Number(db.prepare(`
    SELECT COUNT(*) AS count FROM current_entity
    WHERE source_type = 'google_calendar' AND source_account = ? AND scope = ? AND entity_type = ?
  `).get(account, scope, expectedEntityType).count);
  const invalidEntityTypes = Number(db.prepare(`
    SELECT COUNT(*) AS count FROM current_entity
    WHERE source_type = 'google_calendar' AND source_account = ? AND scope = ? AND entity_type <> ?
  `).get(account, scope, expectedEntityType).count);
  if (invalidEntityTypes !== 0) {
    throw new GoogleCalendarPromotionError("Promoted Calendar scope contains an unexpected entity type", "calendar_entity_type_invalid");
  }
  return {
    projectionStatus: projection?.status || "uninitialized",
    checkpointPresent: Boolean(checkpoint),
    commitAligned: Boolean(projection && checkpoint && commit
      && projection.last_complete_run_id === checkpoint.last_complete_run_id
      && checkpoint.last_complete_run_id === commit.run_id),
    entityCount,
  };
}

function normalizePreparationPaths({ sourcePath, stagePath, stageManifestPath, backupPath, candidatePath, promotionManifestPath, nowUnix }) {
  const source = normalizeAbsolutePath(sourcePath, "sourcePath");
  const stage = normalizeAbsolutePath(stagePath, "stagePath");
  const stageManifest = stageManifestPath
    ? normalizeAbsolutePath(stageManifestPath, "stageManifestPath")
    : `${stage}.calendar-stage.json`;
  const backup = normalizeAbsolutePath(backupPath, "backupPath");
  const candidate = normalizeAbsolutePath(candidatePath, "candidatePath");
  const promotionManifest = promotionManifestPath
    ? normalizeAbsolutePath(promotionManifestPath, "promotionManifestPath")
    : defaultGoogleCalendarPromotionManifestPath(candidate);
  const originalArchivePath = `${source}.pre-calendar-promotion-${nowUnix}`;
  const failedCandidatePath = `${source}.failed-calendar-promotion-${nowUnix}`;
  const values = [source, stage, stageManifest, backup, candidate, promotionManifest, originalArchivePath, failedCandidatePath];
  for (let i = 0; i < values.length; i += 1) {
    for (let j = i + 1; j < values.length; j += 1) {
      if (samePath(values[i], values[j])) throw new GoogleCalendarPromotionError("Promotion paths must be distinct", "promotion_path_collision");
    }
  }
  return Object.freeze({
    sourcePath: source,
    stagePath: stage,
    stageManifestPath: stageManifest,
    backupPath: backup,
    candidatePath: candidate,
    promotionManifestPath: promotionManifest,
    originalArchivePath,
    failedCandidatePath,
  });
}

function readStageBindingManifest(manifestPath) {
  const value = readJsonFile(manifestPath, "stage_manifest_invalid");
  if (!value || value.version !== STAGE_MANIFEST_VERSION || typeof value.sourcePath !== "string" || typeof value.stagePath !== "string"
    || !isSha(value.sourceDurableFingerprint)) {
    throw new GoogleCalendarPromotionError("Calendar stage manifest is invalid", "stage_manifest_invalid");
  }
  return value;
}

function readPromotionManifest(manifestPath, expectedManifestBinding = null) {
  let raw;
  let value;
  try {
    raw = fs.readFileSync(manifestPath, "utf8");
    value = JSON.parse(raw);
  } catch (cause) {
    throw new GoogleCalendarPromotionError(
      "Calendar promotion JSON artifact is unavailable or invalid",
      "promotion_manifest_invalid",
      cause,
    );
  }
  if (!value || value.version !== GOOGLE_CALENDAR_PROMOTION_VERSION || value.schemaVersion !== EXPECTED_SCHEMA_VERSION
    || !ACCOUNT.test(value.account || "") || !isSha(value.sourceExpectedDigest) || !isSha(value.sourceActualDigest)
    || !isSha(value.sourceDurableFingerprint)
    || !isSha(value.stageExpectedDigest) || !isSha(value.stageActualDigest)
    || !isSha(value.backupExpectedDigest) || !isSha(value.backupActualDigest)
    || !isSha(value.candidateExpectedDigest) || !isSha(value.candidateActualDigest)
    || !isSha(value.nonCalendarDigest)) {
    throw new GoogleCalendarPromotionError("Calendar promotion manifest contract is invalid", "promotion_manifest_invalid");
  }
  for (const key of ["sourcePath", "stagePath", "stageManifestPath", "backupPath", "candidatePath", "originalArchivePath", "failedCandidatePath"]) {
    normalizeAbsolutePath(value[key], "manifest." + key);
  }
  if (expectedManifestBinding !== null) {
    assertExpectedPromotionManifestBinding({
      manifestPath,
      raw,
      manifest: value,
      expected: expectedManifestBinding,
    });
  }
  return Object.freeze(value);
}

function assertExpectedPromotionManifestBinding({ manifestPath, raw, manifest, expected }) {
  const keys = [
    "sourcePath",
    "stagePath",
    "stageManifestPath",
    "backupPath",
    "candidatePath",
    "originalArchivePath",
    "failedCandidatePath",
  ];
  if (!expected || typeof expected !== "object"
    || !isSha(expected.manifestDigest)
    || !isSha(expected.candidateReplayDigest)
    || !isSha(expected.candidateDurableFingerprint)
    || typeof expected.promotionManifestPath !== "string"
    || !samePath(manifestPath, expected.promotionManifestPath)
    || sha256(raw) !== expected.manifestDigest
    || manifest.candidateExpectedDigest !== expected.candidateReplayDigest
    || manifest.candidateActualDigest !== expected.candidateReplayDigest) {
    throw new GoogleCalendarPromotionError(
      "Promotion manifest no longer matches the prepared publication binding",
      "promotion_manifest_binding_mismatch",
    );
  }
  for (const key of keys) {
    if (typeof expected[key] !== "string" || !samePath(manifest[key], expected[key])) {
      throw new GoogleCalendarPromotionError(
        "Promotion manifest artifact paths no longer match the prepared publication binding",
        "promotion_manifest_binding_mismatch",
      );
    }
  }
}

function validateManifestFiles(manifest) {
  for (const key of ["sourcePath", "stagePath", "stageManifestPath", "backupPath", "candidatePath"]) {
    if (!fs.existsSync(manifest[key])) throw new GoogleCalendarPromotionError("Promotion manifest references a missing artifact", "promotion_artifact_missing");
  }
}

function readJsonFile(filePath, code) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (cause) {
    throw new GoogleCalendarPromotionError("Promotion JSON artifact is unavailable or invalid", code, cause);
  }
}

function writeExclusiveJson(filePath, value) {
  try {
    fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (cause) {
    throw new GoogleCalendarPromotionError("Could not write Calendar promotion manifest", "promotion_manifest_write_failed", cause);
  }
}


function requirePromotionOwnership(sourcePath, ownerProof, publicationBarrierId, requireBarrier) {
  try {
    const ownership = assertWorldStateOwnerProofOrUnowned({ dbPath: sourcePath, ownerProof });
    if (ownership.owned && requireBarrier) {
      if (publicationBarrierId === null) {
        throw new WorldStateOwnershipError(
          "Owned production promotion requires a publication barrier",
          "publication_barrier_required",
        );
      }
      assertWorldStatePublicationReady({
        dbPath: sourcePath,
        ownerProof,
        publicationBarrierId,
      });
    }
    return ownership;
  } catch (cause) {
    if (cause instanceof WorldStateOwnershipError) {
      throw new GoogleCalendarPromotionError(
        "Calendar promotion was rejected by the World State ownership boundary",
        cause.code,
        cause,
      );
    }
    throw cause;
  }
}

function requireMatchedReplay(dbPath, code, access = {}) {
  const replay = verifyReplay(dbPath, access);
  if (replay.matched !== true) throw new GoogleCalendarPromotionError("World State replay did not match", code);
  return replay;
}

function requireReplayEqual(left, right, code) {
  if (left.expectedDigest !== right.expectedDigest || left.actualDigest !== right.actualDigest) {
    throw new GoogleCalendarPromotionError("World State replay digests differ", code);
  }
}

function requireManifestReplay(replay, expectedDigest, actualDigest, code) {
  if (replay.expectedDigest !== expectedDigest || replay.actualDigest !== actualDigest) {
    throw new GoogleCalendarPromotionError("World State changed after promotion preflight", code);
  }
}

function assertNoPendingSqliteWalFrames(dbPath) {
  const walPath = `${dbPath}-wal`;
  if (!fs.existsSync(walPath)) return;
  let size;
  try {
    size = fs.statSync(walPath).size;
  } catch (cause) {
    throw new GoogleCalendarPromotionError("Could not inspect SQLite WAL sidecar", "sqlite_sidecar_inspection_failed", cause);
  }
  if (size !== 0) {
    throw new GoogleCalendarPromotionError("SQLite WAL contains data; promotion requires a checkpointed quiescent database", "sqlite_wal_frames_present");
  }
}

function removeInertSqliteSidecars(dbPath) {
  assertNoPendingSqliteWalFrames(dbPath);
  try {
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
  } catch (cause) {
    throw new GoogleCalendarPromotionError("Could not remove inert SQLite sidecars", "sqlite_sidecar_cleanup_failed", cause);
  }
}

function rows(db, sql) {
  return db.prepare(sql).all().map((row) => Object.fromEntries(Object.entries(row)));
}

function normalizeAbsolutePath(value, name) {
  if (typeof value !== "string" || value.length < 1 || value.length > 4_096 || !path.isAbsolute(value)) {
    throw new GoogleCalendarPromotionError(`${name} must be a bounded absolute path`, "invalid_promotion_path");
  }
  return path.resolve(value);
}

function validateAccount(account) {
  if (typeof account !== "string" || !ACCOUNT.test(account)) {
    throw new GoogleCalendarPromotionError("Calendar account identifier is invalid", "invalid_account_id");
  }
}

function samePath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isSha(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function hasValue(value) {
  return typeof value === "string" && value.length > 0;
}

function hasTruthyValue(value) {
  return hasValue(value) && !["0", "false", "no", "off"].includes(value.trim().toLowerCase());
}
