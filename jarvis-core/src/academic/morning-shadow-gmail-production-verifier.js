import { canonicalJson, sha256 } from "../canonical.js";
import { openReadOnlySnapshotGuard } from "../read-only-snapshot-guard.js";
import { openReadOnlyStore } from "../read-only-store.js";
import { verifyGmailReadonlyWorldState } from "./gmail-readonly-world-state-verifier.js";
import { buildLocalMorningShadowReadModel } from "./morning-shadow-read-model.js";

export const MORNING_SHADOW_GMAIL_PRODUCTION_VERIFIER_VERSION = "morning-shadow-gmail-production-verifier-v1";

const ACCOUNT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export class MorningShadowGmailProductionVerificationError extends Error {
  constructor(message, code = "morning_shadow_gmail_production_verification_error", cause) {
    super(message, { cause });
    this.name = "MorningShadowGmailProductionVerificationError";
    this.code = code;
  }
}

/**
 * Verify that a fully verified/promotable production Gmail World State scope is
 * consumed by Morning Shadow only as privacy-minimal source health.
 *
 * The verifier opens World State through read-only readers and compares the
 * Morning Shadow model with and without Gmail. Gmail is allowed to change only
 * source-health / overall-health surfaces; all semantic academic surfaces must
 * remain identical.
 *
 * A separate read-only SQLite transaction is held open across both independent
 * read paths. PRAGMA data_version is checked on that same connection after the
 * snapshot closes, so any concurrent SQLite commit during the verification
 * window fails closed without treating empty WAL/SHM housekeeping as mutation.
 */
export function verifyMorningShadowGmailProductionIntegration({
  dbPath,
  moodleAccount,
  gmailAccount,
  nowUnix,
  horizonDays = 14,
} = {}) {
  validateAccount(moodleAccount, "moodleAccount");
  validateAccount(gmailAccount, "gmailAccount");
  if (!Number.isInteger(nowUnix) || nowUnix < 0) {
    throw new TypeError("nowUnix must be a non-negative integer");
  }
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 90) {
    throw new RangeError("horizonDays must be between 1 and 90");
  }

  const snapshotGuard = openReadOnlySnapshotGuard(dbPath);
  try {
    const worldStateVerification = verifyGmailReadonlyWorldState({ dbPath, account: gmailAccount });
    assertWorldStateVerifierEvidence(worldStateVerification);

    const store = openReadOnlyStore(dbPath);
    let evidence;
    try {
      const status = store.getStatus();
      if (status.integrity !== "ok" || status.schemaVersion !== 3 || status.activeLocks !== 0) {
        throw new MorningShadowGmailProductionVerificationError(
          "Production World State is not safe for Morning Shadow verification",
          "production_world_state_not_readable",
        );
      }

      const baseline = buildLocalMorningShadowReadModel({
        store,
        moodleAccount,
        nowUnix,
        horizonDays,
      });
      const integrated = buildLocalMorningShadowReadModel({
        store,
        moodleAccount,
        gmailAccount,
        nowUnix,
        horizonDays,
      });

      const gmail = integrated.gmail;
      const gmailHealth = integrated.morning?.sourceHealth?.gmail || null;
      if (!gmail || gmail.version !== "gmail-readonly-read-model-v1" || !gmailHealth) {
        throw new MorningShadowGmailProductionVerificationError(
          "Gmail World State is not connected to the expected Morning Shadow health path",
          "gmail_morning_shadow_unavailable",
        );
      }

      const durableContractAligned = gmail.durableStateValid === true
        && Array.isArray(gmail.contractFailureCodes)
        && gmail.contractFailureCodes.length === 0
        && gmail.receiptCount === worldStateVerification.receiptCount
        && gmail.healthState === worldStateVerification.healthState
        && gmail.zeroMatchingMessages === worldStateVerification.zeroMatchingMessages
        && gmail.scopeComplete === worldStateVerification.scopeComplete;
      if (!durableContractAligned) {
        throw new MorningShadowGmailProductionVerificationError(
          "Gmail read model disagrees with the full World State verifier",
          "gmail_durable_contract_mismatch",
        );
      }

      const authorityBounded = gmail.semanticContentAvailable === false
        && gmail.semanticRecognitionAuthorized === false
        && gmail.contentTrust === "untrusted"
        && gmail.instructionAuthority === "none"
        && gmail.absenceClaimAllowed === false
        && gmail.teamsAbsenceClaimAllowed === false
        && gmail.externalWriteAuthorized === false
        && gmailHealth.absenceClaimAllowed === false
        && gmailHealth.teamsAbsenceClaimAllowed === false;
      if (!authorityBounded) {
        throw new MorningShadowGmailProductionVerificationError(
          "Gmail Morning Shadow authority boundary expanded",
          "gmail_authority_boundary_mismatch",
        );
      }

      const semanticSurfaceUnchanged = morningSemanticFingerprint(baseline.morning)
        === morningSemanticFingerprint(integrated.morning);
      if (!semanticSurfaceUnchanged) {
        throw new MorningShadowGmailProductionVerificationError(
          "Gmail changed Morning Shadow semantic academic output",
          "gmail_semantic_surface_changed",
        );
      }

      evidence = {
        version: MORNING_SHADOW_GMAIL_PRODUCTION_VERIFIER_VERSION,
        status: "verified_gmail_morning_shadow_health_integration",
        sourceAccount: gmailAccount,
        generatedAtUnix: nowUnix,
        horizonDays,
        morningShadowVersion: integrated.morning.version,
        morningShadowReadModelVersion: integrated.version,
        gmailReadModelVersion: gmail.version,
        gmailWorldStateVerifierVersion: worldStateVerification.version,
        gmailWorldStateVerifierStatus: worldStateVerification.status,
        worldStateReplayEligible: worldStateVerification.replayEligible === true,
        verificationLineageValid: worldStateVerification.verificationLineageValid === true,
        checkpointValid: worldStateVerification.checkpointValid === true,
        projectionValid: worldStateVerification.projectionValid === true,
        durableContractAligned,
        databaseIntegrity: status.integrity,
        schemaVersion: status.schemaVersion,
        activeLocks: status.activeLocks,
        databaseReadOnly: store.databaseReadOnly === true && snapshotGuard.databaseReadOnly === true,
        receiptCount: gmail.receiptCount,
        healthState: gmail.healthState,
        zeroMatchingMessages: gmail.zeroMatchingMessages,
        scopeComplete: gmail.scopeComplete,
        coverageClaim: gmail.coverageClaim,
        gmailFreshnessPolicyId: gmail.freshness?.policyId || null,
        gmailFreshnessState: gmail.freshness?.state || "unknown",
        gmailLastVerifiedAtUnix: Number.isInteger(gmail.freshness?.lastVerifiedAtUnix)
          ? gmail.freshness.lastVerifiedAtUnix
          : null,
        gmailAgeSeconds: Number.isInteger(gmail.freshness?.ageSeconds)
          ? gmail.freshness.ageSeconds
          : null,
        gmailSourceHealthStatus: gmailHealth.status,
        gmailSourceHealthFreshnessState: gmailHealth.freshnessState,
        healthLimitationCodes: boundedLimitationCodes(gmail.healthLimitations),
        capabilityLimitationCodes: boundedLimitationCodes(gmail.capabilityLimitations),
        coverageLimitationCodes: boundedLimitationCodes(gmail.coverageLimitations),
        sourceHealthLimitationCodes: boundedLimitationCodes(gmailHealth.limitations),
        semanticSurfaceUnchanged,
        semanticContentAvailable: false,
        semanticRecognitionAuthorized: false,
        contentTrust: "untrusted",
        instructionAuthority: "none",
        providerReadPerformed: false,
        networkUsed: false,
        providerClientInstantiated: false,
        credentialsLoaded: false,
        providerContentReturnedToOperator: false,
        providerContentLogged: false,
        productionWorldStateMutated: false,
        externalWriteAuthorized: false,
        gmailWriteAuthorized: false,
        absenceClaimAllowed: false,
        teamsAbsenceClaimAllowed: false,
      };
    } finally {
      store.close();
    }

    const snapshotEvidence = snapshotGuard.verifyAndClose();
    return Object.freeze({ ...evidence, ...snapshotEvidence });
  } catch (cause) {
    snapshotGuard.abortAndClose();
    throw cause;
  }
}

function assertWorldStateVerifierEvidence(evidence) {
  const valid = evidence?.status === "verified_promotable"
    && evidence?.sourceType === "gmail"
    && evidence?.scope === "academic_mail_receipts"
    && evidence?.checkpointValid === true
    && evidence?.projectionValid === true
    && evidence?.replayEligible === true
    && evidence?.verificationLineageValid === true
    && evidence?.databaseReadOnly === true
    && evidence?.networkUsed === false
    && evidence?.providerClientInstantiated === false
    && evidence?.credentialsLoaded === false
    && evidence?.absenceClaimAllowed === false
    && evidence?.teamsAbsenceClaimAllowed === false
    && Array.isArray(evidence?.failureCodes)
    && evidence.failureCodes.length === 0;
  if (!valid) {
    throw new MorningShadowGmailProductionVerificationError(
      "Gmail production World State is not fully verified/promotable",
      "gmail_world_state_not_promotable",
    );
  }
}

function morningSemanticFingerprint(morning) {
  if (!morning || typeof morning !== "object") {
    throw new MorningShadowGmailProductionVerificationError(
      "Morning Shadow model is unavailable",
      "morning_shadow_model_unavailable",
    );
  }
  const {
    overallHealth: _overallHealth,
    sourceHealth: _sourceHealth,
    sourceHealthVersion: _sourceHealthVersion,
    ...semanticSurface
  } = morning;
  return sha256(canonicalJson(semanticSurface));
}

function boundedLimitationCodes(limitations) {
  if (!Array.isArray(limitations)) return Object.freeze([]);
  const result = [];
  for (const item of limitations) {
    const code = typeof item === "string" ? item : item?.code;
    if (typeof code !== "string" || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(code)) continue;
    if (!result.includes(code)) result.push(code);
    if (result.length >= 20) break;
  }
  return Object.freeze(result);
}

function validateAccount(value, name) {
  if (typeof value !== "string" || !ACCOUNT.test(value)) {
    throw new TypeError(`${name} is invalid`);
  }
}
