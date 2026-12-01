import { loadConfig } from "../config.js";
import { buildMoodleMaximumContextInventory } from "../academic/moodle-maximum-context-inventory.js";
import { buildEffectiveCapabilityView } from "../runtime-capabilities.js";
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
  const projection = store.getProjectionScope(identity);
  const snapshot = store.getCurrentEntities({ ...identity, entityType: "source_capability_snapshot" })[0] || null;
  const effectiveCapabilities = buildEffectiveCapabilityView({
    store,
    snapshot: snapshot?.payload || null,
    sourceType: identity.sourceType,
    sourceAccount: identity.sourceAccount,
  });
  const maximumContextInventory = buildMoodleMaximumContextInventory(snapshot?.payload || null);

  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    source: { type: identity.sourceType, account, scope: identity.scope },
    projection,
    snapshot: snapshot ? {
      ...snapshot.payload,
      lastVerifiedAt: snapshot.lastVerifiedAt,
      verificationStatus: snapshot.verificationStatus,
    } : null,
    effectiveCapabilities,
    maximumContextInventory,
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_current_capabilities_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}
