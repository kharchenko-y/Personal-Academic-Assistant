import { loadConfig } from "../config.js";
import { buildMoodleWave2IntegrationPlan } from "../academic/moodle-wave2-plan.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  const account = new URL(config.moodleBaseUrl).host;
  const identity = {
    sourceType: "vu_moodle",
    sourceAccount: account,
    scope: "source_capabilities",
  };

  store = openStore(config.dbPath);
  const snapshot = store.getCurrentEntities({
    ...identity,
    entityType: "source_capability_snapshot",
  })[0] || null;

  const plan = buildMoodleWave2IntegrationPlan(snapshot?.payload || null);

  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    externalWriteAuthorized: false,
    source: { type: identity.sourceType, account, scope: identity.scope },
    snapshotVerificationStatus: snapshot?.verificationStatus || null,
    snapshotLastVerifiedAt: snapshot?.lastVerifiedAt || null,
    ...plan,
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_current_moodle_wave2_plan_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}
