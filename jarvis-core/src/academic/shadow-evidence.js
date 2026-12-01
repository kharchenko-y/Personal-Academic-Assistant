import { sha256 } from "../canonical.js";

export function buildAcademicShadowEvidence({
  generatedAtUnix,
  plan,
  brief,
  replay,
  database,
} = {}) {
  if (!Number.isInteger(generatedAtUnix) || generatedAtUnix < 0) {
    throw new TypeError("generatedAtUnix must be a non-negative integer");
  }
  if (!plan || typeof plan !== "object") throw new TypeError("shadow plan is required");
  if (!brief || typeof brief !== "object") throw new TypeError("academic brief is required");
  if (!replay || typeof replay !== "object") throw new TypeError("replay verification is required");
  if (!database || typeof database !== "object") throw new TypeError("database status is required");

  const semantic = {
    freshnessPolicyId: brief.freshnessPolicyId || plan.freshnessPolicyId || null,
    workloadFreshness: brief.freshness || plan.workloadFreshness || null,
    sourceFreshness: compactSourceFreshness(brief.sourceFreshness),
    coverage: orderedObject(brief.coverage),
    plan: {
      executionPolicy: plan.executionPolicy || null,
      executionAuthorized: plan.executionAuthorized === true,
      steps: (plan.steps || []).map((step) => ({
        source: step.source,
        decision: step.decision,
        reason: step.reason,
        capabilityState: step.capabilityState,
        dependencies: [...(step.dependencies || [])],
        replanAfterRefresh: step.replanAfterRefresh === true,
      })),
      blockedCapabilities: (plan.blockedCapabilities || []).map((item) => ({
        capability: item.capability,
        advertisedStatus: item.advertisedStatus,
        effectiveStatus: item.effectiveStatus,
        runtimeStatus: item.runtimeStatus,
        errorCode: item.errorCode,
        missingFunctions: [...(item.missingFunctions || [])],
      })),
    },
    brief: {
      horizonDays: brief.horizonDays,
      summary: orderedObject(brief.summary),
      attention: orderedObject(brief.attention),
      nextItems: (brief.nextItems || []).map(compactAction),
      undatedActions: (brief.undatedActions || []).map(compactAction),
      sourceConflicts: (brief.sourceConflicts || []).map((item) => ({
        assignmentId: item.assignmentId,
        courseId: item.courseId,
        name: item.name,
        conflict: item.conflict,
      })),
      limitations: (brief.limitations || []).map((item) => ({
        source: item.source,
        code: item.code,
      })),
    },
  };

  const audit = {
    replay: {
      matched: replay.matched === true,
      actualDigest: replay.actualDigest || null,
      expectedDigest: replay.expectedDigest || null,
      replayableScopes: replay.replayableScopes ?? null,
      replayableEntities: replay.replayableEntities ?? null,
    },
    database: {
      integrity: database.integrity || null,
      schemaVersion: database.schemaVersion ?? null,
      runs: database.runs ?? null,
      events: database.events ?? null,
      checkpoints: database.checkpoints ?? null,
      currentEntities: database.currentEntities ?? null,
      projectionScopes: database.projectionScopes ?? null,
      scopeCommits: database.scopeCommits ?? null,
      staleProjectionScopes: database.staleProjectionScopes ?? null,
      activeLocks: database.activeLocks ?? null,
    },
  };

  const semanticFingerprint = sha256(semantic);
  const evidenceFingerprint = sha256({ semanticFingerprint, audit });

  return Object.freeze({
    version: "shadow-evidence-v1",
    generatedAtUnix,
    semanticFingerprint,
    evidenceFingerprint,
    worldStateDigest: replay.actualDigest || null,
    replayMatched: replay.matched === true,
    semantic: Object.freeze(semantic),
    audit: Object.freeze(audit),
  });
}

function compactSourceFreshness(sources = {}) {
  return orderedObject(Object.fromEntries(Object.entries(sources).map(([name, source]) => [name, {
    state: source?.state || null,
    reason: source?.reason || null,
    requiredForWorkload: source?.requiredForWorkload === true,
    projectionStatus: source?.projectionStatus || null,
  }])));
}

function compactAction(item) {
  return {
    kind: item.kind || null,
    id: item.id ?? null,
    courseId: item.courseId ?? null,
    name: item.name || null,
    actionState: item.actionState || null,
    completionState: item.completionState || null,
    timing: item.timing || null,
    timestampUnix: item.timestampUnix ?? null,
    deadlineKind: item.deadlineKind || null,
  };
}

function orderedObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value || {};
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
}
