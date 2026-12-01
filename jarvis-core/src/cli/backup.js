import path from "node:path";
import { fileURLToPath } from "node:url";
import { createVerifiedSnapshot } from "../backup.js";
import { loadConfig, ConfigurationError } from "../config.js";

const PROJECT_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

try {
  const config = loadConfig();
  if (config.operationMode !== "halt") {
    throw new ConfigurationError("Database backup requires JARVIS_OPERATION_MODE=halt");
  }
  if (config.allowNetwork) {
    throw new ConfigurationError("Database backup requires JARVIS_ALLOW_NETWORK=false");
  }

  const outputArg = process.argv[2];
  if (!outputArg || outputArg.startsWith("-")) {
    throw new ConfigurationError("Backup output path is required, for example ./data/backups/jarvis-snapshot.sqlite");
  }
  const targetPath = path.resolve(PROJECT_ROOT, outputArg);
  const result = await createVerifiedSnapshot({
    sourcePath: config.dbPath,
    targetPath,
    replace: false,
  });

  process.stdout.write(`${JSON.stringify({
    status: "verified",
    networkUsed: false,
    sourcePath: result.sourcePath,
    targetPath: result.targetPath,
    pages: result.pages,
    snapshot: result.snapshot,
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_backup_failed",
    error_code: error.code || "backup_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
}
