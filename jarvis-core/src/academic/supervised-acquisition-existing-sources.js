import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { sha256 } from "../canonical.js";

import { createMoodleCapabilitiesAdapter } from "../adapters/moodle-capabilities.js";
import { createMoodleCoursesAdapter } from "../adapters/moodle-courses.js";
import { createMoodleAssignmentsAdapter } from "../adapters/moodle-assignments.js";
import { createMoodleSubmissionStatesAdapter } from "../adapters/moodle-submission-states.js";
import { createMoodleQuizzesAdapter } from "../adapters/moodle-quizzes.js";
import { createMoodleActivityCompletionAdapter } from "../adapters/moodle-activity-completion.js";
import { createMoodleAnnouncementsAdapter } from "../adapters/moodle-announcements.js";
import { createMoodleCourseUpdatesAdapter } from "../adapters/moodle-course-updates.js";
import { requireVerifiedCapability } from "../capability-gate.js";
import { ACADEMIC_FRESHNESS_POLICY, evaluateAcademicFreshness } from "../freshness.js";
import { runIngestion } from "../ingest.js";
import { openReadOnlyStore } from "../read-only-store.js";
import { verifyReplay } from "../replay.js";
import { openStore } from "../store.js";
import { computeWorldStateDurableFingerprint } from "../world-state-durable-fingerprint.js";
import { CALENDAR_FRESHNESS_POLICY, evaluateCalendarFreshness } from "./calendar-freshness.js";
import {
  defaultGmailReadonlyPromotionManifestPath,
  executeGmailReadonlyProductionPromotion,
  prepareGmailReadonlyProductionPromotion,
} from "./gmail-readonly-production-promotion.js";
import {
  defaultGmailReadonlyStageManifestPath,
  prepareGmailReadonlyStage,
} from "./gmail-readonly-stage.js";
import { executePreparedGmailReadonlyStageGate } from "./gmail-readonly-stage-operator.js";
import {
  defaultGoogleCalendarPromotionManifestPath,
  executeGoogleCalendarProductionPromotion,
  prepareGoogleCalendarProductionPromotion,
} from "./google-calendar-production-promotion.js";
import {
  defaultGoogleCalendarStageManifestPath,
  prepareGoogleCalendarStage,
} from "./google-calendar-stage.js";
import { runGoogleCalendarStagedLiveIngestion } from "./google-calendar-staged-live.js";
import { buildLocalGmailReadonlyReadModel } from "./gmail-readonly-read-model.js";
import { buildSupervisedAcademicAcquisitionPlan } from "./supervised-acquisition-cycle.js";
import {
  MOODLE_SOURCE_EVIDENCE_VERSION,
  computeMoodleSourceEvidencePlanDigest,
  inspectMoodleSourceWorldBinding,
  normalizeMoodleSourceEvidence,
} from "./scheduled-acquisition-moodle-source-evidence.js";

export const EXISTING_SOURCE_BINDING_VERSION = "supervised-acquisition-existing-sources-v1";
export const CURRENT_ACQUISITION_PLAN_VERSION = "current-academic-acquisition-plan-v1";

const MOODLE_SOURCE_TYPE = "vu_moodle";
const MOODLE_DEPENDENCY_ORDER = Object.freeze([
  "capabilities",
  "courses",
  "assignments",
  "submissions",
  "quizzes",
  "activityCompletion",
  "announcements",
  "courseUpdates",
]);
const MOODLE_POLICY_KEYS = Object.freeze(Object.keys(ACADEMIC_FRESHNESS_POLICY.sources));
const MOODLE_POLICY_SET = new Set(MOODLE_POLICY_KEYS);
const ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ARTIFACT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const publicationTokenBrand = new WeakSet();
const consumedPublicationTokens = new WeakSet();

export class ExistingSourceBindingError extends Error {
  constructor(message, code = "existing_source_binding_error", cause) {
    super(message, { cause });
    this.name = "ExistingSourceBindingError";
    this.code = code;
  }
}

export function buildCurrentAcademicAcquisitionPlan({
  dbPath,
  moodleAccount,
  calendarAccount,
  gmailAccount,
  nowUnix,
} = {}) {
  const databasePath = normalizeAbsolutePath(dbPath, "dbPath");
  requireAccount(moodleAccount, "moodleAccount");
  requireAccount(calendarAccount, "calendarAccount");
  requireAccount(gmailAccount, "gmailAccount");
  requireUnix(nowUnix);

  const replayBefore = requireMatchedReplay(databasePath, "planning_replay_unavailable");
  const durableBefore = computeWorldStateDurableFingerprint(databasePath);
  let store = openReadOnlyStore(databasePath);
  let moodleFreshness;
  let calendarFreshness;
  let gmailReadModel;
  try {
    const moodleProjections = {};
    const moodleCheckpoints = {};
    for (const [key, entry] of Object.entries(ACADEMIC_FRESHNESS_POLICY.sources)) {
      const identity = { sourceType: MOODLE_SOURCE_TYPE, sourceAccount: moodleAccount, scope: entry.scope };
      moodleProjections[key] = store.getProjectionScope(identity);
      moodleCheckpoints[key] = store.getCheckpoint(identity);
    }
    moodleFreshness = evaluateAcademicFreshness({
      projections: moodleProjections,
      checkpoints: moodleCheckpoints,
      nowUnix,
    });

    const calendarProjections = {};
    const calendarCheckpoints = {};
    for (const [key, entry] of Object.entries(CALENDAR_FRESHNESS_POLICY.sources)) {
      const identity = { sourceType: "google_calendar", sourceAccount: calendarAccount, scope: entry.scope };
      calendarProjections[key] = store.getProjectionScope(identity);
      calendarCheckpoints[key] = store.getCheckpoint(identity);
    }
    calendarFreshness = evaluateCalendarFreshness({
      projections: calendarProjections,
      checkpoints: calendarCheckpoints,
      nowUnix,
    });

    gmailReadModel = buildLocalGmailReadonlyReadModel({ store, account: gmailAccount, nowUnix });
  } finally {
    store.close();
    store = null;
  }

  const replayAfter = requireMatchedReplay(databasePath, "planning_replay_unavailable");
  const durableAfter = computeWorldStateDurableFingerprint(databasePath);
  if (replayAfter.actualDigest !== replayBefore.actualDigest || durableAfter !== durableBefore) {
    throw new ExistingSourceBindingError(
      "World State changed while building the acquisition plan",
      "planning_base_changed",
    );
  }

  const moodleRefreshSources = MOODLE_POLICY_KEYS.filter(
    (key) => moodleFreshness.sources[key]?.state !== "fresh",
  );
  const calendarRegistryDue = calendarFreshness.sources.registry?.state !== "fresh";
  const calendarOccurrencesDue = calendarFreshness.sources.occurrences?.state !== "fresh";
  const gmailDue = gmailReadModel.freshness?.state !== "fresh";

  const plan = buildSupervisedAcademicAcquisitionPlan({
    moodleRefreshSources,
    calendarRegistryDue,
    calendarOccurrencesDue,
    gmailDue,
  });

  return Object.freeze({
    version: CURRENT_ACQUISITION_PLAN_VERSION,
    plan,
    initialReplayDigest: replayBefore.actualDigest,
    initialDurableFingerprint: durableBefore,
    evidence: Object.freeze({
      evaluatedAtUnix: nowUnix,
      moodle: Object.freeze(Object.fromEntries(
        MOODLE_POLICY_KEYS.map((key) => [key, Object.freeze({
          scope: ACADEMIC_FRESHNESS_POLICY.sources[key].scope,
          state: moodleFreshness.sources[key]?.state || "unknown",
          due: moodleFreshness.sources[key]?.state !== "fresh",
        })]),
      )),
      calendar: Object.freeze({
        registry: Object.freeze({
          state: calendarFreshness.sources.registry?.state || "unknown",
          due: calendarRegistryDue,
        }),
        occurrences: Object.freeze({
          state: calendarFreshness.sources.occurrences?.state || "unknown",
          due: calendarOccurrencesDue,
        }),
        groupedRefreshDue: calendarRegistryDue || calendarOccurrencesDue,
      }),
      gmail: Object.freeze({
        state: gmailReadModel.freshness?.state || "unknown",
        due: gmailDue,
        durableStateValid: gmailReadModel.durableStateValid === true,
        healthState: gmailReadModel.healthState,
      }),
    }),
  });
}

export function createExistingAcademicSourceOperations({
  artifactRoot,
  moodle = null,
  calendar = null,
  gmail = null,
  createArtifactId = randomUUID,
} = {}) {
  if (typeof createArtifactId !== "function") {
    throw new ExistingSourceBindingError("createArtifactId must be a function", "invalid_binding_configuration");
  }
  const root = calendar || gmail ? requireArtifactRoot(artifactRoot) : null;
  const operations = {};
  if (moodle !== null) operations.moodle = createMoodleOperation(moodle);
  if (calendar !== null) operations.calendar = createCalendarOperation({
    config: calendar,
    artifactRoot: root,
    createArtifactId,
  });
  if (gmail !== null) operations.gmail = createGmailOperation({
    config: gmail,
    artifactRoot: root,
    createArtifactId,
  });
  return Object.freeze(operations);
}

function createMoodleOperation(config) {
  if (!config || typeof config !== "object") {
    throw new ExistingSourceBindingError("Moodle binding configuration is required", "invalid_binding_configuration");
  }
  const account = requireAccount(config.account, "moodle.account");
  const client = snapshotMoodleClient(config.client);
  const logger = createBoundedLogger(config.logger);
  const withEvidence = config.sourceEvidence === true;
  if (config.sourceEvidence !== undefined && typeof config.sourceEvidence !== "boolean") {
    throw new ExistingSourceBindingError("Moodle evidence mode must be a boolean", "invalid_binding_configuration");
  }

  return async ({ dbPath, ownerProof, refreshSources, refreshScopes, nowUnix,
    cycleId, previousReplayDigest }) => {
    const databasePath = normalizeAbsolutePath(dbPath, "dbPath");
    requireUnix(nowUnix);
    const selected = validateMoodleSelection(refreshSources, refreshScopes);
    const order = MOODLE_DEPENDENCY_ORDER.filter(source => selected.has(source));
    let evidence = null;
    let before = null;
    let records = [];
    let stopped = false;
    let evidenceStatus = "verified";
    const recording = withEvidence;
    // The exact durable owner binding, replay and fingerprint are sampled
    // locally; neither provider callbacks nor ingestion success attest HTTP.
    if (recording) {
      try {
        if (typeof cycleId !== "string" || !ARTIFACT_ID.test(cycleId) ||
          typeof previousReplayDigest !== "string" || !SHA256.test(previousReplayDigest) ||
          typeof ownerProof?.ownerId !== "string") {
          throw new Error("missing evidence-bound cycle and owner");
        }
        before = inspectMoodleSourceWorldBinding({
          dbPath:databasePath,ownerId:ownerProof.ownerId,
          generation:0,
        });
        if (before.binding.replayDigest !== previousReplayDigest) {
          throw new Error("source evidence base replay changed");
        }
      } catch {
        // No unverifiable "zero calls" or speculative source result.
        return Object.freeze({status:"failed"});
      }
    }
    let store;
    try {
      store = openStore(databasePath, { ownerProof });
      const ingestConfig = Object.freeze({ operationMode: "read_only", allowNetwork: true });
      const clockMillis = () => nowUnix * 1000;
      const ingestionNow = () => new Date(clockMillis());

      for (const source of order) {
        if (stopped) {
          if (recording) records.push(Object.freeze({
            sourceKey:source,scope:ACADEMIC_FRESHNESS_POLICY.sources[source].scope,
            state:"blocked",phase:"not_entered",errorCode:"blocked_dependency",
            before:before.binding,after:null,
          }));
          continue;
        }
        const previous = before?.binding ?? null;
        let outcome="failed";
        let reason="moodle_ingestion_failed";
        try {
          const { scope, adapter } = buildMoodleAdapter({ source, store, client, account, now: clockMillis });
          const result = await runIngestion({
            store,
            adapter: bindAdapterReadErrors(adapter, "moodle_provider_read_failed"),
            config: ingestConfig,
            logger,
            scope,
            triggerName: "supervised_acquisition",
            now: ingestionNow,
          });
          outcome = result?.status === "verified" ? "verified" : "failed";
        } catch {
          outcome="unknown";
          reason="moodle_evidence_unavailable";
        }
        if (!recording) {
          if (outcome!=="verified") return Object.freeze({status:"failed"});
          continue;
        }
        if (outcome==="verified") {
          try {
            // A verified ingestion return alone is not scope-qualified
            // source evidence. Independently read the exact account+scope
            // projection and durable checkpoint from the owned store.
            const identity={sourceType:MOODLE_SOURCE_TYPE,sourceAccount:account,
              scope:ACADEMIC_FRESHNESS_POLICY.sources[source].scope};
            const projection=store.getProjectionScope(identity);
            const checkpoint=store.getCheckpoint(identity);
            if (projection?.status!=="verified" || !checkpoint) {
              throw new Error("source-local projection/checkpoint unavailable");
            }
            const snapshot=inspectMoodleSourceWorldBinding({
              dbPath:databasePath,ownerId:ownerProof.ownerId,generation:0,
            });
            before=snapshot;
            records.push(Object.freeze({
              sourceKey:source,scope:ACADEMIC_FRESHNESS_POLICY.sources[source].scope,
              state:"verified",phase:"entered",errorCode:null,
              before:previous,after:snapshot.binding,
            }));
          } catch {
            outcome="unknown";
            reason="moodle_evidence_unavailable";
          }
        }
        if (outcome!=="verified") {
          stopped=true;
          evidenceStatus=outcome;
          records.push(Object.freeze({
            sourceKey:source,scope:ACADEMIC_FRESHNESS_POLICY.sources[source].scope,
            state:outcome,phase:"entered",errorCode:reason,
            before:previous,after:null,
          }));
        }
      }
    } catch {
      if (!recording) return Object.freeze({status:"failed"});
      // An unexpected failure outside an entered scope cannot be called
      // a clean terminal completion; retain owner for recovery.
      return Object.freeze({status:"failed"});
    } finally {
      store?.close();
    }

    if (!recording) {
      try {
        const replay = requireMatchedReplay(databasePath, "moodle_replay_unavailable");
        return Object.freeze({ status: "verified_in_place", nextReplayDigest: replay.actualDigest });
      } catch { return Object.freeze({ status: "failed" }); }
    }
    try {
      const data = {
        version:MOODLE_SOURCE_EVIDENCE_VERSION,cycleId,sourceAccount:account,
        planDigest:computeMoodleSourceEvidencePlanDigest({
          cycleId,sourceAccount:account,sourceKeys:refreshSources,scopes:refreshScopes,
        }),
        sourceKeys:[...refreshSources],scopes:[...refreshScopes],
        ownerId:ownerProof.ownerId,ownerGeneration:0,
        initialStateBinding:records[0].before,
        finalStateBinding:before.binding,
        records,status:evidenceStatus,
      };
      evidence = normalizeMoodleSourceEvidence(data,{
        cycleId,sourceAccount:account,sourceKeys:refreshSources,scopes:refreshScopes,
        ownerId:ownerProof.ownerId,ownerGeneration:0,
      });
      // Return only the closed wire fields. The coordinator independently
      // normalizes this untrusted result; internal "trust" presentation
      // metadata must not become an extra wire property.
      const wire=Object.freeze({...data,
        sourceKeys:Object.freeze([...data.sourceKeys]),
        scopes:Object.freeze([...data.scopes]),
        records:Object.freeze([...data.records]),
      });
      if (stopped) return Object.freeze({status:"failed",sourceEvidence:wire});
      const replay = requireMatchedReplay(databasePath, "moodle_replay_unavailable");
      if (replay.actualDigest !== evidence.finalStateBinding.replayDigest) {
        return Object.freeze({status:"failed",sourceEvidence:wire});
      }
      return Object.freeze({
        status:"verified_in_place",nextReplayDigest:replay.actualDigest,sourceEvidence:wire,
      });
    } catch {
      return Object.freeze({status:"failed"});
    }
  };
}

function buildMoodleAdapter({ source, store, client, account, now }) {
  const entry = ACADEMIC_FRESHNESS_POLICY.sources[source];
  if (!entry) {
    throw new ExistingSourceBindingError("Moodle source is outside admitted policy", "invalid_moodle_source");
  }
  if (source === "capabilities") {
    return { scope: entry.scope, adapter: createMoodleCapabilitiesAdapter({ client, account, now }) };
  }
  if (source === "courses") {
    return { scope: entry.scope, adapter: createMoodleCoursesAdapter({ client, account, now }) };
  }

  const courses = () => requireVerifiedPayloads(store, {
    sourceType: MOODLE_SOURCE_TYPE,
    sourceAccount: account,
    scope: ACADEMIC_FRESHNESS_POLICY.sources.courses.scope,
    entityType: "academic_course",
    label: source,
  });

  if (source === "assignments") {
    requireVerifiedCapability({ store, sourceAccount: account, capability: "assignments" });
    return { scope: entry.scope, adapter: createMoodleAssignmentsAdapter({ client, account, courses: courses(), now }) };
  }
  if (source === "submissions") {
    requireVerifiedCapability({ store, sourceAccount: account, capability: "assignment_status" });
    const assignments = requireVerifiedPayloads(store, {
      sourceType: MOODLE_SOURCE_TYPE,
      sourceAccount: account,
      scope: ACADEMIC_FRESHNESS_POLICY.sources.assignments.scope,
      entityType: "academic_assignment",
      label: source,
    });
    return { scope: entry.scope, adapter: createMoodleSubmissionStatesAdapter({ client, account, assignments, now }) };
  }
  if (source === "quizzes") {
    requireVerifiedCapability({ store, sourceAccount: account, capability: "quizzes" });
    return { scope: entry.scope, adapter: createMoodleQuizzesAdapter({ client, account, courses: courses(), now }) };
  }
  if (source === "activityCompletion") {
    requireVerifiedCapability({ store, sourceAccount: account, capability: "activity_completion" });
    return { scope: entry.scope, adapter: createMoodleActivityCompletionAdapter({ client, account, courses: courses(), now }) };
  }
  if (source === "announcements") {
    requireVerifiedCapability({ store, sourceAccount: account, capability: "announcements" });
    return { scope: entry.scope, adapter: createMoodleAnnouncementsAdapter({ client, account, courses: courses(), now }) };
  }
  if (source === "courseUpdates") {
    requireVerifiedCapability({ store, sourceAccount: account, capability: "course_updates" });
    const retainedEntities = store.getCurrentEntities({
      sourceType: MOODLE_SOURCE_TYPE,
      sourceAccount: account,
      scope: entry.scope,
      entityType: "academic_course_update",
    });
    return {
      scope: entry.scope,
      adapter: createMoodleCourseUpdatesAdapter({ client, account, courses: courses(), retainedEntities, now }),
    };
  }
  throw new ExistingSourceBindingError("Moodle source binding is not implemented", "invalid_moodle_source");
}

function createCalendarOperation({ config, artifactRoot, createArtifactId }) {
  if (!config || typeof config !== "object") {
    throw new ExistingSourceBindingError("Calendar binding configuration is required", "invalid_binding_configuration");
  }
  const account = requireAccount(config.account, "calendar.account");
  const createClient = requireFunction(config.createClient, "calendar.createClient");
  const logger = createBoundedLogger(config.logger);
  const horizonDays = boundedInteger(config.horizonDays ?? 14, 1, 30, "calendar.horizonDays");
  const lookbackSeconds = boundedInteger(config.lookbackSeconds ?? 86_400, 0, 3 * 86_400, "calendar.lookbackSeconds");
  const pageSize = boundedInteger(config.pageSize ?? 100, 1, 250, "calendar.pageSize");

  return Object.freeze({
    prepare: async ({ dbPath, ownerProof, cycleId, nowUnix }) => {
      const sourcePath = normalizeAbsolutePath(dbPath, "dbPath");
      requireUnix(nowUnix);
      const artifacts = createCycleArtifacts({ artifactRoot, source: "calendar", cycleId, createArtifactId });
      const stageManifestPath = defaultGoogleCalendarStageManifestPath(artifacts.stagePath);
      const promotionManifestPath = defaultGoogleCalendarPromotionManifestPath(artifacts.candidatePath);

      await prepareGoogleCalendarStage({
        sourcePath,
        stagePath: artifacts.stagePath,
        manifestPath: stageManifestPath,
        nowUnix,
        ownerProof,
      });

      const client = snapshotCalendarClient(await createClient(Object.freeze({ maxPages: 1 })));
      const stageEvidence = await runGoogleCalendarStagedLiveIngestion({
        stagePath: artifacts.stagePath,
        manifestPath: stageManifestPath,
        client,
        account,
        logger,
        now: () => nowUnix * 1000,
        horizonDays,
        lookbackSeconds,
        pageSize,
      });
      if (stageEvidence?.status !== "verified_stage_evidence") {
        throw new ExistingSourceBindingError("Calendar stage did not verify", "calendar_stage_not_verified");
      }

      const promotion = await prepareGoogleCalendarProductionPromotion({
        sourcePath,
        stagePath: artifacts.stagePath,
        stageManifestPath,
        backupPath: artifacts.backupPath,
        candidatePath: artifacts.candidatePath,
        promotionManifestPath,
        account,
        nowUnix,
        ownerProof,
      });
      if (promotion?.status !== "promotion_candidate_verified") {
        throw new ExistingSourceBindingError("Calendar promotion candidate did not verify", "calendar_candidate_not_verified");
      }

      const candidateReplay = requireMatchedReplay(artifacts.candidatePath, "calendar_candidate_replay_unavailable");
      const nextDurableFingerprint = computeWorldStateDurableFingerprint(artifacts.candidatePath);
      const manifestBinding = bindPreparedPromotionManifest({
        promotionManifestPath,
        sourcePath,
        stagePath: artifacts.stagePath,
        stageManifestPath,
        backupPath: artifacts.backupPath,
        candidatePath: artifacts.candidatePath,
        candidateReplayDigest: candidateReplay.actualDigest,
        candidateDurableFingerprint: nextDurableFingerprint,
      });
      const publicationToken = createPublicationToken({
        source: "calendar",
        cycleId,
        sourcePath,
        promotionManifestPath,
        artifacts,
        manifestBinding,
      });
      return Object.freeze({
        status: "prepared_publication",
        nextReplayDigest: candidateReplay.actualDigest,
        nextDurableFingerprint,
        publicationToken,
      });
    },
    apply: async ({ dbPath, ownerProof, publicationBarrierId, publicationToken, cycleId }) => {
      const token = consumePublicationToken(publicationToken, { source: "calendar", dbPath, cycleId });
      const result = executeGoogleCalendarProductionPromotion({
        promotionManifestPath: token.promotionManifestPath,
        ownerProof,
        publicationBarrierId,
        expectedManifestBinding: token.manifestBinding,
      });
      if (result?.status !== "verified_production_calendar_state") {
        throw new ExistingSourceBindingError("Calendar production promotion did not verify", "calendar_apply_not_verified");
      }
      return Object.freeze({ status: "publication_applied" });
    },
  });
}

function createGmailOperation({ config, artifactRoot, createArtifactId }) {
  if (!config || typeof config !== "object") {
    throw new ExistingSourceBindingError("Gmail binding configuration is required", "invalid_binding_configuration");
  }
  const account = requireAccount(config.account, "gmail.account");
  const envFile = normalizeAbsolutePath(config.envFile, "gmail.envFile");
  const executeLive = requireFunction(config.executeLive, "gmail.executeLive");
  const executeVerifier = requireFunction(config.executeVerifier, "gmail.executeVerifier");
  const lookbackDays = boundedInteger(config.lookbackDays ?? 7, 1, 14, "gmail.lookbackDays");

  return Object.freeze({
    prepare: async ({ dbPath, ownerProof, cycleId, nowUnix }) => {
      const sourcePath = normalizeAbsolutePath(dbPath, "dbPath");
      requireUnix(nowUnix);
      const artifacts = createCycleArtifacts({ artifactRoot, source: "gmail", cycleId, createArtifactId });
      const stageManifestPath = defaultGmailReadonlyStageManifestPath(artifacts.stagePath);
      const promotionManifestPath = defaultGmailReadonlyPromotionManifestPath(artifacts.candidatePath);

      await prepareGmailReadonlyStage({
        sourcePath,
        stagePath: artifacts.stagePath,
        manifestPath: stageManifestPath,
        nowUnix,
        ownerProof,
      });

      const stageEvidence = await executePreparedGmailReadonlyStageGate({
        stagePath: artifacts.stagePath,
        manifestPath: stageManifestPath,
        envFile,
        lookbackDays,
        executeLive,
        executeVerifier,
      });
      if (stageEvidence?.status !== "verified_stage_evidence" || stageEvidence.sourceAccount !== account) {
        throw new ExistingSourceBindingError("Gmail stage did not verify for the admitted account", "gmail_stage_not_verified");
      }

      const promotion = await prepareGmailReadonlyProductionPromotion({
        sourcePath,
        stagePath: artifacts.stagePath,
        stageManifestPath,
        backupPath: artifacts.backupPath,
        candidatePath: artifacts.candidatePath,
        promotionManifestPath,
        account,
        nowUnix,
        ownerProof,
      });
      if (promotion?.status !== "promotion_candidate_verified") {
        throw new ExistingSourceBindingError("Gmail promotion candidate did not verify", "gmail_candidate_not_verified");
      }

      const candidateReplay = requireMatchedReplay(artifacts.candidatePath, "gmail_candidate_replay_unavailable");
      const nextDurableFingerprint = computeWorldStateDurableFingerprint(artifacts.candidatePath);
      const manifestBinding = bindPreparedPromotionManifest({
        promotionManifestPath,
        sourcePath,
        stagePath: artifacts.stagePath,
        stageManifestPath,
        backupPath: artifacts.backupPath,
        candidatePath: artifacts.candidatePath,
        candidateReplayDigest: candidateReplay.actualDigest,
        candidateDurableFingerprint: nextDurableFingerprint,
      });
      const publicationToken = createPublicationToken({
        source: "gmail",
        cycleId,
        sourcePath,
        promotionManifestPath,
        artifacts,
        manifestBinding,
      });
      return Object.freeze({
        status: "prepared_publication",
        nextReplayDigest: candidateReplay.actualDigest,
        nextDurableFingerprint,
        publicationToken,
      });
    },
    apply: async ({ dbPath, ownerProof, publicationBarrierId, publicationToken, cycleId }) => {
      const token = consumePublicationToken(publicationToken, { source: "gmail", dbPath, cycleId });
      const result = executeGmailReadonlyProductionPromotion({
        promotionManifestPath: token.promotionManifestPath,
        ownerProof,
        publicationBarrierId,
        expectedManifestBinding: token.manifestBinding,
      });
      if (result?.status !== "verified_production_gmail_state") {
        throw new ExistingSourceBindingError("Gmail production promotion did not verify", "gmail_apply_not_verified");
      }
      return Object.freeze({ status: "publication_applied" });
    },
  });
}

function bindPreparedPromotionManifest({
  promotionManifestPath,
  sourcePath,
  stagePath,
  stageManifestPath,
  backupPath,
  candidatePath,
  candidateReplayDigest,
  candidateDurableFingerprint,
}) {
  if (!SHA256.test(candidateReplayDigest || "") || !SHA256.test(candidateDurableFingerprint || "")) {
    throw new ExistingSourceBindingError(
      "Prepared publication successor evidence is invalid",
      "invalid_publication_binding",
    );
  }
  const manifestPath = normalizeAbsolutePath(promotionManifestPath, "promotionManifestPath");
  let raw;
  let manifest;
  try {
    raw = fs.readFileSync(manifestPath, "utf8");
    manifest = JSON.parse(raw);
  } catch (cause) {
    throw new ExistingSourceBindingError(
      "Prepared promotion manifest is unavailable or invalid",
      "invalid_publication_binding",
      cause,
    );
  }
  const expectedPaths = {
    sourcePath: normalizeAbsolutePath(sourcePath, "sourcePath"),
    stagePath: normalizeAbsolutePath(stagePath, "stagePath"),
    stageManifestPath: normalizeAbsolutePath(stageManifestPath, "stageManifestPath"),
    backupPath: normalizeAbsolutePath(backupPath, "backupPath"),
    candidatePath: normalizeAbsolutePath(candidatePath, "candidatePath"),
  };
  if (!manifest || typeof manifest !== "object") {
    throw new ExistingSourceBindingError("Prepared promotion manifest is invalid", "invalid_publication_binding");
  }
  for (const [key, expected] of Object.entries(expectedPaths)) {
    if (typeof manifest[key] !== "string" || !samePath(manifest[key], expected)) {
      throw new ExistingSourceBindingError(
        "Prepared promotion manifest path binding is invalid",
        "publication_manifest_binding_mismatch",
      );
    }
  }
  if (manifest.candidateActualDigest !== candidateReplayDigest
    || manifest.candidateExpectedDigest !== candidateReplayDigest) {
    throw new ExistingSourceBindingError(
      "Prepared promotion manifest candidate digest binding is invalid",
      "publication_manifest_binding_mismatch",
    );
  }
  const originalArchivePath = normalizeAbsolutePath(manifest.originalArchivePath, "manifest.originalArchivePath");
  const failedCandidatePath = normalizeAbsolutePath(manifest.failedCandidatePath, "manifest.failedCandidatePath");
  return Object.freeze({
    promotionManifestPath: manifestPath,
    manifestDigest: sha256(raw),
    ...expectedPaths,
    originalArchivePath,
    failedCandidatePath,
    candidateReplayDigest,
    candidateDurableFingerprint,
  });
}

function createPublicationToken({ source, cycleId, sourcePath, promotionManifestPath, artifacts, manifestBinding }) {
  const token = Object.freeze({
    version: "existing-source-publication-token-v1",
    source,
    cycleId,
    sourcePath: path.resolve(sourcePath),
    promotionManifestPath: path.resolve(promotionManifestPath),
    artifactDirectory: artifacts.directory,
    manifestBinding,
  });
  publicationTokenBrand.add(token);
  return token;
}

function consumePublicationToken(token, { source, dbPath, cycleId }) {
  if (!token || typeof token !== "object" || !publicationTokenBrand.has(token)) {
    throw new ExistingSourceBindingError("Publication token is not invocation-local", "invalid_publication_token");
  }
  if (consumedPublicationTokens.has(token)) {
    throw new ExistingSourceBindingError("Publication token was already consumed", "publication_token_reused");
  }
  if (token.source !== source || token.cycleId !== cycleId
    || !samePath(token.sourcePath, normalizeAbsolutePath(dbPath, "dbPath"))) {
    throw new ExistingSourceBindingError("Publication token binding does not match apply request", "publication_token_mismatch");
  }
  consumedPublicationTokens.add(token);
  return token;
}

function createCycleArtifacts({ artifactRoot, source, cycleId, createArtifactId }) {
  if (typeof cycleId !== "string" || cycleId.length < 1 || cycleId.length > 80) {
    throw new ExistingSourceBindingError("cycleId is invalid for artifact binding", "invalid_cycle_id");
  }
  const artifactId = createArtifactId();
  if (typeof artifactId !== "string" || !ARTIFACT_ID.test(artifactId)) {
    throw new ExistingSourceBindingError("Artifact identity is invalid", "invalid_artifact_id");
  }
  const safeCycle = cycleId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 48);
  const directory = path.join(artifactRoot, `${source}-${safeCycle}-${artifactId}`);
  try {
    fs.mkdirSync(directory, { recursive: false, mode: 0o700 });
  } catch (cause) {
    throw new ExistingSourceBindingError(
      "Could not create exclusive cycle artifact directory",
      "artifact_directory_unavailable",
      cause,
    );
  }
  return Object.freeze({
    directory,
    stagePath: path.join(directory, "stage.sqlite"),
    backupPath: path.join(directory, "backup.sqlite"),
    candidatePath: path.join(directory, "candidate.sqlite"),
  });
}

function validateMoodleSelection(refreshSources, refreshScopes) {
  if (!Array.isArray(refreshSources) || !Array.isArray(refreshScopes)
    || refreshSources.length !== refreshScopes.length) {
    throw new ExistingSourceBindingError("Moodle source selection is invalid", "invalid_moodle_selection");
  }
  const selected = new Set();
  for (let index = 0; index < refreshSources.length; index += 1) {
    const source = refreshSources[index];
    if (!MOODLE_POLICY_SET.has(source) || selected.has(source)) {
      throw new ExistingSourceBindingError("Moodle source selection exceeds admitted policy", "invalid_moodle_selection");
    }
    if (ACADEMIC_FRESHNESS_POLICY.sources[source].scope !== refreshScopes[index]) {
      throw new ExistingSourceBindingError("Moodle source/scope binding is invalid", "invalid_moodle_selection");
    }
    selected.add(source);
  }
  return selected;
}

function requireVerifiedPayloads(store, { sourceType, sourceAccount, scope, entityType, label }) {
  const identity = { sourceType, sourceAccount, scope };
  const projection = store.getProjectionScope(identity);
  if (projection?.status !== "verified") {
    throw new ExistingSourceBindingError(`${label} requires verified ${scope}`, "moodle_prerequisite_unverified");
  }
  return store.getCurrentEntities({ ...identity, entityType }).map((entity) => entity.payload);
}

function snapshotMoodleClient(client) {
  if (!client || typeof client !== "object") {
    throw new ExistingSourceBindingError("Moodle client is required", "invalid_binding_configuration");
  }
  const names = [
    "getSiteInfo",
    "listCourses",
    "listAssignments",
    "getAssignmentStatus",
    "listQuizzes",
    "getActivityCompletion",
    "listForums",
    "listDiscussions",
    "getCourseUpdates",
  ];
  const snapshot = {};
  for (const name of names) {
    const method = client[name];
    if (typeof method === "function") {
      snapshot[name] = bindProviderMethod(method.bind(client), "moodle_provider_read_failed");
    }
  }
  return Object.freeze(snapshot);
}

function snapshotCalendarClient(client) {
  if (!client || typeof client !== "object"
    || typeof client.listCalendars !== "function"
    || typeof client.listOccurrences !== "function") {
    throw new ExistingSourceBindingError("Calendar read client is invalid", "invalid_binding_configuration");
  }
  return Object.freeze({
    listCalendars: bindProviderMethod(client.listCalendars.bind(client), "calendar_provider_read_failed"),
    listOccurrences: bindProviderMethod(client.listOccurrences.bind(client), "calendar_provider_read_failed"),
  });
}

function bindProviderMethod(method, errorCode) {
  return async (...args) => {
    try {
      return await method(...args);
    } catch (cause) {
      throw new ExistingSourceBindingError("Provider read failed", errorCode, cause);
    }
  };
}

function bindAdapterReadErrors(adapter, errorCode) {
  return Object.freeze({
    sourceType: adapter.sourceType,
    sourceAccount: adapter.sourceAccount,
    readOnly: adapter.readOnly,
    async read(input) {
      try {
        return await adapter.read(input);
      } catch (cause) {
        throw new ExistingSourceBindingError("Provider adapter read failed", errorCode, cause);
      }
    },
  });
}

function createBoundedLogger(logger) {
  if (!logger || typeof logger.info !== "function"
    || typeof logger.warn !== "function"
    || typeof logger.error !== "function") {
    throw new ExistingSourceBindingError("Jarvis logger is required", "invalid_binding_configuration");
  }
  const info = logger.info.bind(logger);
  const warn = logger.warn.bind(logger);
  const error = logger.error.bind(logger);
  const allowedKeys = new Set([
    "run_id", "source", "scope", "reason", "error_code",
    "inserted", "duplicates", "changed", "restored", "removed",
  ]);
  const sanitize = (value) => {
    const output = {};
    if (!value || typeof value !== "object") return output;
    for (const [key, item] of Object.entries(value)) {
      if (!allowedKeys.has(key)) continue;
      if (key === "error_code") {
        output.error_code = "source_operation_failed";
        continue;
      }
      if (typeof item === "string" || typeof item === "number" || typeof item === "boolean" || item === null) {
        output[key] = item;
      }
    }
    return output;
  };
  return Object.freeze({
    info(event, fields) { info(event, sanitize(fields)); },
    warn(event, fields) { warn(event, sanitize(fields)); },
    error(event, fields) { error(event, sanitize(fields)); },
  });
}

function requireMatchedReplay(dbPath, code) {
  let replay;
  try {
    replay = verifyReplay(dbPath);
  } catch (cause) {
    throw new ExistingSourceBindingError("World State replay could not be verified", code, cause);
  }
  if (replay?.matched !== true || !SHA256.test(replay.actualDigest || "")) {
    throw new ExistingSourceBindingError("World State replay does not match", code);
  }
  return replay;
}

function requireArtifactRoot(value) {
  const root = normalizeAbsolutePath(value, "artifactRoot");
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new ExistingSourceBindingError("artifactRoot must be an existing directory", "invalid_artifact_root");
  }
  return root;
}

function normalizeAbsolutePath(value, name) {
  if (typeof value !== "string" || value.length < 1 || value.length > 4_096 || !path.isAbsolute(value)) {
    throw new ExistingSourceBindingError(`${name} must be a bounded absolute path`, "invalid_binding_path");
  }
  return path.resolve(value);
}

function requireAccount(value, name) {
  if (typeof value !== "string" || !ACCOUNT.test(value)) {
    throw new ExistingSourceBindingError(`${name} is invalid`, "invalid_binding_account");
  }
  return value;
}

function requireUnix(value) {
  if (!Number.isInteger(value) || value < 0) {
    throw new ExistingSourceBindingError("nowUnix must be a non-negative integer", "invalid_binding_time");
  }
}

function requireFunction(value, name) {
  if (typeof value !== "function") {
    throw new ExistingSourceBindingError(`${name} must be a function`, "invalid_binding_configuration");
  }
  return value;
}

function boundedInteger(value, min, max, name) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ExistingSourceBindingError(`${name} is out of bounds`, "invalid_binding_configuration");
  }
  return value;
}

function samePath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}
