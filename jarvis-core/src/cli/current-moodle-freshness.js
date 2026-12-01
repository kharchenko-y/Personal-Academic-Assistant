import { ACADEMIC_FRESHNESS_POLICY, evaluateAcademicFreshness } from "../freshness.js";
import { loadConfig } from "../config.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  const account = new URL(config.moodleBaseUrl).host;
  store = openStore(config.dbPath);
  const nowUnix = Math.floor(Date.now() / 1000);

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
  const sourceRows = Object.fromEntries(
    Object.entries(freshness.sources).map(([name, source]) => [name, {
      ...source,
      expiresAt: iso(source.expiresAtUnix),
    }]),
  );
  const counts = { fresh: 0, expired: 0, stale: 0, uninitialized: 0, unknown: 0 };
  for (const source of Object.values(freshness.sources)) counts[source.state] += 1;

  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    evaluatedAt: iso(nowUnix),
    policy: {
      id: ACADEMIC_FRESHNESS_POLICY.id,
      description: ACADEMIC_FRESHNESS_POLICY.description,
    },
    workloadFreshness: freshness.state,
    summary: counts,
    sources: sourceRows,
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_current_freshness_failed",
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
