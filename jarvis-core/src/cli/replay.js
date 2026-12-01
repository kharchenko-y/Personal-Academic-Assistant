import { loadConfig, ConfigurationError } from "../config.js";
import { openStore } from "../store.js";
import { ReplayError, rebuildReplay, verifyReplay } from "../replay.js";

let store;
try {
  const config = loadConfig();
  if (config.operationMode !== "halt" || config.allowNetwork !== false) {
    throw new ConfigurationError("Replay maintenance requires JARVIS_OPERATION_MODE=halt and JARVIS_ALLOW_NETWORK=false");
  }

  const { mode, apply } = parseArgs(process.argv.slice(2));
  if (mode === "rebuild" && !apply) {
    throw new ConfigurationError("Replay rebuild requires explicit --apply");
  }

  store = openStore(config.dbPath);
  const migratedStatus = store.getStatus();
  store.close();
  store = null;

  const result = mode === "rebuild"
    ? rebuildReplay(config.dbPath)
    : verifyReplay(config.dbPath);

  process.stdout.write(`${JSON.stringify({
    instanceId: config.instanceId,
    operationMode: config.operationMode,
    networkUsed: false,
    schemaVersion: migratedStatus.schemaVersion,
    ...result,
  }, null, 2)}\n`);

  if (mode === "verify" && !result.matched) process.exitCode = 2;
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_replay_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function parseArgs(args) {
  let mode = "verify";
  let apply = false;
  for (const arg of args) {
    if (arg === "verify") {
      mode = "verify";
      continue;
    }
    if (arg === "rebuild") {
      mode = "rebuild";
      continue;
    }
    if (arg === "--apply") {
      apply = true;
      continue;
    }
    throw new ReplayError(`Unknown replay argument: ${arg}`, "invalid_replay_argument");
  }
  return { mode, apply };
}
