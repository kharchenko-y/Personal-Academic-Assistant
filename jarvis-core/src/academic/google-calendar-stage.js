import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createVerifiedSnapshot } from "../backup.js";
import { verifyReplay } from "../replay.js";
import { computeWorldStateDurableFingerprint } from "../world-state-durable-fingerprint.js";

export const GOOGLE_CALENDAR_STAGE_VERSION = "google-calendar-stage-v1";
export const GOOGLE_CALENDAR_STAGE_MANIFEST_SUFFIX = ".calendar-stage.json";

const EXPECTED_SCHEMA_VERSION = 3;
const WRITE_AUTHORITY_NAMES = Object.freeze([
  "JARVIS_EXTERNAL_WRITE_AUTHORIZED",
  "JARVIS_ALLOW_WRITES",
  "JARVIS_ALLOW_EXTERNAL_WRITES",
]);
const CALENDAR_CREDENTIAL_NAMES = Object.freeze([
  "GOOGLE_CALENDAR_ACCESS_TOKEN",
  "GOOGLE_OAUTH_CLIENT_ID",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "GOOGLE_CALENDAR_REFRESH_TOKEN",
]);

export class GoogleCalendarStageError extends Error {
  constructor(message, code = "google_calendar_stage_error", cause) {
    super(message, { cause });
    this.name = "GoogleCalendarStageError";
    this.code = code;
  }
}

export function assertGoogleCalendarStagePreparationBoundary(env = process.env) {
  if (env.JARVIS_OPERATION_MODE !== "halt") {
    throw new GoogleCalendarStageError("Calendar stage preparation requires halt mode", "unsafe_operation_mode");
  }
  if (env.JARVIS_ALLOW_NETWORK !== "false") {
    throw new GoogleCalendarStageError("Calendar stage preparation requires disabled networking", "network_not_disabled");
  }
  if (CALENDAR_CREDENTIAL_NAMES.some((name) => hasValue(env[name]))) {
    throw new GoogleCalendarStageError("Calendar provider credentials are forbidden during stage preparation", "provider_credentials_present");
  }
  if (WRITE_AUTHORITY_NAMES.some((name) => hasTruthyValue(env[name]))) {
    throw new GoogleCalendarStageError("External write authority is forbidden", "external_write_authorized");
  }
}

export function assertGoogleCalendarStageExecutionBoundary(env = process.env) {
  if (env.JARVIS_OPERATION_MODE !== "read_only") {
    throw new GoogleCalendarStageError("Calendar stage execution requires read_only mode", "unsafe_operation_mode");
  }
  if (env.JARVIS_ALLOW_NETWORK !== "true") {
    throw new GoogleCalendarStageError("Calendar stage execution requires enabled networking", "network_not_enabled");
  }
  if (WRITE_AUTHORITY_NAMES.some((name) => hasTruthyValue(env[name]))) {
    throw new GoogleCalendarStageError("External write authority is forbidden", "external_write_authorized");
  }
}

export function assertGoogleCalendarStageVerificationBoundary(env = process.env) {
  if (env.JARVIS_OPERATION_MODE !== "halt") {
    throw new GoogleCalendarStageError("Calendar stage verification requires halt mode", "unsafe_operation_mode");
  }
  if (env.JARVIS_ALLOW_NETWORK !== "false") {
    throw new GoogleCalendarStageError("Calendar stage verification requires disabled networking", "network_not_disabled");
  }
  if (CALENDAR_CREDENTIAL_NAMES.some((name) => hasValue(env[name]))) {
    throw new GoogleCalendarStageError("Calendar provider credentials are forbidden during offline verification", "provider_credentials_present");
  }
  if (WRITE_AUTHORITY_NAMES.some((name) => hasTruthyValue(env[name]))) {
    throw new GoogleCalendarStageError("External write authority is forbidden", "external_write_authorized");
  }
}

export async function prepareGoogleCalendarStage({ sourcePath, stagePath, manifestPath = null, nowUnix = Math.floor(Date.now() / 1000), ownerProof = null } = {}) {
  const paths = normalizePaths({ sourcePath, stagePath, manifestPath });
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new GoogleCalendarStageError("nowUnix is invalid", "invalid_stage_time");
  if (fs.existsSync(paths.manifestPath)) throw new GoogleCalendarStageError("Calendar stage manifest already exists", "stage_manifest_exists");

  const sourceReplay = verifyReplay(paths.sourcePath);
  if (sourceReplay.matched !== true) throw new GoogleCalendarStageError("Source World State replay mismatch", "source_replay_mismatch");
  const sourceDurableFingerprint = computeWorldStateDurableFingerprint(paths.sourcePath);

  const snapshot = await createVerifiedSnapshot({ sourcePath: paths.sourcePath, targetPath: paths.stagePath, replace: false, ownerProof });
  const stageReplay = verifyReplay(paths.stagePath);
  if (stageReplay.matched !== true) throw new GoogleCalendarStageError("Stage World State replay mismatch", "stage_replay_mismatch");
  if (!sameReplayDigest(sourceReplay, stageReplay)) {
    throw new GoogleCalendarStageError("Source and stage replay digests differ", "stage_replay_digest_mismatch");
  }
  if (computeWorldStateDurableFingerprint(paths.stagePath) !== sourceDurableFingerprint) {
    throw new GoogleCalendarStageError("Prepared stage does not match the complete durable source base", "stage_durable_base_mismatch");
  }

  const manifest = Object.freeze({
    version: GOOGLE_CALENDAR_STAGE_VERSION,
    createdAtUnix: nowUnix,
    sourcePath: paths.sourcePath,
    stagePath: paths.stagePath,
    sourceExpectedDigest: sourceReplay.expectedDigest,
    sourceActualDigest: sourceReplay.actualDigest,
    sourceDurableFingerprint,
    stageExpectedDigest: stageReplay.expectedDigest,
    stageActualDigest: stageReplay.actualDigest,
    schemaVersion: snapshot.snapshot.schemaVersion,
  });
  try {
    fs.writeFileSync(paths.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (cause) {
    throw new GoogleCalendarStageError("Could not write Calendar stage manifest", "stage_manifest_write_failed", cause);
  }

  return Object.freeze({
    version: GOOGLE_CALENDAR_STAGE_VERSION,
    status: "staged_snapshot_verified",
    snapshotCreated: true,
    manifestCreated: true,
    sourceReplayMatched: true,
    stageReplayMatched: true,
    replayDigestMatch: true,
    schemaVersion: snapshot.snapshot.schemaVersion,
    structuralCounts: Object.freeze({
      runs: snapshot.snapshot.runs,
      events: snapshot.snapshot.events,
      checkpoints: snapshot.snapshot.checkpoints,
      currentEntities: snapshot.snapshot.currentEntities,
      projectionScopes: snapshot.snapshot.projectionScopes,
      scopeCommits: snapshot.snapshot.scopeCommits,
      scopeCommitMembers: snapshot.snapshot.scopeCommitMembers,
      staleProjectionScopes: snapshot.snapshot.staleProjectionScopes,
      activeLocks: snapshot.snapshot.activeLocks,
    }),
    networkUsed: false,
    credentialsLoaded: false,
    providerContentRead: false,
    providerContentPersisted: false,
    externalWriteAuthorized: false,
    productionWorldStateMutated: false,
  });
}

export function verifyGoogleCalendarStagePreExecution({ stagePath, manifestPath = null } = {}) {
  const paths = normalizeStageAndManifest(stagePath, manifestPath);
  const manifest = readManifest(paths.manifestPath);
  validateManifestPaths(manifest, paths.stagePath);
  const stageReplay = verifyReplay(paths.stagePath);
  if (stageReplay.matched !== true) throw new GoogleCalendarStageError("Stage replay mismatch before provider execution", "stage_replay_mismatch");
  if (stageReplay.expectedDigest !== manifest.stageExpectedDigest || stageReplay.actualDigest !== manifest.stageActualDigest) {
    throw new GoogleCalendarStageError("Stage changed after verified preparation", "stage_changed_after_preflight");
  }
  const sourceReplay = verifyReplay(manifest.sourcePath);
  if (sourceReplay.matched !== true) throw new GoogleCalendarStageError("Source replay mismatch before provider execution", "source_replay_mismatch");
  if (sourceReplay.expectedDigest !== manifest.sourceExpectedDigest || sourceReplay.actualDigest !== manifest.sourceActualDigest) {
    throw new GoogleCalendarStageError("Source World State changed after stage preparation", "source_changed_after_preflight");
  }
  if (computeWorldStateDurableFingerprint(manifest.sourcePath) !== manifest.sourceDurableFingerprint
    || computeWorldStateDurableFingerprint(paths.stagePath) !== manifest.sourceDurableFingerprint) {
    throw new GoogleCalendarStageError("Complete durable source base changed after stage preparation", "source_durable_base_changed");
  }
  return Object.freeze({ paths, manifest, stageReplay, sourceReplay });
}

export function verifyGoogleCalendarStageAfterExecution({ stagePath, manifestPath = null, account } = {}) {
  const paths = normalizeStageAndManifest(stagePath, manifestPath);
  const manifest = readManifest(paths.manifestPath);
  validateManifestPaths(manifest, paths.stagePath);
  if (typeof account !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(account)) {
    throw new GoogleCalendarStageError("Calendar account identifier is invalid", "invalid_account_id");
  }

  const sourceReplay = verifyReplay(manifest.sourcePath);
  if (sourceReplay.matched !== true) throw new GoogleCalendarStageError("Source World State replay mismatch after stage execution", "source_replay_mismatch");
  const sourceUnchanged = sourceReplay.expectedDigest === manifest.sourceExpectedDigest
    && sourceReplay.actualDigest === manifest.sourceActualDigest;
  if (!sourceUnchanged) throw new GoogleCalendarStageError("Production source changed during staged execution", "source_world_state_changed");
  if (computeWorldStateDurableFingerprint(manifest.sourcePath) !== manifest.sourceDurableFingerprint) {
    throw new GoogleCalendarStageError("Production durable base changed during staged execution", "source_durable_base_changed");
  }

  const stageReplay = verifyReplay(paths.stagePath);
  if (stageReplay.matched !== true) throw new GoogleCalendarStageError("Stage replay mismatch after provider execution", "stage_replay_mismatch");
  const snapshot = inspectCalendarScopes(paths.stagePath, account);
  const failureCodes = [];
  if (snapshot.integrity !== "ok") failureCodes.push("database_integrity_failed");
  if (snapshot.schemaVersion !== EXPECTED_SCHEMA_VERSION) failureCodes.push("database_schema_invalid");
  if (snapshot.activeLocks !== 0) failureCodes.push("active_ingestion_locks");
  if (snapshot.registryProjectionStatus !== "verified") failureCodes.push("calendar_registry_not_verified");
  if (snapshot.occurrenceProjectionStatus !== "verified") failureCodes.push("calendar_occurrences_not_verified");
  if (!snapshot.registryCheckpointPresent) failureCodes.push("calendar_registry_checkpoint_missing");
  if (!snapshot.occurrenceCheckpointPresent) failureCodes.push("calendar_occurrence_checkpoint_missing");
  if (!snapshot.registryCommitAligned) failureCodes.push("calendar_registry_commit_misaligned");
  if (!snapshot.occurrenceCommitAligned) failureCodes.push("calendar_occurrence_commit_misaligned");
  if (snapshot.invalidRegistryEntityTypes !== 0) failureCodes.push("calendar_registry_entity_type_invalid");
  if (snapshot.invalidOccurrenceEntityTypes !== 0) failureCodes.push("calendar_occurrence_entity_type_invalid");
  if (snapshot.registryCount < 1 || snapshot.registryCount > 10) failureCodes.push("calendar_registry_count_out_of_bounds");
  if (snapshot.occurrenceCount > 500) failureCodes.push("calendar_occurrence_count_out_of_bounds");

  return Object.freeze({
    version: GOOGLE_CALENDAR_STAGE_VERSION,
    status: failureCodes.length === 0 ? "verified_stage_evidence" : "invalid_stage_evidence",
    sourceWorldStateUnchanged: sourceUnchanged,
    stageReplayMatched: true,
    stageReplayDigest: stageReplay.actualDigest,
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
    networkUsed: false,
    providerClientInstantiated: false,
    credentialsLoaded: false,
    absenceClaimAllowed: false,
    scheduleAbsenceClaimAllowed: false,
    externalWriteAuthorized: false,
    calendarWriteAuthorized: false,
    productionWorldStateWriteAuthorized: false,
    stagePromotionAuthorized: false,
  });
}

export function defaultGoogleCalendarStageManifestPath(stagePath) {
  const normalized = normalizeAbsolutePath(stagePath, "stagePath");
  return `${normalized}${GOOGLE_CALENDAR_STAGE_MANIFEST_SUFFIX}`;
}

function normalizePaths({ sourcePath, stagePath, manifestPath }) {
  const source = normalizeAbsolutePath(sourcePath, "sourcePath");
  const stage = normalizeAbsolutePath(stagePath, "stagePath");
  if (samePath(source, stage)) throw new GoogleCalendarStageError("Stage target must differ from source", "stage_path_collision");
  return Object.freeze({ sourcePath: source, stagePath: stage, manifestPath: normalizeManifestPath(manifestPath, stage) });
}

function normalizeStageAndManifest(stagePath, manifestPath) {
  const stage = normalizeAbsolutePath(stagePath, "stagePath");
  return Object.freeze({ stagePath: stage, manifestPath: normalizeManifestPath(manifestPath, stage) });
}

function normalizeManifestPath(manifestPath, stagePath) {
  const value = manifestPath === null || manifestPath === undefined
    ? `${stagePath}${GOOGLE_CALENDAR_STAGE_MANIFEST_SUFFIX}`
    : normalizeAbsolutePath(manifestPath, "manifestPath");
  if (samePath(value, stagePath)) throw new GoogleCalendarStageError("Manifest path must differ from stage database", "stage_manifest_path_collision");
  return value;
}

function normalizeAbsolutePath(value, name) {
  if (typeof value !== "string" || value.length < 1 || value.length > 4_096 || !path.isAbsolute(value)) {
    throw new GoogleCalendarStageError(`${name} must be a bounded absolute path`, "invalid_stage_path");
  }
  return path.resolve(value);
}

function readManifest(manifestPath) {
  let value;
  try {
    value = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (cause) {
    throw new GoogleCalendarStageError("Calendar stage manifest is unavailable or invalid", "stage_manifest_invalid", cause);
  }
  if (!value || value.version !== GOOGLE_CALENDAR_STAGE_VERSION || value.schemaVersion !== EXPECTED_SCHEMA_VERSION
    || typeof value.sourcePath !== "string" || typeof value.stagePath !== "string"
    || !isSha(value.sourceExpectedDigest) || !isSha(value.sourceActualDigest)
    || !isSha(value.sourceDurableFingerprint)
    || !isSha(value.stageExpectedDigest) || !isSha(value.stageActualDigest)) {
    throw new GoogleCalendarStageError("Calendar stage manifest contract is invalid", "stage_manifest_invalid");
  }
  return Object.freeze(value);
}

function validateManifestPaths(manifest, stagePath) {
  const manifestStage = normalizeAbsolutePath(manifest.stagePath, "manifest.stagePath");
  const manifestSource = normalizeAbsolutePath(manifest.sourcePath, "manifest.sourcePath");
  if (!samePath(manifestStage, stagePath)) throw new GoogleCalendarStageError("Stage path does not match manifest", "stage_manifest_path_mismatch");
  if (samePath(manifestStage, manifestSource)) throw new GoogleCalendarStageError("Manifest aliases source and stage", "stage_path_collision");
}

function inspectCalendarScopes(dbPath, account) {
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
  try {
    db.exec("PRAGMA query_only = ON; BEGIN");
    const integrity = db.prepare("PRAGMA integrity_check").get().integrity_check;
    const schemaVersion = Number(db.prepare("PRAGMA user_version").get().user_version);
    const activeLocks = Number(db.prepare("SELECT COUNT(*) AS count FROM ingestion_lock").get().count);
    const registry = readScope(db, account, "calendar_registry", "calendar_source");
    const occurrences = readScope(db, account, "calendar_occurrences", "calendar_occurrence");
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
      invalidRegistryEntityTypes: registry.invalidEntityTypes,
      invalidOccurrenceEntityTypes: occurrences.invalidEntityTypes,
    });
  } catch (cause) {
    try { db.exec("ROLLBACK"); } catch { /* preserve original error */ }
    throw new GoogleCalendarStageError("Could not inspect Calendar stage", "stage_inspection_failed", cause);
  } finally {
    db.close();
  }
}

function readScope(db, account, scope, expectedEntityType) {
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
  const counts = db.prepare(`
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN entity_type <> ? THEN 1 ELSE 0 END) AS invalid
    FROM current_entity
    WHERE source_type = 'google_calendar' AND source_account = ? AND scope = ?
  `).get(expectedEntityType, account, scope);
  return {
    projectionStatus: projection?.status || "uninitialized",
    checkpointPresent: Boolean(checkpoint),
    commitAligned: Boolean(projection && checkpoint && commit
      && projection.last_complete_run_id === checkpoint.last_complete_run_id
      && checkpoint.last_complete_run_id === commit.run_id),
    entityCount: Number(counts?.total || 0),
    invalidEntityTypes: Number(counts?.invalid || 0),
  };
}

function sameReplayDigest(left, right) {
  return left.expectedDigest === right.expectedDigest && left.actualDigest === right.actualDigest;
}

function isSha(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function samePath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function hasValue(value) {
  return typeof value === "string" && value.length > 0;
}

function hasTruthyValue(value) {
  return hasValue(value) && !["0", "false", "no", "off"].includes(value.trim().toLowerCase());
}
