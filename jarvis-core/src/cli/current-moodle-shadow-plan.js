import { buildAcademicShadowRefreshPlan } from "../academic/shadow-refresh-plan.js";
import { loadConfig } from "../config.js";
import { ACADEMIC_FRESHNESS_POLICY, evaluateAcademicFreshness } from "../freshness.js";
import { buildEffectiveCapabilityView } from "../runtime-capabilities.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  const account = new URL(config.moodleBaseUrl).host;
  const nowUnix = Math.floor(Date.now() / 1000);
  store = openStore(config.dbPath);

  const identities = Object.fromEntries(
    Object.entries(ACADEMIC_FRESHNESS_POLICY.sources).map(([name, entry]) => [name, {
      sourceType: "vu_moodle",
      sourceAccount: account,
      scope: entry.scope,
    }]),
  );
  const projections = Object.fromEntries(
    Object.entries(identities).map(([name, identity]) => [name, store.getProjectionScope(identity)]),
  );
  const checkpoints = Object.fromEntries(
    Object.entries(identities).map(([name, identity]) => [name, store.getCheckpoint(identity)]),
  );
  const freshness = evaluateAcademicFreshness({ projections, checkpoints, nowUnix });

  const capabilityIdentity = identities.capabilities;
  const capabilitySnapshot = store.getCurrentEntities({
    ...capabilityIdentity,
    entityType: "source_capability_snapshot",
  })[0]?.payload || null;
  const effectiveCapabilities = buildEffectiveCapabilityView({
    store,
    snapshot: capabilitySnapshot,
    sourceType: capabilityIdentity.sourceType,
    sourceAccount: capabilityIdentity.sourceAccount,
  });
  const plan = buildAcademicShadowRefreshPlan({ freshness, effectiveCapabilities, nowUnix });

  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    executionPolicy: plan.executionPolicy,
    executionAuthorized: plan.executionAuthorized,
    generatedAt: iso(plan.generatedAtUnix),
    freshnessPolicyId: plan.freshnessPolicyId,
    workloadFreshness: plan.workloadFreshness,
    summary: {
      ...plan.summary,
      nextExpiry: iso(plan.summary.nextExpiryUnix),
    },
    steps: plan.steps.map((step) => ({
      ...step,
      expiresAt: iso(step.expiresAtUnix),
    })),
    blockedCapabilities: plan.blockedCapabilities,
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_shadow_plan_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function iso(unix) {
  return Number.isInteger(unix) && unix >= 0 ? new Date(unix * 1000).toISOString() : null;
}
