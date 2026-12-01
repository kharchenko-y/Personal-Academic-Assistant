import path from "node:path";
import { ACADEMIC_FRESHNESS_POLICY } from "../freshness.js";
import { verifyReplay } from "../replay.js";
import {
  acquireWorldStateOwnership,
  advanceWorldStateOwnedGeneration,
  completeWorldStatePublication,
  establishWorldStatePublicationBarrier,
  inspectWorldStateAccess,
  releaseWorldStateOwnership,
} from "../world-state-access-ownership.js";
import { computeWorldStateDurableFingerprint } from "../world-state-durable-fingerprint.js";
import {
  normalizeMoodleSourceEvidence,isArmedOfflineMoodlePrefixSettlement,
  verifyOfflineMoodlePrefixSettlement,
} from "./scheduled-acquisition-moodle-source-evidence.js";

export const SUPERVISED_ACQUISITION_CYCLE_VERSION = "supervised-academic-acquisition-cycle-v1";
export const SUPERVISED_ACQUISITION_PLAN_VERSION = "supervised-academic-acquisition-plan-v1";
export const SUPERVISED_ACQUISITION_AUTHORITY_VERSION = "supervised-academic-acquisition-authority-v1";

const SHA256 = /^[a-f0-9]{64}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const ERROR_CODE = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const SOURCE_ORDER = Object.freeze(["moodle", "calendar", "gmail"]);
const MOODLE_SOURCE_ORDER = Object.freeze(Object.keys(ACADEMIC_FRESHNESS_POLICY.sources));
const MOODLE_SOURCE_SET = new Set(MOODLE_SOURCE_ORDER);
const authorityBrand = new WeakSet();
const consumedAuthority = new WeakSet();
const planBrand = new WeakSet();

if (MOODLE_SOURCE_ORDER.length !== 8) {
  throw new Error("ACQ-1B requires exactly the current eight Moodle freshness-policy sources");
}

export class SupervisedAcquisitionCycleError extends Error {
  constructor(message, code = "supervised_acquisition_cycle_error", cause) {
    super(message, { cause });
    this.name = "SupervisedAcquisitionCycleError";
    this.code = code;
  }
}

export function createSupervisedAcquisitionAuthority({ approved } = {}) {
  if (approved !== true) {
    throw new SupervisedAcquisitionCycleError(
      "Supervised acquisition requires explicit invocation-local approval",
      "acquisition_not_authorized",
    );
  }
  const authority = Object.freeze({
    version: SUPERVISED_ACQUISITION_AUTHORITY_VERSION,
    scope: "academic_readonly_acquisition_once",
    providerReadAuthorized: true,
    providerWriteAuthorized: false,
    externalWriteAuthorized: false,
    schedulerAuthorized: false,
    modelExecutionAuthorized: false,
    durableAuthority: false,
  });
  authorityBrand.add(authority);
  return authority;
}

export function buildSupervisedAcademicAcquisitionPlan({
  moodleRefreshSources = [],
  calendarRegistryDue = false,
  calendarOccurrencesDue = false,
  gmailDue = false,
} = {}) {
  if (!Array.isArray(moodleRefreshSources)) {
    throw new SupervisedAcquisitionCycleError("Moodle refresh source list is invalid", "invalid_acquisition_plan");
  }
  const unique = new Set();
  for (const source of moodleRefreshSources) {
    if (typeof source !== "string" || !MOODLE_SOURCE_SET.has(source) || unique.has(source)) {
      throw new SupervisedAcquisitionCycleError("Moodle refresh source list is outside the admitted policy", "invalid_acquisition_plan");
    }
    unique.add(source);
  }
  for (const value of [calendarRegistryDue, calendarOccurrencesDue, gmailDue]) {
    if (typeof value !== "boolean") {
      throw new SupervisedAcquisitionCycleError("Acquisition due flags must be boolean", "invalid_acquisition_plan");
    }
  }

  const orderedMoodleSources = MOODLE_SOURCE_ORDER.filter((source) => unique.has(source));
  const calendarDue = calendarRegistryDue || calendarOccurrencesDue;
  const plan = Object.freeze({
    version: SUPERVISED_ACQUISITION_PLAN_VERSION,
    sourceOrder: SOURCE_ORDER,
    sources: Object.freeze([
      Object.freeze({
        source: "moodle",
        decision: orderedMoodleSources.length > 0 ? "refresh" : "skip",
        sourceKeys: Object.freeze(orderedMoodleSources),
        scopes: Object.freeze(orderedMoodleSources.map((source) => ACADEMIC_FRESHNESS_POLICY.sources[source].scope)),
      }),
      Object.freeze({
        source: "calendar",
        decision: calendarDue ? "refresh" : "skip",
        sourceKeys: Object.freeze(calendarDue ? ["registry", "occurrences"] : []),
        scopes: Object.freeze(calendarDue ? ["calendar_registry", "calendar_occurrences"] : []),
      }),
      Object.freeze({
        source: "gmail",
        decision: gmailDue ? "refresh" : "skip",
        sourceKeys: Object.freeze(gmailDue ? ["health_receipts"] : []),
        scopes: Object.freeze(gmailDue ? ["academic_mail_receipts"] : []),
      }),
    ]),
  });
  planBrand.add(plan);
  return plan;
}

export async function runSupervisedAcademicAcquisitionCycle({
  dbPath,
  cycleId,
  executionAuthority,
  initialReplayDigest,
  plan,
  operations,
  nowUnix = Math.floor(Date.now() / 1_000),
  publicationMaxWaitMs = 5_000,
  includeMoodleSourceEvidence = false,
  moodleSourceAccount = null,
  completionNowUnix = () => Math.floor(Date.now() / 1_000),
  offlineMoodlePrefixSettlement = null,
} = {}) {
  const databasePath = normalizeAbsolutePath(dbPath);
  requireIdentifier(cycleId, "cycleId");
  requireDigest(initialReplayDigest, "initialReplayDigest");
  plan = requirePlan(plan);
  operations = admitOperations(plan, operations);
  requireUnix(nowUnix);
  if (!Number.isInteger(publicationMaxWaitMs) || publicationMaxWaitMs < 0 || publicationMaxWaitMs > 5_000) {
    throw new SupervisedAcquisitionCycleError("Publication wait is out of bounds", "invalid_publication_wait");
  }
  if (typeof includeMoodleSourceEvidence !== "boolean" ||
    (includeMoodleSourceEvidence && (
      typeof moodleSourceAccount !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(moodleSourceAccount) ||
      typeof completionNowUnix !== "function"
    ))) {
    throw new SupervisedAcquisitionCycleError("Source evidence instrumentation is invalid", "invalid_source_evidence");
  }
  // Only an in-process T3 witness, armed by real branded scheduler
  // reconciliation, can enable this OFFLINE path; boolean/receipt is insufficient.
  if (offlineMoodlePrefixSettlement!==null && (
    !includeMoodleSourceEvidence ||
    process.env.JARVIS_OPERATION_MODE!=="halt" ||
    process.env.JARVIS_ALLOW_NETWORK!=="false" ||
    plan.sources[0].decision!=="refresh" ||
    plan.sources[1].decision!=="skip" || plan.sources[2].decision!=="skip" ||
    plan.sources[0].sourceKeys.join("\0")!=="courses\0capabilities" ||
    plan.sources[0].scopes.join("\0")!=="active_courses\0source_capabilities" ||
    !isArmedOfflineMoodlePrefixSettlement({
      localRunBoundary:offlineMoodlePrefixSettlement,dbPath:databasePath,
      cycleId,sourceAccount:moodleSourceAccount,
      sourceKeys:plan.sources[0].sourceKeys,scopes:plan.sources[0].scopes,
      initialReplayDigest,startedAtUnix:nowUnix,
    })
  )) {
    throw new SupervisedAcquisitionCycleError(
      "Offline Moodle settlement requires genuine branded two-scope admission",
      "offline_prefix_settlement_not_admitted",
    );
  }
  consumeAuthority(executionAuthority);
  let collectedMoodleEvidence = null;
  const envelope = (args) => {
    const legacy = cycleEnvelope(args);
    if (!includeMoodleSourceEvidence) return legacy;
    let endedAtUnix = null;
    try {
      const sampled = completionNowUnix();
      if (Number.isSafeInteger(sampled) && sampled >= nowUnix) endedAtUnix = sampled;
    } catch {
      // Absent completion measurement remains explicitly unknown.
    }
    return Object.freeze({
      ...legacy, completedAtUnix:endedAtUnix,
      moodleSourceEvidence:collectedMoodleEvidence,
      sourceEvidenceTrust:"untrusted",
    });
  };

  const anyRefresh = plan.sources.some((entry) => entry.decision === "refresh");
  if (!anyRefresh) {
    let access;
    try {
      access = inspectWorldStateAccess(databasePath);
    } catch (cause) {
      return noOpAccessFailureEnvelope({
        plan,
        cycleId,
        nowUnix,
        initialReplayDigest,
        errorCode: safeErrorCode(cause, "recovery_required"),
        recoveryRequired: true,
      });
    }
    if (access.owner !== null || access.publication !== null) {
      return noOpAccessFailureEnvelope({
        plan,
        cycleId,
        nowUnix,
        initialReplayDigest,
        errorCode: "recovery_required",
        recoveryRequired: true,
      });
    }
    if (access.leases.some((lease) => lease.kind === "write")) {
      return noOpAccessFailureEnvelope({
        plan,
        cycleId,
        nowUnix,
        initialReplayDigest,
        errorCode: "world_state_busy",
        recoveryRequired: false,
      });
    }

    let replay;
    try {
      replay = verifyReplay(databasePath);
    } catch (cause) {
      return noOpAccessFailureEnvelope({
        plan,
        cycleId,
        nowUnix,
        initialReplayDigest,
        errorCode: safeErrorCode(cause, "world_state_read_unavailable"),
        recoveryRequired: false,
      });
    }
    if (replay.matched !== true) {
      return noOpAccessFailureEnvelope({
        plan,
        cycleId,
        nowUnix,
        initialReplayDigest,
        errorCode: "recovery_required",
        recoveryRequired: true,
      });
    }
    if (replay.actualDigest !== initialReplayDigest) {
      return noOpAccessFailureEnvelope({
        plan,
        cycleId,
        nowUnix,
        initialReplayDigest,
        errorCode: "initial_generation_mismatch",
        recoveryRequired: false,
      });
    }
    return envelope({
      cycleId,
      nowUnix,
      initialReplayDigest,
      finalReplayDigest: initialReplayDigest,
      initialOwnerGeneration: null,
      finalOwnerGeneration: null,
      ownershipAcquired: false,
      status: "no_op",
      stopReason: "all_sources_fresh_or_not_due",
      recoveryRequired: false,
      outcomes: plan.sources.map((step) => freezeOutcome(step, {
        status: "skipped",
        phase: "plan",
        previousReplayDigest: initialReplayDigest,
        nextReplayDigest: initialReplayDigest,
        generationBefore: null,
        generationAfter: null,
      })),
    });
  }

  let owner;
  try {
    owner = await acquireWorldStateOwnership({
      dbPath: databasePath,
      initialReplayDigest,
      nowUnix,
    });
  } catch (cause) {
    const errorCode = safeErrorCode(cause, "ownership_acquire_failed");
    const recoveryRequired = errorCode === "recovery_required";
    return envelope({
      cycleId,
      nowUnix,
      initialReplayDigest,
      finalReplayDigest: null,
      initialOwnerGeneration: null,
      finalOwnerGeneration: null,
      ownershipAcquired: false,
      status: recoveryRequired ? "recovery_required" : "stopped",
      stopReason: errorCode,
      recoveryRequired,
      outcomes: blockedOutcomes(plan.sources, {
        phase: "ownership_acquire",
        errorCode,
        replayDigest: null,
        generation: null,
      }),
      terminalErrorCode: errorCode,
    });
  }
  let currentReplayDigest = owner.expectedReplayDigest;
  let currentGeneration = owner.generation;
  const outcomes = [];

  for (const step of plan.sources) {
    if (step.decision === "skip") {
      outcomes.push(freezeOutcome(step, {
        status: "skipped",
        phase: "plan",
        previousReplayDigest: currentReplayDigest,
        nextReplayDigest: currentReplayDigest,
        generationBefore: currentGeneration,
        generationAfter: currentGeneration,
      }));
      continue;
    }

    if (step.source === "moodle") {
      const result = await executeMoodleStep({
        databasePath,
        step,
        operations,
        owner,
        currentReplayDigest,
        currentGeneration,
        cycleId,
        nowUnix,
        publicationMaxWaitMs,
        includeMoodleSourceEvidence, moodleSourceAccount,
        recordMoodleEvidence:receipt=>{ collectedMoodleEvidence = receipt; },
        offlineMoodlePrefixSettlement,
      });
      outcomes.push(result.outcome);
      if (!result.continueCycle) {
        return envelope({
          cycleId,
          nowUnix,
          initialReplayDigest,
          finalReplayDigest: result.finalReplayDigest,
          initialOwnerGeneration: owner.generation,
          finalOwnerGeneration: result.finalGeneration,
          ownershipAcquired: true,
          status: result.recoveryRequired ? "recovery_required" : "stopped",
          stopReason: result.stopReason,
          recoveryRequired: result.recoveryRequired,
          outcomes: completeStoppedOutcomes(plan.sources, outcomes, {
            errorCode: result.stopReason,
            replayDigest: result.finalReplayDigest,
            generation: result.finalGeneration,
          }),
        });
      }
      currentReplayDigest = result.finalReplayDigest;
      currentGeneration = result.finalGeneration;
      continue;
    }

    const result = await executePublicationStep({
      databasePath,
      step,
      publication: operations[step.source],
      owner,
      currentReplayDigest,
      currentGeneration,
      cycleId,
      nowUnix,
      publicationMaxWaitMs,
    });
    outcomes.push(result.outcome);
    if (!result.continueCycle) {
      return envelope({
        cycleId,
        nowUnix,
        initialReplayDigest,
        finalReplayDigest: result.finalReplayDigest,
        initialOwnerGeneration: owner.generation,
        finalOwnerGeneration: result.finalGeneration,
        ownershipAcquired: true,
        status: result.recoveryRequired ? "recovery_required" : "stopped",
        stopReason: result.stopReason,
        recoveryRequired: result.recoveryRequired,
        outcomes: completeStoppedOutcomes(plan.sources, outcomes, {
          errorCode: result.stopReason,
          replayDigest: result.recoveryRequired ? null : result.finalReplayDigest,
          generation: result.finalGeneration,
        }),
      });
    }
    currentReplayDigest = result.finalReplayDigest;
    currentGeneration = result.finalGeneration;
  }

  try {
    await releaseWorldStateOwnership({
      dbPath: databasePath,
      ownerProof: owner.ownerProof,
      finalReplayDigest: currentReplayDigest,
      maxWaitMs: publicationMaxWaitMs,
    });
  } catch (cause) {
    return envelope({
      cycleId,
      nowUnix,
      initialReplayDigest,
      finalReplayDigest: null,
      initialOwnerGeneration: owner.generation,
      finalOwnerGeneration: null,
      ownershipAcquired: true,
      status: "recovery_required",
      stopReason: "ownership_release_failed",
      recoveryRequired: true,
      outcomes,
      terminalErrorCode: safeErrorCode(cause, "ownership_release_failed"),
    });
  }

  return envelope({
    cycleId,
    nowUnix,
    initialReplayDigest,
    finalReplayDigest: currentReplayDigest,
    initialOwnerGeneration: owner.generation,
    finalOwnerGeneration: currentGeneration,
    ownershipAcquired: true,
    status: "completed",
    stopReason: null,
    recoveryRequired: false,
    outcomes,
  });
}

async function executeMoodleStep({
  databasePath,
  step,
  operations,
  owner,
  currentReplayDigest,
  currentGeneration,
  cycleId,
  nowUnix,
  publicationMaxWaitMs,
  includeMoodleSourceEvidence = false,
  moodleSourceAccount = null,
  recordMoodleEvidence = null,
  offlineMoodlePrefixSettlement = null,
}) {
  let execution;
  let validatedMoodleEvidence=null;
  try {
    const rawExecution = await operations.moodle(Object.freeze({
      dbPath: databasePath,
      ownerProof: owner.ownerProof,
      previousReplayDigest: currentReplayDigest,
      refreshSources: step.sourceKeys,
      refreshScopes: step.scopes,
      cycleId,
      nowUnix,
    }));
    execution = normalizeMoodleSourceResult(rawExecution);
    if (includeMoodleSourceEvidence) {
      try {
        const receipt = normalizeMoodleSourceEvidence(
          readOwnDataValue(rawExecution, "sourceEvidence"),
          {
            cycleId,sourceAccount:moodleSourceAccount,
            sourceKeys:step.sourceKeys,scopes:step.scopes,
            ownerId:owner.ownerId,ownerGeneration:currentGeneration,
          },
        );
        // The operation receipt is only a bounded diagnostic, never a
        // provider or publication authority.
        recordMoodleEvidence(receipt);
        validatedMoodleEvidence=receipt;
      } catch {
        return recoveryStop(step, {
          phase:"source_evidence",
          errorCode:"moodle_evidence_unverifiable",
          currentReplayDigest,currentGeneration,
        });
      }
    }
  } catch {
    if (includeMoodleSourceEvidence) {
      return recoveryStop(step, {
        phase:"source_evidence",errorCode:"moodle_evidence_unverifiable",
        currentReplayDigest,currentGeneration,
      });
    }
    return stopAfterOrdinaryFailure({
      databasePath,
      step,
      owner,
      currentReplayDigest,
      currentGeneration,
      errorCode: "moodle_source_failed",
      phase: "execute",
      publicationMaxWaitMs,
    });
  }

  if (execution?.status === "failed") {
    if (offlineMoodlePrefixSettlement!==null &&
      validatedMoodleEvidence?.records?.[0]?.state==="verified") {
      // Settlement is NEVER based on source claims alone. C2B1 re-reads
      // current local run IDs, checkpoint/projection, owner G0 and replay R1;
      // the ownership primitive independently checks replay and quiescence.
      let advanced;
      try {
        const attested=verifyOfflineMoodlePrefixSettlement({
          localRunBoundary:offlineMoodlePrefixSettlement,
          dbPath:databasePath,cycleId,sourceAccount:moodleSourceAccount,
          sourceKeys:step.sourceKeys,scopes:step.scopes,
          ownerId:owner.ownerId,ownerGeneration:currentGeneration,
          previousReplayDigest:currentReplayDigest,startedAtUnix:nowUnix,
          sourceEvidence:validatedMoodleEvidence,
        });
        advanced=await advanceWorldStateOwnedGeneration({
          dbPath:databasePath,ownerProof:owner.ownerProof,
          previousReplayDigest:currentReplayDigest,
          nextReplayDigest:attested.nextReplayDigest,
          maxWaitMs:publicationMaxWaitMs,
        });
      } catch {
        // The advance primitive may fail after partially changing durable
        // records; never claim that G0 still owns the final generation.
        return {
          continueCycle:false,recoveryRequired:true,
          stopReason:"recovery_required",finalReplayDigest:null,
          finalGeneration:null,
          outcome:freezeOutcome(step,{
            status:"failed",phase:"generation_advance",
            errorCode:"moodle_prefix_settlement_unverifiable",
            previousReplayDigest:currentReplayDigest,nextReplayDigest:null,
            generationBefore:currentGeneration,generationAfter:null,
          }),
        };
      }
      // Source evidence retains its original ownerGeneration=G0. This is
      // a separate coordinator-owned G1/R1 lineage, not source publication.
      return stopAfterOrdinaryFailure({
        databasePath,step,owner,
        currentReplayDigest:advanced.expectedReplayDigest,
        currentGeneration:advanced.generation,
        errorCode:"moodle_source_failed",phase:"execute",
        publicationMaxWaitMs,
      });
    }
    return stopAfterOrdinaryFailure({
      databasePath,
      step,
      owner,
      currentReplayDigest,
      currentGeneration,
      errorCode: "moodle_source_failed",
      phase: "execute",
      publicationMaxWaitMs,
    });
  }
  if (execution?.status !== "verified_in_place" || !SHA256.test(execution.nextReplayDigest || "")) {
    return stopAfterOrdinaryFailure({
      databasePath,
      step,
      owner,
      currentReplayDigest,
      currentGeneration,
      errorCode: "invalid_moodle_source_result",
      phase: "execute",
      publicationMaxWaitMs,
    });
  }

  const nextReplayDigest = execution.nextReplayDigest;
  if (nextReplayDigest === currentReplayDigest) {
    let replay;
    try {
      replay = verifyReplay(databasePath);
    } catch {
      return recoveryStop(step, {
        phase: "generation_verify",
        errorCode: "moodle_generation_unverifiable",
        currentReplayDigest,
        currentGeneration,
      });
    }
    if (replay.matched !== true || replay.actualDigest !== currentReplayDigest) {
      return recoveryStop(step, {
        phase: "generation_verify",
        errorCode: "moodle_generation_mismatch",
        currentReplayDigest,
        currentGeneration,
      });
    }
    return {
      continueCycle: true,
      recoveryRequired: false,
      stopReason: null,
      finalReplayDigest: currentReplayDigest,
      finalGeneration: currentGeneration,
      outcome: freezeOutcome(step, {
        status: "verified",
        phase: "generation_verify",
        previousReplayDigest: currentReplayDigest,
        nextReplayDigest: currentReplayDigest,
        generationBefore: currentGeneration,
        generationAfter: currentGeneration,
      }),
    };
  }

  try {
    const advanced = await advanceWorldStateOwnedGeneration({
      dbPath: databasePath,
      ownerProof: owner.ownerProof,
      previousReplayDigest: currentReplayDigest,
      nextReplayDigest,
      maxWaitMs: publicationMaxWaitMs,
    });
    return {
      continueCycle: true,
      recoveryRequired: false,
      stopReason: null,
      finalReplayDigest: advanced.expectedReplayDigest,
      finalGeneration: advanced.generation,
      outcome: freezeOutcome(step, {
        status: "verified",
        phase: "generation_advance",
        previousReplayDigest: currentReplayDigest,
        nextReplayDigest: advanced.expectedReplayDigest,
        generationBefore: currentGeneration,
        generationAfter: advanced.generation,
      }),
    };
  } catch (cause) {
    return recoveryStop(step, {
      phase: "generation_advance",
      errorCode: safeErrorCode(cause, "moodle_generation_advance_failed"),
      currentReplayDigest,
      currentGeneration,
    });
  }
}

async function executePublicationStep({
  databasePath,
  step,
  publication,
  owner,
  currentReplayDigest,
  currentGeneration,
  cycleId,
  nowUnix,
  publicationMaxWaitMs,
}) {
  let durableBefore;
  try {
    durableBefore = computeWorldStateDurableFingerprint(databasePath);
  } catch {
    return recoveryStop(step, {
      phase: "publication_preflight",
      errorCode: `${step.source}_publication_preflight_unverifiable`,
      currentReplayDigest,
      currentGeneration,
    });
  }

  let prepared;
  try {
    const rawPrepared = await publication.prepare(Object.freeze({
      dbPath: databasePath,
      ownerProof: owner.ownerProof,
      previousReplayDigest: currentReplayDigest,
      cycleId,
      nowUnix,
      scopes: step.scopes,
    }));
    prepared = normalizePreparedPublicationResult(rawPrepared);
  } catch (cause) {
    if (!durableFingerprintStillMatches(databasePath, durableBefore)) {
      return recoveryStop(step, {
        phase: "prepare",
        errorCode: `${step.source}_prepare_mutated_production`,
        currentReplayDigest,
        currentGeneration,
      });
    }
    return stopAfterOrdinaryFailure({
      databasePath,
      step,
      owner,
      currentReplayDigest,
      currentGeneration,
      errorCode: safeErrorCode(cause, `${step.source}_prepare_failed`),
      phase: "prepare",
      publicationMaxWaitMs,
    });
  }

  if (prepared?.status === "failed") {
    if (!durableFingerprintStillMatches(databasePath, durableBefore)) {
      return recoveryStop(step, {
        phase: "prepare",
        errorCode: `${step.source}_prepare_mutated_production`,
        currentReplayDigest,
        currentGeneration,
      });
    }
    return stopAfterOrdinaryFailure({
      databasePath,
      step,
      owner,
      currentReplayDigest,
      currentGeneration,
      errorCode: `${step.source}_prepare_failed`,
      phase: "prepare",
      publicationMaxWaitMs,
    });
  }
  if (prepared?.status !== "prepared_publication"
    || !SHA256.test(prepared.nextReplayDigest || "")
    || !SHA256.test(prepared.nextDurableFingerprint || "")
    || prepared.publicationToken === undefined) {
    if (!durableFingerprintStillMatches(databasePath, durableBefore)) {
      return recoveryStop(step, {
        phase: "prepare",
        errorCode: `${step.source}_prepare_mutated_production`,
        currentReplayDigest,
        currentGeneration,
      });
    }
    return stopAfterOrdinaryFailure({
      databasePath,
      step,
      owner,
      currentReplayDigest,
      currentGeneration,
      errorCode: `invalid_${step.source}_prepare_result`,
      phase: "prepare",
      publicationMaxWaitMs,
    });
  }

  if (!durableFingerprintStillMatches(databasePath, durableBefore)) {
    return recoveryStop(step, {
      phase: "prepare",
      errorCode: `${step.source}_prepare_mutated_production`,
      currentReplayDigest,
      currentGeneration,
    });
  }

  let barrier;
  try {
    barrier = await establishWorldStatePublicationBarrier({
      dbPath: databasePath,
      ownerProof: owner.ownerProof,
      maxWaitMs: publicationMaxWaitMs,
    });
  } catch (cause) {
    const errorCode = safeErrorCode(cause, `${step.source}_publication_barrier_failed`);
    if (errorCode === "publication_quiescence_unavailable") {
      return stopAfterOrdinaryFailure({
        databasePath,
        step,
        owner,
        currentReplayDigest,
        currentGeneration,
        errorCode,
        phase: "publication_barrier",
        publicationMaxWaitMs,
      });
    }
    return recoveryStop(step, {
      phase: "publication_barrier",
      errorCode,
      currentReplayDigest,
      currentGeneration,
    });
  }

  let applied;
  try {
    const rawApplied = await publication.apply(Object.freeze({
      dbPath: databasePath,
      ownerProof: owner.ownerProof,
      publicationBarrierId: barrier.barrierId,
      publicationToken: prepared.publicationToken,
      expectedPreviousReplayDigest: currentReplayDigest,
      expectedNextReplayDigest: prepared.nextReplayDigest,
      cycleId,
      nowUnix,
    }));
    applied = normalizePublicationApplyResult(rawApplied);
  } catch {
    return recoveryStop(step, {
      phase: "publication_apply",
      errorCode: `${step.source}_publication_apply_failed`,
      currentReplayDigest,
      currentGeneration,
    });
  }

  if (applied?.status !== "publication_applied") {
    return recoveryStop(step, {
      phase: "publication_apply",
      errorCode: applied?.status === "failed"
        ? `${step.source}_publication_apply_failed`
        : `invalid_${step.source}_apply_result`,
      currentReplayDigest,
      currentGeneration,
    });
  }

  let installedDurableFingerprint;
  try {
    installedDurableFingerprint = computeWorldStateDurableFingerprint(databasePath, {
      ownerProof: owner.ownerProof,
      publicationBarrierId: barrier.barrierId,
    });
  } catch {
    return recoveryStop(step, {
      phase: "publication_verify",
      errorCode: `${step.source}_publication_durable_unverifiable`,
      currentReplayDigest,
      currentGeneration,
    });
  }
  if (installedDurableFingerprint !== prepared.nextDurableFingerprint) {
    return recoveryStop(step, {
      phase: "publication_verify",
      errorCode: `${step.source}_publication_durable_mismatch`,
      currentReplayDigest,
      currentGeneration,
    });
  }

  try {
    const completed = await completeWorldStatePublication({
      dbPath: databasePath,
      ownerProof: owner.ownerProof,
      publicationBarrierId: barrier.barrierId,
      nextReplayDigest: prepared.nextReplayDigest,
    });
    return {
      continueCycle: true,
      recoveryRequired: false,
      stopReason: null,
      finalReplayDigest: completed.expectedReplayDigest,
      finalGeneration: completed.generation,
      outcome: freezeOutcome(step, {
        status: "verified",
        phase: "publication_complete",
        previousReplayDigest: currentReplayDigest,
        nextReplayDigest: completed.expectedReplayDigest,
        generationBefore: currentGeneration,
        generationAfter: completed.generation,
      }),
    };
  } catch (cause) {
    return recoveryStop(step, {
      phase: "publication_complete",
      errorCode: safeErrorCode(cause, `${step.source}_publication_complete_failed`),
      currentReplayDigest,
      currentGeneration,
    });
  }
}

async function stopAfterOrdinaryFailure({
  databasePath,
  step,
  owner,
  currentReplayDigest,
  currentGeneration,
  errorCode,
  phase,
  publicationMaxWaitMs,
}) {
  try {
    await releaseWorldStateOwnership({
      dbPath: databasePath,
      ownerProof: owner.ownerProof,
      finalReplayDigest: currentReplayDigest,
      maxWaitMs: publicationMaxWaitMs,
    });
    return {
      continueCycle: false,
      recoveryRequired: false,
      stopReason: `${step.source}_failed`,
      finalReplayDigest: currentReplayDigest,
      finalGeneration: currentGeneration,
      outcome: freezeOutcome(step, {
        status: "failed",
        phase,
        errorCode,
        previousReplayDigest: currentReplayDigest,
        nextReplayDigest: currentReplayDigest,
        generationBefore: currentGeneration,
        generationAfter: currentGeneration,
      }),
    };
  } catch (cause) {
    return {
      continueCycle: false,
      recoveryRequired: true,
      stopReason: "recovery_required",
      finalReplayDigest: null,
      finalGeneration: currentGeneration,
      outcome: freezeOutcome(step, {
        status: "failed",
        phase,
        errorCode,
        recoveryCode: safeErrorCode(cause, "ownership_release_failed"),
        previousReplayDigest: currentReplayDigest,
        nextReplayDigest: null,
        generationBefore: currentGeneration,
        generationAfter: currentGeneration,
      }),
    };
  }
}

function recoveryStop(step, {
  phase,
  errorCode,
  currentReplayDigest,
  currentGeneration,
}) {
  return {
    continueCycle: false,
    recoveryRequired: true,
    stopReason: "recovery_required",
    finalReplayDigest: null,
    finalGeneration: currentGeneration,
    outcome: freezeOutcome(step, {
      status: "failed",
      phase,
      errorCode,
      previousReplayDigest: currentReplayDigest,
      nextReplayDigest: null,
      generationBefore: currentGeneration,
      generationAfter: currentGeneration,
    }),
  };
}

function consumeAuthority(authority) {
  if (!authority || typeof authority !== "object" || !authorityBrand.has(authority)) {
    throw new SupervisedAcquisitionCycleError(
      "Supervised acquisition authority is not invocation-local",
      "invalid_acquisition_authority",
    );
  }
  if (consumedAuthority.has(authority)) {
    throw new SupervisedAcquisitionCycleError(
      "Supervised acquisition authority has already been consumed",
      "acquisition_authority_reused",
    );
  }
  consumedAuthority.add(authority);
}

function requirePlan(plan) {
  if (!plan || typeof plan !== "object" || !planBrand.has(plan)) {
    throw new SupervisedAcquisitionCycleError("Supervised acquisition plan is not a canonical admitted plan", "invalid_acquisition_plan");
  }
  if (plan.version !== SUPERVISED_ACQUISITION_PLAN_VERSION
    || !Array.isArray(plan.sourceOrder)
    || plan.sourceOrder.join("\0") !== SOURCE_ORDER.join("\0")
    || !Array.isArray(plan.sources) || plan.sources.length !== SOURCE_ORDER.length) {
    throw new SupervisedAcquisitionCycleError("Supervised acquisition plan is invalid", "invalid_acquisition_plan");
  }
  for (const [index, source] of SOURCE_ORDER.entries()) {
    const step = plan.sources[index];
    if (!step || step.source !== source || !["refresh", "skip"].includes(step.decision)
      || !Array.isArray(step.sourceKeys) || !Array.isArray(step.scopes)) {
      throw new SupervisedAcquisitionCycleError("Supervised acquisition plan source order is invalid", "invalid_acquisition_plan");
    }
  }
  const moodle = plan.sources[0];
  if (moodle.sourceKeys.some((source) => !MOODLE_SOURCE_SET.has(source))
    || moodle.sourceKeys.some((source, index) => moodle.sourceKeys.indexOf(source) !== index)
    || moodle.sourceKeys.length > MOODLE_SOURCE_ORDER.length) {
    throw new SupervisedAcquisitionCycleError("Moodle acquisition plan exceeds admitted freshness-policy sources", "invalid_acquisition_plan");
  }
  const canonicalMoodle = MOODLE_SOURCE_ORDER.filter((source) => moodle.sourceKeys.includes(source));
  if (canonicalMoodle.join("\0") !== moodle.sourceKeys.join("\0")) {
    throw new SupervisedAcquisitionCycleError("Moodle acquisition source order is non-canonical", "invalid_acquisition_plan");
  }
  const expectedMoodleScopes = canonicalMoodle.map((source) => ACADEMIC_FRESHNESS_POLICY.sources[source].scope);
  if ((moodle.decision === "skip") !== (moodle.sourceKeys.length === 0)
    || moodle.scopes.join("\0") !== expectedMoodleScopes.join("\0")) {
    throw new SupervisedAcquisitionCycleError("Moodle acquisition decision/scopes disagree with admitted sources", "invalid_acquisition_plan");
  }
  const calendar = plan.sources[1];
  const calendarRefreshValid = calendar.sourceKeys.join("\0") === "registry\0occurrences"
    && calendar.scopes.join("\0") === "calendar_registry\0calendar_occurrences";
  const calendarSkipValid = calendar.sourceKeys.length === 0 && calendar.scopes.length === 0;
  if ((calendar.decision === "refresh" && !calendarRefreshValid)
    || (calendar.decision === "skip" && !calendarSkipValid)) {
    throw new SupervisedAcquisitionCycleError("Calendar must publish registry and occurrences as one unit", "invalid_acquisition_plan");
  }
  const gmail = plan.sources[2];
  const gmailRefreshValid = gmail.sourceKeys.join("\0") === "health_receipts"
    && gmail.scopes.join("\0") === "academic_mail_receipts";
  const gmailSkipValid = gmail.sourceKeys.length === 0 && gmail.scopes.length === 0;
  if ((gmail.decision === "refresh" && !gmailRefreshValid)
    || (gmail.decision === "skip" && !gmailSkipValid)) {
    throw new SupervisedAcquisitionCycleError("Gmail acquisition is limited to health/receipt scope", "invalid_acquisition_plan");
  }
  return plan;
}

function admitOperations(plan, operations) {
  if (!operations || (typeof operations !== "object" && typeof operations !== "function")) {
    throw new SupervisedAcquisitionCycleError("Source operations are required", "invalid_acquisition_operations");
  }
  try {
    const admitted = {};
    if (plan.sources[0].decision === "refresh") {
      const moodle = readOwnDataValue(operations, "moodle");
      if (typeof moodle !== "function") {
        throw new Error("invalid Moodle operation");
      }
      admitted.moodle = moodle;
    }
    for (const source of ["calendar", "gmail"]) {
      const step = plan.sources.find((entry) => entry.source === source);
      if (step.decision !== "refresh") continue;
      const operation = readOwnDataValue(operations, source);
      if (!operation || (typeof operation !== "object" && typeof operation !== "function")) {
        throw new Error("invalid publication operation");
      }
      const prepare = readOwnDataValue(operation, "prepare");
      const apply = readOwnDataValue(operation, "apply");
      if (typeof prepare !== "function" || typeof apply !== "function") {
        throw new Error("invalid publication operation");
      }
      admitted[source] = Object.freeze({ prepare, apply });
    }
    return Object.freeze(admitted);
  } catch {
    throw new SupervisedAcquisitionCycleError("Source operations are invalid", "invalid_acquisition_operations");
  }
}

function normalizeMoodleSourceResult(value) {
  return Object.freeze({
    status: readOwnDataValue(value, "status"),
    nextReplayDigest: readOwnDataValue(value, "nextReplayDigest"),
  });
}

function normalizePreparedPublicationResult(value) {
  return Object.freeze({
    status: readOwnDataValue(value, "status"),
    nextReplayDigest: readOwnDataValue(value, "nextReplayDigest"),
    nextDurableFingerprint: readOwnDataValue(value, "nextDurableFingerprint"),
    publicationToken: readOwnDataValue(value, "publicationToken"),
  });
}

function normalizePublicationApplyResult(value) {
  return Object.freeze({
    status: readOwnDataValue(value, "status"),
  });
}

function readOwnDataValue(value, key) {
  if (!value || (typeof value !== "object" && typeof value !== "function")) {
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value")) {
    return undefined;
  }
  return descriptor.value;
}

function cycleEnvelope({
  cycleId,
  nowUnix,
  initialReplayDigest,
  finalReplayDigest,
  initialOwnerGeneration,
  finalOwnerGeneration,
  ownershipAcquired,
  status,
  stopReason,
  recoveryRequired,
  outcomes,
  terminalErrorCode = null,
}) {
  return Object.freeze({
    version: SUPERVISED_ACQUISITION_CYCLE_VERSION,
    cycleId,
    startedAtUnix: nowUnix,
    completedAtUnix: nowUnix,
    status,
    stopReason,
    recoveryRequired,
    ownershipAcquired,
    initialReplayDigest,
    finalReplayDigest,
    initialOwnerGeneration,
    finalOwnerGeneration,
    outcomes: Object.freeze([...outcomes]),
    terminalErrorCode,
    sourceOrder: SOURCE_ORDER,
    externalWriteAuthorized: false,
    providerWriteAuthorized: false,
    schedulerAuthorized: false,
    modelExecutionPerformed: false,
    durableExecutionAuthorityCreated: false,
    coordinatorRetryCount: 0,
  });
}

function freezeOutcome(step, {
  status,
  phase,
  errorCode = null,
  recoveryCode = null,
  previousReplayDigest,
  nextReplayDigest,
  generationBefore,
  generationAfter,
}) {
  return Object.freeze({
    source: step.source,
    plannedDecision: step.decision,
    sourceKeys: Object.freeze([...step.sourceKeys]),
    scopes: Object.freeze([...step.scopes]),
    status,
    phase,
    errorCode,
    recoveryCode,
    previousReplayDigest,
    nextReplayDigest,
    generationBefore,
    generationAfter,
    retryCount: 0,
  });
}

function noOpAccessFailureEnvelope({
  plan,
  cycleId,
  nowUnix,
  initialReplayDigest,
  errorCode,
  recoveryRequired,
}) {
  return cycleEnvelope({
    cycleId,
    nowUnix,
    initialReplayDigest,
    finalReplayDigest: null,
    initialOwnerGeneration: null,
    finalOwnerGeneration: null,
    ownershipAcquired: false,
    status: recoveryRequired ? "recovery_required" : "stopped",
    stopReason: errorCode,
    recoveryRequired,
    outcomes: plan.sources.map((step) => freezeOutcome(step, {
      status: "skipped",
      phase: "plan",
      errorCode: null,
      previousReplayDigest: null,
      nextReplayDigest: null,
      generationBefore: null,
      generationAfter: null,
    })),
    terminalErrorCode: errorCode,
  });
}

function completeStoppedOutcomes(planSources, outcomes, {
  errorCode,
  replayDigest,
  generation,
}) {
  const completed = [...outcomes];
  const processed = new Set(completed.map((item) => item.source));
  for (const step of planSources) {
    if (processed.has(step.source)) continue;
    completed.push(freezeOutcome(step, {
      status: step.decision === "skip" ? "skipped" : "blocked",
      phase: step.decision === "skip" ? "plan" : "not_run",
      errorCode: step.decision === "skip" ? null : safeBlockingCode(errorCode),
      previousReplayDigest: replayDigest,
      nextReplayDigest: replayDigest,
      generationBefore: generation,
      generationAfter: generation,
    }));
  }
  return completed;
}

function blockedOutcomes(planSources, {
  phase,
  errorCode,
  replayDigest,
  generation,
}) {
  return planSources.map((step) => freezeOutcome(step, {
    status: step.decision === "skip" ? "skipped" : "blocked",
    phase: step.decision === "skip" ? "plan" : phase,
    errorCode: step.decision === "skip" ? null : safeBlockingCode(errorCode),
    previousReplayDigest: replayDigest,
    nextReplayDigest: replayDigest,
    generationBefore: generation,
    generationAfter: generation,
  }));
}

function safeBlockingCode(value) {
  const suffix = typeof value === "string" && ERROR_CODE.test(value) ? value : "cycle_stopped";
  const code = `blocked_after_${suffix}`;
  return code.length <= 80 ? code : "blocked_after_cycle_stop";
}

function durableFingerprintStillMatches(dbPath, expected) {
  try {
    return computeWorldStateDurableFingerprint(dbPath) === expected;
  } catch {
    return false;
  }
}

function safeErrorCode(cause, fallback) {
  return typeof cause?.code === "string" && ERROR_CODE.test(cause.code) ? cause.code : fallback;
}

function requireDigest(value, name) {
  if (typeof value !== "string" || !SHA256.test(value)) {
    throw new SupervisedAcquisitionCycleError(`${name} must be a sha256 digest`, "invalid_replay_digest");
  }
}

function requireIdentifier(value, name) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw new SupervisedAcquisitionCycleError(`${name} is invalid`, "invalid_cycle_id");
  }
}

function requireUnix(value) {
  if (!Number.isInteger(value) || value < 0) {
    throw new SupervisedAcquisitionCycleError("nowUnix must be a non-negative integer", "invalid_cycle_time");
  }
}

function normalizeAbsolutePath(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 4_096 || !path.isAbsolute(value)) {
    throw new SupervisedAcquisitionCycleError("dbPath must be a bounded absolute path", "invalid_database_path");
  }
  return path.resolve(value);
}
