import fs from "node:fs";
import path from "node:path";
import { verifyGmailReadonlyStagePreExecution } from "./gmail-readonly-stage.js";

export const GMAIL_READONLY_STAGE_OPERATOR_VERSION = "gmail-readonly-stage-operator-gate-v1";

export class GmailReadonlyStageOperatorError extends Error {
  constructor(message, code = "gmail_stage_operator_error", cause) {
    super(message, { cause });
    this.name = "GmailReadonlyStageOperatorError";
    this.code = code;
  }
}

export async function executePreparedGmailReadonlyStageGate({
  stagePath,
  manifestPath = null,
  envFile,
  lookbackDays = 7,
  executeLive,
  executeVerifier,
} = {}) {
  const stage = normalizeAbsolutePath(stagePath, "stagePath");
  const manifest = manifestPath === null ? null : normalizeAbsolutePath(manifestPath, "manifestPath");
  const credentialFile = normalizeAbsolutePath(envFile, "envFile");
  if (!Number.isInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 14) {
    throw new GmailReadonlyStageOperatorError("lookbackDays must be between 1 and 14", "invalid_lookback_days");
  }
  if (typeof executeLive !== "function" || typeof executeVerifier !== "function") {
    throw new TypeError("Gmail stage operator executors are required");
  }
  if (!fs.existsSync(stage) || !fs.statSync(stage).isFile()) {
    throw new GmailReadonlyStageOperatorError("Prepared Gmail stage does not exist", "stage_not_found");
  }
  if (!fs.existsSync(credentialFile) || !fs.statSync(credentialFile).isFile()) {
    throw new GmailReadonlyStageOperatorError("Gmail credential file does not exist", "credential_file_missing");
  }

  // Re-prove source/stage binding and drift before the child process is allowed
  // to load credential material.
  verifyGmailReadonlyStagePreExecution({ stagePath: stage, manifestPath: manifest });

  let live;
  try {
    live = await executeLive({
      stagePath: stage,
      manifestPath: manifest,
      envFile: credentialFile,
      lookbackDays,
    });
  } catch (cause) {
    throw preserveChildError(cause, "gmail_stage_live_child_failed");
  }
  assertLiveEvidence(live);

  let verified;
  try {
    verified = await executeVerifier({ stagePath: stage, manifestPath: manifest, account: live.sourceAccount });
  } catch (cause) {
    throw preserveChildError(cause, "gmail_stage_verifier_child_failed");
  }
  assertVerifierEvidence(verified);
  assertCrossEvidence(live, verified);

  return Object.freeze({
    version: GMAIL_READONLY_STAGE_OPERATOR_VERSION,
    status: "verified_stage_evidence",
    sourceAccount: live.sourceAccount,
    lookbackDays,
    inserted: boundedInteger(live.inserted),
    duplicates: boundedInteger(live.duplicates),
    changed: boundedInteger(live.changed),
    restored: boundedInteger(live.restored),
    removed: boundedInteger(live.removed),
    entityCount: verified.entityCount,
    receiptCount: verified.receiptCount,
    healthCount: verified.healthCount,
    healthState: verified.healthState,
    zeroMatchingMessages: verified.zeroMatchingMessages,
    scopeComplete: verified.scopeComplete,
    stageReplayDigest: verified.stageReplayDigest,
    sourceWorldStateUnchanged: true,
    nonGmailStateUnchanged: true,
    stageReplayMatched: true,
    databaseIntegrity: "ok",
    schemaVersion: 3,
    activeLocks: 0,
    checkpointPresent: true,
    checkpointValid: true,
    queryContractBound: true,
    bootstrapProvenancePresent: true,
    projectionStatus: verified.projectionStatus,
    projectionValid: true,
    replayEligible: true,
    verificationLineageValid: true,
    failureCodes: Object.freeze([]),
    liveChildOperationMode: "read_only",
    liveChildNetworkEnabled: true,
    verifierChildOperationMode: "halt",
    verifierChildNetworkEnabled: false,
    credentialSource: "local_env_file",
    providerContentPersistedToStage: true,
    providerContentPersistedToProduction: false,
    providerContentReturnedToOperator: false,
    providerContentLogged: false,
    rawBodyPersisted: false,
    rawHtmlPersisted: false,
    rawHeadersPersisted: false,
    rawAddressesPersisted: false,
    urlsPersisted: false,
    attachmentsDownloaded: false,
    contentTrust: "untrusted",
    instructionAuthority: "none",
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    productionWorldStateWriteAuthorized: false,
    stagePromotionAuthorized: false,
    parentEnvironmentMutationAttempted: false,
    secretValuesPrinted: false,
  });
}

function assertLiveEvidence(value) {
  const valid = value?.status === "verified_stage_evidence"
    && typeof value?.sourceAccount === "string"
    && value.sourceWorldStateUnchanged === true
    && value.nonGmailStateUnchanged === true
    && value.stageReplayMatched === true
    && typeof value.stageReplayDigest === "string"
    && value.databaseIntegrity === "ok"
    && value.schemaVersion === 3
    && value.activeLocks === 0
    && value.gmailVerifierStatus === "verified_promotable"
    && value.checkpointPresent === true
    && value.checkpointValid === true
    && value.queryContractBound === true
    && value.bootstrapProvenancePresent === true
    && value.projectionValid === true
    && value.replayEligible === true
    && value.verificationLineageValid === true
    && Array.isArray(value.failureCodes)
    && value.failureCodes.length === 0
    && value.providerContentPersistedToStage === true
    && value.providerContentPersistedToProduction === false
    && value.providerContentReturnedToOperator === false
    && value.providerContentLogged === false
    && value.rawBodyPersisted === false
    && value.rawHtmlPersisted === false
    && value.rawHeadersPersisted === false
    && value.rawAddressesPersisted === false
    && value.urlsPersisted === false
    && value.attachmentsDownloaded === false
    && value.contentTrust === "untrusted"
    && value.instructionAuthority === "none"
    && value.absenceClaimAllowed === false
    && value.teamsAbsenceClaimAllowed === false
    && value.externalWriteAuthorized === false
    && value.gmailWriteAuthorized === false
    && value.productionWorldStateWriteAuthorized === false
    && value.stagePromotionAuthorized === false
    && value.secretValuesPrinted === false;
  if (!valid) {
    throw new GmailReadonlyStageOperatorError(
      "Gmail staged-live child returned invalid evidence",
      "gmail_stage_live_evidence_invalid",
    );
  }
}

function assertVerifierEvidence(value) {
  const valid = value?.status === "verified_stage_evidence"
    && typeof value?.sourceAccount === "string"
    && value.sourceWorldStateUnchanged === true
    && value.nonGmailStateUnchanged === true
    && value.stageReplayMatched === true
    && typeof value.stageReplayDigest === "string"
    && value.databaseIntegrity === "ok"
    && value.schemaVersion === 3
    && value.activeLocks === 0
    && value.gmailVerifierStatus === "verified_promotable"
    && value.checkpointPresent === true
    && value.checkpointValid === true
    && value.queryContractBound === true
    && value.bootstrapProvenancePresent === true
    && value.projectionValid === true
    && value.replayEligible === true
    && value.verificationLineageValid === true
    && Array.isArray(value.failureCodes)
    && value.failureCodes.length === 0
    && value.networkUsed === false
    && value.providerClientInstantiated === false
    && value.credentialsLoaded === false
    && value.providerContentReturnedToOperator === false
    && value.providerContentLogged === false
    && value.absenceClaimAllowed === false
    && value.teamsAbsenceClaimAllowed === false
    && value.externalWriteAuthorized === false
    && value.gmailWriteAuthorized === false
    && value.productionWorldStateWriteAuthorized === false
    && value.stagePromotionAuthorized === false;
  if (!valid) {
    throw new GmailReadonlyStageOperatorError(
      "Gmail offline verifier child returned invalid evidence",
      "gmail_stage_verifier_evidence_invalid",
    );
  }
}

function assertCrossEvidence(live, verified) {
  const fields = [
    "sourceAccount",
    "stageReplayDigest",
    "entityCount",
    "receiptCount",
    "healthCount",
    "healthState",
    "zeroMatchingMessages",
    "scopeComplete",
    "projectionStatus",
  ];
  for (const field of fields) {
    if (live[field] !== verified[field]) {
      throw new GmailReadonlyStageOperatorError(
        `Gmail live/verifier evidence disagrees on ${field}`,
        "gmail_stage_cross_evidence_mismatch",
      );
    }
  }
}

function preserveChildError(cause, fallbackCode) {
  if (cause instanceof GmailReadonlyStageOperatorError) return cause;
  const error = new GmailReadonlyStageOperatorError("Gmail stage child process failed", fallbackCode, cause);
  if (typeof cause?.code === "string" && /^[a-z0-9][a-z0-9_-]{0,79}$/.test(cause.code)) {
    error.code = cause.code;
  }
  return error;
}

function normalizeAbsolutePath(value, name) {
  if (typeof value !== "string" || value.length < 1 || value.length > 4_096 || !path.isAbsolute(value)) {
    throw new GmailReadonlyStageOperatorError(`${name} must be a bounded absolute path`, "invalid_stage_path");
  }
  return path.resolve(value);
}

function boundedInteger(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}
