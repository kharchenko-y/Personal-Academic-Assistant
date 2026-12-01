import { inspectAcademicShadowSourceRuns } from "../academic/shadow-run-inspector.js";
import { ConfigurationError, loadConfig } from "../config.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  if (config.operationMode !== "halt" || config.allowNetwork !== false) {
    throw new ConfigurationError("Shadow run change inspection requires JARVIS_OPERATION_MODE=halt and JARVIS_ALLOW_NETWORK=false");
  }
  const runIds = process.argv.slice(2).filter(Boolean);
  if (runIds.length === 0) throw new ConfigurationError("Provide one or more Core run IDs to inspect");
  if (runIds.length > 32) throw new RangeError("Shadow run change inspection accepts at most 32 run IDs");

  store = openStore(config.dbPath);
  const result = inspectAcademicShadowSourceRuns({ store, runIds });
  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    version: result.version,
    runCount: result.runCount,
    runs: result.runs,
    changes: result.changes,
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_shadow_run_inspection_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}
