import path from "node:path";
import { createLocalManualCommitmentsAdapter } from "../adapters/local-manual-commitments.js";
import { ConfigurationError, loadConfig } from "../config.js";
import { runIngestion } from "../ingest.js";
import { createLogger } from "../logger.js";
import { openStore } from "../store.js";

const SCOPE = "manual_commitments";

let store;
try {
  const config = loadConfig();
  const args = parseArgs(process.argv.slice(2));
  if (!args.applyLocal) throw new ConfigurationError("Manual commitment ingestion requires explicit --apply-local");
  if (config.operationMode !== "read_only") {
    throw new ConfigurationError("Manual commitment ingestion requires JARVIS_OPERATION_MODE=read_only");
  }
  if (config.allowNetwork !== false) {
    throw new ConfigurationError("Manual commitment ingestion requires JARVIS_ALLOW_NETWORK=false");
  }

  const filePath = path.resolve(args.filePath || path.join(path.dirname(config.dbPath), "manual", "commitments.json"));
  const logger = createLogger({ level: config.logLevel });
  store = openStore(config.dbPath);
  const adapter = createLocalManualCommitmentsAdapter({
    filePath,
    account: config.instanceId,
  });
  const result = await runIngestion({
    store,
    config,
    logger,
    scope: SCOPE,
    adapter,
    triggerName: "cli_local_manual",
  });
  process.stdout.write(`${JSON.stringify({ ...result, sourceFileUsed: true, externalWriteAuthorized: false })}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_manual_commitments_ingest_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function parseArgs(args) {
  let applyLocal = false;
  let filePath = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--apply-local") {
      applyLocal = true;
      continue;
    }
    if (arg === "--file") {
      filePath = args[++index] || null;
      if (!filePath) throw new RangeError("--file requires a path");
      continue;
    }
    throw new RangeError(`Unknown manual commitment ingestion argument: ${arg}`);
  }
  return { applyLocal, filePath };
}
