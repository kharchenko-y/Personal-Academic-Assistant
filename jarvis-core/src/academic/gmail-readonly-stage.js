import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createVerifiedSnapshot } from "../backup.js";
import { verifyReplay } from "../replay.js";
import { computeWorldStateDurableFingerprint } from "../world-state-durable-fingerprint.js";
import { durableNonGmailDigest } from "./gmail-readonly-stage-digest.js";
import { verifyGmailReadonlyWorldState } from "./gmail-readonly-world-state-verifier.js";

export const GMAIL_READONLY_STAGE_VERSION = "gmail-readonly-stage-v1";
export const GMAIL_READONLY_STAGE_MANIFEST_SUFFIX = ".gmail-stage.json";

const EXPECTED_SCHEMA_VERSION = 3;
const ACCOUNT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const WRITE_AUTHORITY_NAMES = Object.freeze([
  "JARVIS_EXTERNAL_WRITE_AUTHORIZED",
  "JARVIS_ALLOW_WRITES",
  "JARVIS_ALLOW_EXTERNAL_WRITES",
]);
const GMAIL_CREDENTIAL_NAMES = Object.freeze([
  "GMAIL_READONLY_ACCESS_TOKEN",
  "GMAIL_ACCESS_TOKEN",
  "GMAIL_OAUTH_CLIENT_ID",
  "GMAIL_OAUTH_CLIENT_SECRET",
  "GMAIL_READONLY_REFRESH_TOKEN",
  "GMAIL_REFRESH_TOKEN",
  "GOOGLE_GMAIL_ACCESS_TOKEN",
  "GOOGLE_GMAIL_REFRESH_TOKEN",
]);

export class GmailReadonlyStageError extends Error {
  constructor(message, code = "gmail_stage_error", cause) {
    super(message, { cause });
    this.name = "GmailReadonlyStageError";
    this.code = code;
  }
}

export function assertGmailReadonlyStagePreparationBoundary(env = process.env) {
  if (env.JARVIS_OPERATION_MODE !== "halt") {
    throw new GmailReadonlyStageError("Gmail stage preparation requires halt mode", "unsafe_operation_mode");
  }
  if (env.JARVIS_ALLOW_NETWORK !== "false") {
    throw new GmailReadonlyStageError("Gmail stage preparation requires disabled networking", "network_not_disabled");
  }
  if (GMAIL_CREDENTIAL_NAMES.some((name) => hasValue(env[name]))) {
    throw new GmailReadonlyStageError("Gmail credentials are forbidden during stage preparation", "provider_credentials_present");
  }
  if (WRITE_AUTHORITY_NAMES.some((name) => hasTruthyValue(env[name]))) {
    throw new GmailReadonlyStageError("External write authority is forbidden", "external_write_authorized");
  }
}

export function assertGmailReadonlyStageExecutionBoundary(env = process.env) {
  if (env.JARVIS_OPERATION_MODE !== "read_only") {
    throw new GmailReadonlyStageError("Gmail stage execution requires read_only mode", "unsafe_operation_mode");
  }
  if (env.JARVIS_ALLOW_NETWORK !== "true") {
    throw new GmailReadonlyStageError("Gmail stage execution requires enabled networking", "network_not_enabled");
  }
  if (WRITE_AUTHORITY_NAMES.some((name) => hasTruthyValue(env[name]))) {
    throw new GmailReadonlyStageError("External write authority is forbidden", "external_write_authorized");
  }
}

export function assertGmailReadonlyStageVerificationBoundary(env = process.env) {
  if (env.JARVIS_OPERATION_MODE !== "halt") {
    throw new GmailReadonlyStageError("Gmail stage verification requires halt mode", "unsafe_operation_mode");
  }
  if (env.JARVIS_ALLOW_NETWORK !== "false") {
    throw new GmailReadonlyStageError("Gmail stage verification requires disabled networking", "network_not_disabled");
  }
  if (GMAIL_CREDENTIAL_NAMES.some((name) => hasValue(env[name]))) {
    throw new GmailReadonlyStageError("Gmail credentials are forbidden during offline verification", "provider_credentials_present");
  }
  if (WRITE_AUTHORITY_NAMES.some((name) => hasTruthyValue(env[name]))) {
    throw new GmailReadonlyStageError("External write authority is forbidden", "external_write_authorized");
  }
}

export async function prepareGmailReadonlyStage({ sourcePath, stagePath, manifestPath = null, nowUnix = Math.floor(Date.now() / 1000), ownerProof = null } = {}) {
  const paths = normalizePaths({ sourcePath, stagePath, manifestPath });
  if (!Number.isInteger(nowUnix) || nowUnix < 0) {
    throw new GmailReadonlyStageError("nowUnix is invalid", "invalid_stage_time");
  }
  if (fs.existsSync(paths.manifestPath)) {
    throw new GmailReadonlyStageError("Gmail stage manifest already exists", "stage_manifest_exists");
  }

  const sourceReplay = verifyReplay(paths.sourcePath);
  if (sourceReplay.matched !== true) {
    throw new GmailReadonlyStageError("Source World State replay mismatch", "source_replay_mismatch");
  }
  const sourceDurableFingerprint = computeWorldStateDurableFingerprint(paths.sourcePath);
  const sourceNonGmailDigest = durableNonGmailDigest(paths.sourcePath);

  const snapshot = await createVerifiedSnapshot({
    sourcePath: paths.sourcePath,
    targetPath: paths.stagePath,
    replace: false,
    ownerProof,
  });
  const stageReplay = verifyReplay(paths.stagePath);
  if (stageReplay.matched !== true) {
    throw new GmailReadonlyStageError("Stage World State replay mismatch", "stage_replay_mismatch");
  }
  if (!sameReplayDigest(sourceReplay, stageReplay)) {
    throw new GmailReadonlyStageError("Source and stage replay digests differ", "stage_replay_digest_mismatch");
  }
  if (computeWorldStateDurableFingerprint(paths.stagePath) !== sourceDurableFingerprint) {
    throw new GmailReadonlyStageError("Prepared stage does not match the complete durable source base", "stage_durable_base_mismatch");
  }
  if (durableNonGmailDigest(paths.stagePath) !== sourceNonGmailDigest) {
    throw new GmailReadonlyStageError("Prepared stage changed non-Gmail durable state", "non_gmail_state_changed");
  }

  const manifest = Object.freeze({
    version: GMAIL_READONLY_STAGE_VERSION,
    createdAtUnix: nowUnix,
    sourcePath: paths.sourcePath,
    stagePath: paths.stagePath,
    sourceExpectedDigest: sourceReplay.expectedDigest,
    sourceActualDigest: sourceReplay.actualDigest,
    sourceDurableFingerprint,
    stageExpectedDigest: stageReplay.expectedDigest,
    stageActualDigest: stageReplay.actualDigest,
    nonGmailDigest: sourceNonGmailDigest,
    schemaVersion: snapshot.snapshot.schemaVersion,
  });
  try {
    fs.writeFileSync(paths.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
  } catch (cause) {
    throw new GmailReadonlyStageError("Could not write Gmail stage manifest", "stage_manifest_write_failed", cause);
  }

  return Object.freeze({
    version: GMAIL_READONLY_STAGE_VERSION,
    status: "staged_snapshot_verified",
    snapshotCreated: true,
    manifestCreated: true,
    sourceReplayMatched: true,
    stageReplayMatched: true,
    replayDigestMatch: true,
    nonGmailStateUnchanged: true,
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

export function verifyGmailReadonlyStagePreExecution({ stagePath, manifestPath = null } = {}) {
  const paths = normalizeStageAndManifest(stagePath, manifestPath);
  const manifest = readManifest(paths.manifestPath);
  validateManifestPaths(manifest, paths.stagePath);

  const stageReplay = verifyReplay(paths.stagePath);
  if (stageReplay.matched !== true) {
    throw new GmailReadonlyStageError("Stage replay mismatch before provider execution", "stage_replay_mismatch");
  }
  if (stageReplay.expectedDigest !== manifest.stageExpectedDigest || stageReplay.actualDigest !== manifest.stageActualDigest) {
    throw new GmailReadonlyStageError("Stage changed after verified preparation", "stage_changed_after_preflight");
  }

  const sourceReplay = verifyReplay(manifest.sourcePath);
  if (sourceReplay.matched !== true) {
    throw new GmailReadonlyStageError("Source replay mismatch before provider execution", "source_replay_mismatch");
  }
  if (sourceReplay.expectedDigest !== manifest.sourceExpectedDigest || sourceReplay.actualDigest !== manifest.sourceActualDigest) {
    throw new GmailReadonlyStageError("Source World State changed after stage preparation", "source_changed_after_preflight");
  }
  if (computeWorldStateDurableFingerprint(manifest.sourcePath) !== manifest.sourceDurableFingerprint
    || computeWorldStateDurableFingerprint(paths.stagePath) !== manifest.sourceDurableFingerprint) {
    throw new GmailReadonlyStageError("Complete durable source base changed after stage preparation", "source_durable_base_changed");
  }
  if (durableNonGmailDigest(manifest.sourcePath) !== manifest.nonGmailDigest
    || durableNonGmailDigest(paths.stagePath) !== manifest.nonGmailDigest) {
    throw new GmailReadonlyStageError("Non-Gmail durable state changed after stage preparation", "non_gmail_state_changed");
  }

  return Object.freeze({ paths, manifest, stageReplay, sourceReplay });
}

export function verifyGmailReadonlyStageAfterExecution({ stagePath, manifestPath = null, account, sourceOwnerProof = null, sourcePublicationBarrierId = null } = {}) {
  const paths = normalizeStageAndManifest(stagePath, manifestPath);
  const manifest = readManifest(paths.manifestPath);
  validateManifestPaths(manifest, paths.stagePath);
  validateAccount(account);

  const sourceAccess = sourcePublicationBarrierId === null
    ? {}
    : { ownerProof: sourceOwnerProof, publicationBarrierId: sourcePublicationBarrierId };
  const sourceReplay = verifyReplay(manifest.sourcePath, sourceAccess);
  if (sourceReplay.matched !== true) {
    throw new GmailReadonlyStageError("Source replay mismatch after staged execution", "source_replay_mismatch");
  }
  const sourceUnchanged = sourceReplay.expectedDigest === manifest.sourceExpectedDigest
    && sourceReplay.actualDigest === manifest.sourceActualDigest;
  if (!sourceUnchanged) {
    throw new GmailReadonlyStageError("Production source changed during Gmail stage execution", "source_world_state_changed");
  }
  if (computeWorldStateDurableFingerprint(manifest.sourcePath, sourceAccess) !== manifest.sourceDurableFingerprint) {
    throw new GmailReadonlyStageError("Production durable base changed during Gmail stage execution", "source_durable_base_changed");
  }

  const stageReplay = verifyReplay(paths.stagePath);
  if (stageReplay.matched !== true) {
    throw new GmailReadonlyStageError("Stage replay mismatch after Gmail execution", "stage_replay_mismatch");
  }
  const nonGmailStateUnchanged = durableNonGmailDigest(manifest.sourcePath, sourceAccess) === manifest.nonGmailDigest
    && durableNonGmailDigest(paths.stagePath) === manifest.nonGmailDigest;
  const gmail = verifyGmailReadonlyWorldState({ dbPath: paths.stagePath, account });
  const db = inspectDatabase(paths.stagePath);
  const failureCodes = new Set(gmail.failureCodes || []);
  if (!nonGmailStateUnchanged) failureCodes.add("non_gmail_state_changed");
  if (db.integrity !== "ok") failureCodes.add("database_integrity_failed");
  if (db.schemaVersion !== EXPECTED_SCHEMA_VERSION) failureCodes.add("database_schema_invalid");
  if (db.activeLocks !== 0) failureCodes.add("active_ingestion_locks");
  if (gmail.status !== "verified_promotable") failureCodes.add("gmail_scope_not_promotable");

  return Object.freeze({
    version: GMAIL_READONLY_STAGE_VERSION,
    status: failureCodes.size === 0 ? "verified_stage_evidence" : "invalid_stage_evidence",
    sourceWorldStateUnchanged: sourceUnchanged,
    nonGmailStateUnchanged,
    stageReplayMatched: true,
    stageReplayDigest: stageReplay.actualDigest,
    databaseIntegrity: db.integrity,
    schemaVersion: db.schemaVersion,
    activeLocks: db.activeLocks,
    gmailVerifierStatus: gmail.status,
    entityCount: gmail.entityCount,
    receiptCount: gmail.receiptCount,
    healthCount: gmail.healthCount,
    healthState: gmail.healthState,
    zeroMatchingMessages: gmail.zeroMatchingMessages,
    scopeComplete: gmail.scopeComplete,
    checkpointPresent: gmail.checkpointPresent,
    checkpointValid: gmail.checkpointValid,
    queryContractBound: gmail.queryContractBound,
    bootstrapProvenancePresent: gmail.bootstrapProvenancePresent,
    projectionStatus: gmail.projectionStatus,
    projectionValid: gmail.projectionValid,
    replayEligible: gmail.replayEligible,
    verificationLineageValid: gmail.verificationLineageValid,
    failureCodes: Object.freeze([...failureCodes].sort()),
    networkUsed: false,
    providerClientInstantiated: false,
    credentialsLoaded: false,
    providerContentReturnedToOperator: false,
    providerContentLogged: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    productionWorldStateWriteAuthorized: false,
    stagePromotionAuthorized: false,
  });
}

export function discoverGmailStageAccount({ stagePath } = {}) {
  const normalized = normalizeAbsolutePath(stagePath, "stagePath");
  const db = new DatabaseSync(normalized, { readOnly: true, timeout: 5_000 });
  try {
    db.exec("PRAGMA query_only = ON; BEGIN");
    const rows = db.prepare(`
      SELECT DISTINCT source_account
      FROM projection_scope
      WHERE source_type = 'gmail' AND scope = 'academic_mail_receipts'
      ORDER BY source_account
    `).all();
    db.exec("COMMIT");
    if (rows.length !== 1 || typeof rows[0]?.source_account !== "string") {
      throw new GmailReadonlyStageError("Exactly one staged Gmail source account is required", "gmail_stage_account_ambiguous");
    }
    validateAccount(rows[0].source_account);
    return rows[0].source_account;
  } catch (cause) {
    try { db.exec("ROLLBACK"); } catch { /* preserve original error */ }
    if (cause instanceof GmailReadonlyStageError) throw cause;
    throw new GmailReadonlyStageError("Could not discover staged Gmail account", "gmail_stage_account_discovery_failed", cause);
  } finally {
    db.close();
  }
}

export function defaultGmailReadonlyStageManifestPath(stagePath) {
  return `${normalizeAbsolutePath(stagePath, "stagePath")}${GMAIL_READONLY_STAGE_MANIFEST_SUFFIX}`;
}

function inspectDatabase(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
  try {
    db.exec("PRAGMA query_only = ON; BEGIN");
    const integrity = db.prepare("PRAGMA integrity_check").get().integrity_check;
    const schemaVersion = Number(db.prepare("PRAGMA user_version").get().user_version);
    const activeLocks = Number(db.prepare("SELECT COUNT(*) AS count FROM ingestion_lock").get().count);
    db.exec("COMMIT");
    return Object.freeze({ integrity, schemaVersion, activeLocks });
  } catch (cause) {
    try { db.exec("ROLLBACK"); } catch { /* preserve original error */ }
    throw new GmailReadonlyStageError("Could not inspect Gmail stage database", "stage_inspection_failed", cause);
  } finally {
    db.close();
  }
}

function normalizePaths({ sourcePath, stagePath, manifestPath }) {
  const source = normalizeAbsolutePath(sourcePath, "sourcePath");
  const stage = normalizeAbsolutePath(stagePath, "stagePath");
  if (samePath(source, stage)) {
    throw new GmailReadonlyStageError("Gmail stage target must differ from source", "stage_path_collision");
  }
  return Object.freeze({
    sourcePath: source,
    stagePath: stage,
    manifestPath: normalizeManifestPath(manifestPath, stage),
  });
}

function normalizeStageAndManifest(stagePath, manifestPath) {
  const stage = normalizeAbsolutePath(stagePath, "stagePath");
  return Object.freeze({ stagePath: stage, manifestPath: normalizeManifestPath(manifestPath, stage) });
}

function normalizeManifestPath(manifestPath, stagePath) {
  const value = manifestPath === null || manifestPath === undefined
    ? `${stagePath}${GMAIL_READONLY_STAGE_MANIFEST_SUFFIX}`
    : normalizeAbsolutePath(manifestPath, "manifestPath");
  if (samePath(value, stagePath)) {
    throw new GmailReadonlyStageError("Manifest path must differ from stage database", "stage_manifest_path_collision");
  }
  return value;
}

function normalizeAbsolutePath(value, name) {
  if (typeof value !== "string" || value.length < 1 || value.length > 4_096 || !path.isAbsolute(value)) {
    throw new GmailReadonlyStageError(`${name} must be a bounded absolute path`, "invalid_stage_path");
  }
  return path.resolve(value);
}

function readManifest(manifestPath) {
  let value;
  try {
    value = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (cause) {
    throw new GmailReadonlyStageError("Gmail stage manifest is unavailable or invalid", "stage_manifest_invalid", cause);
  }
  if (!value || value.version !== GMAIL_READONLY_STAGE_VERSION || value.schemaVersion !== EXPECTED_SCHEMA_VERSION
    || typeof value.sourcePath !== "string" || typeof value.stagePath !== "string"
    || !SHA256.test(value.sourceExpectedDigest) || !SHA256.test(value.sourceActualDigest)
    || !SHA256.test(value.sourceDurableFingerprint)
    || !SHA256.test(value.stageExpectedDigest) || !SHA256.test(value.stageActualDigest)
    || !SHA256.test(value.nonGmailDigest)) {
    throw new GmailReadonlyStageError("Gmail stage manifest contract is invalid", "stage_manifest_invalid");
  }
  return Object.freeze(value);
}

function validateManifestPaths(manifest, stagePath) {
  const manifestStage = normalizeAbsolutePath(manifest.stagePath, "manifest.stagePath");
  const manifestSource = normalizeAbsolutePath(manifest.sourcePath, "manifest.sourcePath");
  if (!samePath(manifestStage, stagePath)) {
    throw new GmailReadonlyStageError("Stage path does not match manifest", "stage_manifest_path_mismatch");
  }
  if (samePath(manifestStage, manifestSource)) {
    throw new GmailReadonlyStageError("Manifest aliases source and stage", "stage_path_collision");
  }
}

function validateAccount(account) {
  if (typeof account !== "string" || !ACCOUNT.test(account)) {
    throw new GmailReadonlyStageError("Gmail source account is invalid", "invalid_account_id");
  }
}

function sameReplayDigest(left, right) {
  return left.expectedDigest === right.expectedDigest && left.actualDigest === right.actualDigest;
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
