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
import {
  GMAIL_READONLY_STAGE_VERSION,
  verifyGmailReadonlyStageAfterExecution,
} from "./gmail-readonly-stage.js";
import { durableNonGmailDigest } from "./gmail-readonly-stage-digest.js";
import { verifyGmailReadonlyWorldState } from "./gmail-readonly-world-state-verifier.js";

export const GMAIL_READONLY_PROMOTION_VERSION = "gmail-readonly-production-promotion-v1";
export const GMAIL_READONLY_PROMOTION_MANIFEST_SUFFIX = ".gmail-promotion.json";

const EXPECTED_SCHEMA_VERSION = 3;
const ACCOUNT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export class GmailReadonlyPromotionError extends Error {
  constructor(message, code = "gmail_readonly_promotion_error", cause) {
    super(message, { cause });
    this.name = "GmailReadonlyPromotionError";
    this.code = code;
  }
}

export async function prepareGmailReadonlyProductionPromotion({
  sourcePath,
  stagePath,
  stageManifestPath = null,
  backupPath,
  candidatePath,
  promotionManifestPath = null,
  account,
  nowUnix = Math.floor(Date.now() / 1000),
  ownerProof = null,
} = {}) {
  validateAccount(account);
  if (!Number.isInteger(nowUnix) || nowUnix < 0) {
    throw new GmailReadonlyPromotionError("Promotion preparation time is invalid", "invalid_promotion_time");
  }
  const paths = normalizePreparationPaths({
    sourcePath,
    stagePath,
    stageManifestPath,
    backupPath,
    candidatePath,
    promotionManifestPath,
    nowUnix,
  });
  requirePromotionOwnership(paths.sourcePath, ownerProof, null, false);
  for (const target of [paths.backupPath, paths.candidatePath, paths.originalArchivePath, paths.failedCandidatePath, paths.promotionManifestPath]) {
    if (fs.existsSync(target)) {
      throw new GmailReadonlyPromotionError("Promotion artifact already exists", "promotion_artifact_exists");
    }
  }

  const stageBinding = readStageBindingManifest(paths.stageManifestPath);
  if (!samePath(stageBinding.sourcePath, paths.sourcePath) || !samePath(stageBinding.stagePath, paths.stagePath)) {
    throw new GmailReadonlyPromotionError("Stage manifest is not bound to the requested Gmail production source/stage", "stage_binding_mismatch");
  }

  const sourceReplay = requireMatchedReplay(paths.sourcePath, "source_replay_mismatch");
  requireManifestReplay(sourceReplay, stageBinding.sourceExpectedDigest, stageBinding.sourceActualDigest, "source_changed_after_stage_preflight");
  const sourceDurableFingerprint = computeWorldStateDurableFingerprint(paths.sourcePath);
  if (sourceDurableFingerprint !== stageBinding.sourceDurableFingerprint) {
    throw new GmailReadonlyPromotionError(
      "Production durable base changed after Gmail stage creation",
      "source_durable_base_changed",
    );
  }

  const stageVerification = verifyGmailReadonlyStageAfterExecution({
    stagePath: paths.stagePath,
    manifestPath: paths.stageManifestPath,
    account,
  });
  if (stageVerification.status !== "verified_stage_evidence") {
    throw new GmailReadonlyPromotionError("Gmail stage is not verified promotion evidence", "stage_not_verified");
  }
  const stageReplay = requireMatchedReplay(paths.stagePath, "stage_replay_mismatch");
  if (stageReplay.actualDigest !== stageVerification.stageReplayDigest) {
    throw new GmailReadonlyPromotionError("Verified stage replay digest changed", "stage_verification_digest_mismatch");
  }

  const sourceNonGmailDigest = durableNonGmailDigest(paths.sourcePath);
  const stageNonGmailDigest = durableNonGmailDigest(paths.stagePath);
  if (sourceNonGmailDigest !== stageBinding.nonGmailDigest || stageNonGmailDigest !== stageBinding.nonGmailDigest) {
    throw new GmailReadonlyPromotionError("Stage modified non-Gmail durable state", "non_gmail_state_changed");
  }

  const stageGmail = requirePromotableGmailState(paths.stagePath, account, "stage_not_promotable");
  const stageDb = requireHealthyDatabase(paths.stagePath, "stage_database_invalid");
  const gmailEvidenceDigest = gmailEvidenceFingerprint(stageGmail);

  assertNoPendingSqliteWalFrames(paths.sourcePath);
  assertNoPendingSqliteWalFrames(paths.stagePath);

  const backup = await createVerifiedSnapshot({
    sourcePath: paths.sourcePath,
    targetPath: paths.backupPath,
    replace: false,
    ownerProof,
  });
  await createVerifiedSnapshot({
    sourcePath: paths.stagePath,
    targetPath: paths.candidatePath,
    replace: false,
    ownerProof,
  });
  const backupReplay = requireMatchedReplay(paths.backupPath, "backup_replay_mismatch");
  const candidateReplay = requireMatchedReplay(paths.candidatePath, "candidate_replay_mismatch");
  requireReplayEqual(sourceReplay, backupReplay, "backup_source_digest_mismatch");
  if (computeWorldStateDurableFingerprint(paths.backupPath) !== sourceDurableFingerprint) {
    throw new GmailReadonlyPromotionError(
      "Production backup does not match the complete durable source base",
      "backup_durable_base_mismatch",
    );
  }
  requireReplayEqual(stageReplay, candidateReplay, "candidate_stage_digest_mismatch");

  if (durableNonGmailDigest(paths.backupPath) !== sourceNonGmailDigest || durableNonGmailDigest(paths.candidatePath) !== sourceNonGmailDigest) {
    throw new GmailReadonlyPromotionError("Promotion artifacts changed non-Gmail durable state", "non_gmail_state_changed");
  }

  const candidateGmail = requirePromotableGmailState(paths.candidatePath, account, "candidate_not_promotable");
  const candidateDb = requireHealthyDatabase(paths.candidatePath, "candidate_database_invalid");
  if (gmailEvidenceFingerprint(candidateGmail) !== gmailEvidenceDigest) {
    throw new GmailReadonlyPromotionError("Candidate Gmail evidence differs from verified stage", "candidate_gmail_evidence_mismatch");
  }

  assertNoPendingSqliteWalFrames(paths.backupPath);
  assertNoPendingSqliteWalFrames(paths.candidatePath);

  const manifest = Object.freeze({
    version: GMAIL_READONLY_PROMOTION_VERSION,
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
    nonGmailDigest: sourceNonGmailDigest,
    gmailEvidenceDigest,
    schemaVersion: stageDb.schemaVersion,
    entityCount: stageGmail.entityCount,
    receiptCount: stageGmail.receiptCount,
    healthCount: stageGmail.healthCount,
    healthState: stageGmail.healthState,
    zeroMatchingMessages: stageGmail.zeroMatchingMessages,
  });
  writeExclusiveJson(paths.promotionManifestPath, manifest);

  return Object.freeze({
    version: GMAIL_READONLY_PROMOTION_VERSION,
    status: "promotion_candidate_verified",
    sourceAccount: account,
    schemaVersion: manifest.schemaVersion,
    entityCount: manifest.entityCount,
    receiptCount: manifest.receiptCount,
    healthCount: manifest.healthCount,
    healthState: manifest.healthState,
    zeroMatchingMessages: manifest.zeroMatchingMessages,
    sourceReplayMatched: true,
    stageReplayMatched: true,
    backupReplayMatched: true,
    candidateReplayMatched: true,
    sourceBackupDigestMatch: true,
    stageCandidateDigestMatch: true,
    gmailEvidenceDigestMatch: true,
    nonGmailStateUnchanged: true,
    productionBackupCreated: true,
    promotionCandidateCreated: true,
    promotionManifestCreated: true,
    databaseIntegrity: stageDb.integrity,
    activeLocks: stageDb.activeLocks,
    candidateDatabaseIntegrity: candidateDb.integrity,
    candidateActiveLocks: candidateDb.activeLocks,
    networkUsed: false,
    providerClientInstantiated: false,
    credentialsLoaded: false,
    providerContentRead: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    productionWorldStateMutated: false,
    promotionApplyAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  });
}

export function executeGmailReadonlyProductionPromotion({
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
    throw new GmailReadonlyPromotionError(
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
    throw new GmailReadonlyPromotionError(
      "Production durable base changed after Gmail promotion preflight",
      "source_durable_base_changed",
    );
  }
  requireManifestReplay(stageReplay, manifest.stageExpectedDigest, manifest.stageActualDigest, "stage_changed_after_promotion_preflight");
  requireManifestReplay(backupReplay, manifest.backupExpectedDigest, manifest.backupActualDigest, "backup_changed_after_promotion_preflight");
  requireManifestReplay(candidateReplay, manifest.candidateExpectedDigest, manifest.candidateActualDigest, "candidate_changed_after_promotion_preflight");

  for (const dbPath of [manifest.sourcePath, manifest.stagePath, manifest.backupPath, manifest.candidatePath]) {
    if (durableNonGmailDigest(dbPath, samePath(dbPath, manifest.sourcePath) ? sourceAccess : {}) !== manifest.nonGmailDigest) {
      throw new GmailReadonlyPromotionError("Non-Gmail durable state changed after promotion preflight", "non_gmail_state_changed");
    }
    assertNoPendingSqliteWalFrames(dbPath);
  }
  requireHealthyDatabase(manifest.stagePath, "stage_database_invalid");
  requireHealthyDatabase(manifest.candidatePath, "candidate_database_invalid");

  const stageVerification = verifyGmailReadonlyStageAfterExecution({
    stagePath: manifest.stagePath,
    manifestPath: manifest.stageManifestPath,
    account: manifest.account,
    sourceOwnerProof: ownership.owned ? ownerProof : null,
    sourcePublicationBarrierId: ownership.owned ? publicationBarrierId : null,
  });
  if (stageVerification.status !== "verified_stage_evidence") {
    throw new GmailReadonlyPromotionError("Stage is no longer verified", "stage_not_verified");
  }
  const stageGmail = requirePromotableGmailState(manifest.stagePath, manifest.account, "stage_not_promotable");
  const candidateGmail = requirePromotableGmailState(manifest.candidatePath, manifest.account, "candidate_not_promotable");
  if (gmailEvidenceFingerprint(stageGmail) !== manifest.gmailEvidenceDigest || gmailEvidenceFingerprint(candidateGmail) !== manifest.gmailEvidenceDigest) {
    throw new GmailReadonlyPromotionError("Gmail evidence changed after promotion preflight", "gmail_evidence_changed");
  }
  if (expectedManifestBinding !== null
    && computeWorldStateDurableFingerprint(manifest.candidatePath) !== expectedManifestBinding.candidateDurableFingerprint) {
    throw new GmailReadonlyPromotionError(
      "Promotion candidate complete durable state changed after binding",
      "candidate_durable_changed_after_binding",
    );
  }

  if (fs.existsSync(manifest.originalArchivePath) || fs.existsSync(manifest.failedCandidatePath)) {
    throw new GmailReadonlyPromotionError("Promotion recovery path already exists", "promotion_artifact_exists");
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
    if (verification.status !== "verified_production_gmail_state") {
      throw new GmailReadonlyPromotionError("Promoted production Gmail verification failed", "production_verification_failed");
    }
    removeInertSqliteSidecars(manifest.sourcePath);
    return Object.freeze({
      ...verification,
      version: GMAIL_READONLY_PROMOTION_VERSION,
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
      gmailWriteAuthorized: false,
      absenceClaimAllowed: false,
      teamsAbsenceClaimAllowed: false,
    });
  } catch (cause) {
    const rollback = rollbackPromotion({
      manifest,
      sourceArchived,
      candidateInstalled,
      sourceAccess,
    });
    if (!rollback.restored) {
      throw new GmailReadonlyPromotionError("Gmail promotion failed and automatic rollback could not be verified", "promotion_rollback_failed", cause);
    }
    if (cause instanceof GmailReadonlyPromotionError) throw cause;
    throw new GmailReadonlyPromotionError("Gmail promotion failed and production was restored", "promotion_apply_failed", cause);
  }
}

export function verifyGmailReadonlyProductionPromotion({ promotionManifestPath } = {}) {
  const manifestPath = normalizeAbsolutePath(promotionManifestPath, "promotionManifestPath");
  const manifest = readPromotionManifest(manifestPath);
  if (!fs.existsSync(manifest.sourcePath)) {
    throw new GmailReadonlyPromotionError("Production World State is missing", "promotion_artifact_missing");
  }
  return verifyPromotedProduction(manifest);
}

export function defaultGmailReadonlyPromotionManifestPath(candidatePath) {
  return `${normalizeAbsolutePath(candidatePath, "candidatePath")}${GMAIL_READONLY_PROMOTION_MANIFEST_SUFFIX}`;
}

function verifyPromotedProduction(manifest, sourceAccess = {}) {
  const productionReplay = requireMatchedReplay(manifest.sourcePath, "production_replay_mismatch", sourceAccess);
  requireReplayEqual(productionReplay, { expectedDigest: manifest.stageExpectedDigest, actualDigest: manifest.stageActualDigest }, "production_stage_digest_mismatch");

  const nonGmailDigest = durableNonGmailDigest(manifest.sourcePath, sourceAccess);
  const gmail = verifyGmailReadonlyWorldState({
    dbPath: manifest.sourcePath,
    account: manifest.account,
    ...sourceAccess,
  });
  const db = inspectDatabase(manifest.sourcePath, sourceAccess);
  const evidenceDigest = gmailEvidenceFingerprint(gmail);
  const failureCodes = new Set(gmail.failureCodes || []);
  if (nonGmailDigest !== manifest.nonGmailDigest) failureCodes.add("non_gmail_state_changed");
  if (db.integrity !== "ok") failureCodes.add("database_integrity_failed");
  if (db.schemaVersion !== EXPECTED_SCHEMA_VERSION) failureCodes.add("database_schema_invalid");
  if (db.activeLocks !== 0) failureCodes.add("active_ingestion_locks");
  if (gmail.status !== "verified_promotable") failureCodes.add("gmail_scope_not_promotable");
  if (evidenceDigest !== manifest.gmailEvidenceDigest) failureCodes.add("gmail_evidence_changed");
  if (gmail.entityCount !== manifest.entityCount) failureCodes.add("gmail_entity_count_changed");
  if (gmail.receiptCount !== manifest.receiptCount) failureCodes.add("gmail_receipt_count_changed");
  if (gmail.healthCount !== manifest.healthCount) failureCodes.add("gmail_health_count_changed");
  if (gmail.healthState !== manifest.healthState) failureCodes.add("gmail_health_state_changed");
  if (gmail.zeroMatchingMessages !== manifest.zeroMatchingMessages) failureCodes.add("gmail_zero_state_changed");

  return Object.freeze({
    status: failureCodes.size === 0 ? "verified_production_gmail_state" : "invalid_production_gmail_state",
    sourceAccount: manifest.account,
    replayMatched: true,
    replayDigest: productionReplay.actualDigest,
    stageReplayDigestMatch: productionReplay.actualDigest === manifest.stageActualDigest,
    nonGmailStateUnchanged: nonGmailDigest === manifest.nonGmailDigest,
    gmailEvidenceDigestMatch: evidenceDigest === manifest.gmailEvidenceDigest,
    gmailVerifierStatus: gmail.status,
    databaseIntegrity: db.integrity,
    schemaVersion: db.schemaVersion,
    activeLocks: db.activeLocks,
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
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
    stagePromotionAuthorized: false,
  });
}

function requirePromotableGmailState(dbPath, account, code) {
  const gmail = verifyGmailReadonlyWorldState({ dbPath, account });
  if (gmail.status !== "verified_promotable" || (gmail.failureCodes || []).length !== 0) {
    throw new GmailReadonlyPromotionError("Gmail World State is not verified promotable", code);
  }
  return gmail;
}

function gmailEvidenceFingerprint(gmail) {
  return sha256(canonicalJson({
    status: gmail.status,
    sourceType: gmail.sourceType,
    scope: gmail.scope,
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
    absenceClaimAllowed: gmail.absenceClaimAllowed,
    teamsAbsenceClaimAllowed: gmail.teamsAbsenceClaimAllowed,
    databaseReadOnly: gmail.databaseReadOnly,
    networkUsed: gmail.networkUsed,
    providerClientInstantiated: gmail.providerClientInstantiated,
    credentialsLoaded: gmail.credentialsLoaded,
    failureCodes: [...(gmail.failureCodes || [])].sort(),
  }));
}

function requireHealthyDatabase(dbPath, code) {
  const db = inspectDatabase(dbPath);
  if (db.integrity !== "ok" || db.schemaVersion !== EXPECTED_SCHEMA_VERSION || db.activeLocks !== 0) {
    throw new GmailReadonlyPromotionError("World State database invariants are not promotion-safe", code);
  }
  return db;
}

function inspectDatabase(dbPath, {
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
    db.exec("COMMIT");
    return Object.freeze({ integrity, schemaVersion, activeLocks });
  } catch (cause) {
    try { db?.exec("ROLLBACK"); } catch { /* preserve original failure */ }
    throw new GmailReadonlyPromotionError("Could not inspect Gmail promotion database", "promotion_database_inspection_failed", cause);
  } finally {
    try { db?.close(); } finally { accessLease?.release(); }
  }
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
    if (durableNonGmailDigest(manifest.sourcePath, sourceAccess) !== manifest.nonGmailDigest) return { restored: false };
    return { restored: true };
  } catch {
    return { restored: false };
  }
}

function normalizePreparationPaths({ sourcePath, stagePath, stageManifestPath, backupPath, candidatePath, promotionManifestPath, nowUnix }) {
  const source = normalizeAbsolutePath(sourcePath, "sourcePath");
  const stage = normalizeAbsolutePath(stagePath, "stagePath");
  const stageManifest = stageManifestPath ? normalizeAbsolutePath(stageManifestPath, "stageManifestPath") : `${stage}.gmail-stage.json`;
  const backup = normalizeAbsolutePath(backupPath, "backupPath");
  const candidate = normalizeAbsolutePath(candidatePath, "candidatePath");
  const promotionManifest = promotionManifestPath ? normalizeAbsolutePath(promotionManifestPath, "promotionManifestPath") : defaultGmailReadonlyPromotionManifestPath(candidate);
  const originalArchivePath = `${source}.pre-gmail-promotion-${nowUnix}`;
  const failedCandidatePath = `${source}.failed-gmail-promotion-${nowUnix}`;
  const values = [source, stage, stageManifest, backup, candidate, promotionManifest, originalArchivePath, failedCandidatePath];
  for (let i = 0; i < values.length; i += 1) {
    for (let j = i + 1; j < values.length; j += 1) {
      if (samePath(values[i], values[j])) throw new GmailReadonlyPromotionError("Promotion paths must be distinct", "promotion_path_collision");
    }
  }
  return Object.freeze({ sourcePath: source, stagePath: stage, stageManifestPath: stageManifest, backupPath: backup, candidatePath: candidate, promotionManifestPath: promotionManifest, originalArchivePath, failedCandidatePath });
}

function readStageBindingManifest(manifestPath) {
  const value = readJsonFile(manifestPath, "stage_manifest_invalid");
  if (!value || value.version !== GMAIL_READONLY_STAGE_VERSION || typeof value.sourcePath !== "string" || typeof value.stagePath !== "string"
    || !isSha(value.sourceExpectedDigest) || !isSha(value.sourceActualDigest)
    || !isSha(value.sourceDurableFingerprint) || !isSha(value.nonGmailDigest)) {
    throw new GmailReadonlyPromotionError("Gmail stage manifest is invalid", "stage_manifest_invalid");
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
    throw new GmailReadonlyPromotionError(
      "Gmail promotion JSON artifact is unavailable or invalid",
      "promotion_manifest_invalid",
      cause,
    );
  }
  if (!value || value.version !== GMAIL_READONLY_PROMOTION_VERSION || value.schemaVersion !== EXPECTED_SCHEMA_VERSION || !ACCOUNT.test(value.account || "")
    || !isSha(value.sourceExpectedDigest) || !isSha(value.sourceActualDigest)
    || !isSha(value.sourceDurableFingerprint)
    || !isSha(value.stageExpectedDigest) || !isSha(value.stageActualDigest)
    || !isSha(value.backupExpectedDigest) || !isSha(value.backupActualDigest) || !isSha(value.candidateExpectedDigest) || !isSha(value.candidateActualDigest)
    || !isSha(value.nonGmailDigest) || !isSha(value.gmailEvidenceDigest) || !Number.isInteger(value.entityCount) || value.entityCount < 0
    || !Number.isInteger(value.receiptCount) || value.receiptCount < 0 || !Number.isInteger(value.healthCount) || value.healthCount < 0
    || typeof value.healthState !== "string" || typeof value.zeroMatchingMessages !== "boolean") {
    throw new GmailReadonlyPromotionError("Gmail promotion manifest contract is invalid", "promotion_manifest_invalid");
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
    throw new GmailReadonlyPromotionError(
      "Promotion manifest no longer matches the prepared publication binding",
      "promotion_manifest_binding_mismatch",
    );
  }
  for (const key of keys) {
    if (typeof expected[key] !== "string" || !samePath(manifest[key], expected[key])) {
      throw new GmailReadonlyPromotionError(
        "Promotion manifest artifact paths no longer match the prepared publication binding",
        "promotion_manifest_binding_mismatch",
      );
    }
  }
}

function validateManifestFiles(manifest) {
  for (const key of ["sourcePath", "stagePath", "stageManifestPath", "backupPath", "candidatePath"]) {
    if (!fs.existsSync(manifest[key])) throw new GmailReadonlyPromotionError("Promotion manifest references a missing artifact", "promotion_artifact_missing");
  }
}

function readJsonFile(filePath, code) {
  try { return JSON.parse(fs.readFileSync(filePath, "utf8")); }
  catch (cause) { throw new GmailReadonlyPromotionError("Promotion JSON artifact is unavailable or invalid", code, cause); }
}

function writeExclusiveJson(filePath, value) {
  try {
    fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (cause) {
    throw new GmailReadonlyPromotionError("Could not write Gmail promotion manifest", "promotion_manifest_write_failed", cause);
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
      throw new GmailReadonlyPromotionError(
        "Gmail promotion was rejected by the World State ownership boundary",
        cause.code,
        cause,
      );
    }
    throw cause;
  }
}

function requireMatchedReplay(dbPath, code, access = {}) {
  const replay = verifyReplay(dbPath, access);
  if (replay.matched !== true) throw new GmailReadonlyPromotionError("World State replay did not match", code);
  return replay;
}

function requireReplayEqual(left, right, code) {
  if (left.expectedDigest !== right.expectedDigest || left.actualDigest !== right.actualDigest) {
    throw new GmailReadonlyPromotionError("World State replay digests differ", code);
  }
}

function requireManifestReplay(replay, expectedDigest, actualDigest, code) {
  if (replay.expectedDigest !== expectedDigest || replay.actualDigest !== actualDigest) {
    throw new GmailReadonlyPromotionError("World State changed after promotion preflight", code);
  }
}

function assertNoPendingSqliteWalFrames(dbPath) {
  const walPath = `${dbPath}-wal`;
  if (!fs.existsSync(walPath)) return;
  let size;
  try { size = fs.statSync(walPath).size; }
  catch (cause) { throw new GmailReadonlyPromotionError("Could not inspect SQLite WAL sidecar", "sqlite_sidecar_inspection_failed", cause); }
  if (size !== 0) {
    throw new GmailReadonlyPromotionError("SQLite WAL contains data; promotion requires a checkpointed quiescent database", "sqlite_wal_frames_present");
  }
}

function removeInertSqliteSidecars(dbPath) {
  assertNoPendingSqliteWalFrames(dbPath);
  try {
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
  } catch (cause) {
    throw new GmailReadonlyPromotionError("Could not remove inert SQLite sidecars", "sqlite_sidecar_cleanup_failed", cause);
  }
}

function normalizeAbsolutePath(value, name) {
  if (typeof value !== "string" || value.length < 1 || value.length > 4_096 || !path.isAbsolute(value)) {
    throw new GmailReadonlyPromotionError(`${name} must be a bounded absolute path`, "invalid_promotion_path");
  }
  return path.resolve(value);
}

function validateAccount(account) {
  if (typeof account !== "string" || !ACCOUNT.test(account)) {
    throw new GmailReadonlyPromotionError("Gmail account identifier is invalid", "invalid_account_id");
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
