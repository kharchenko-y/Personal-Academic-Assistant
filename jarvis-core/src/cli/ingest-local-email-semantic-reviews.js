import path from "node:path";
import {
  EMAIL_REVIEW_AUTHORITY_MODE,
  EMAIL_REVIEW_SCOPE,
  createLocalEmailSemanticReviewsAdapter,
} from "../adapters/local-email-semantic-reviews.js";
import { ConfigurationError, loadConfig } from "../config.js";
import { runIngestion } from "../ingest.js";
import { createLogger } from "../logger.js";
import { openStore } from "../store.js";

let store;
try {
  const config = loadConfig();
  const args = parseArgs(process.argv.slice(2));
  if (!args.applyLocal) {
    throw new ConfigurationError("Email semantic review ingestion requires explicit --apply-local");
  }
  if (config.operationMode !== "read_only") {
    throw new ConfigurationError("Email semantic review ingestion requires JARVIS_OPERATION_MODE=read_only");
  }
  if (config.allowNetwork !== false) {
    throw new ConfigurationError("Email semantic review ingestion requires JARVIS_ALLOW_NETWORK=false");
  }

  const filePath = path.resolve(
    args.filePath || path.join(path.dirname(config.dbPath), "manual", "email-semantic-reviews.json"),
  );
  const logger = createLogger({ level: config.logLevel });
  store = openStore(config.dbPath);
  const adapter = createLocalEmailSemanticReviewsAdapter({
    filePath,
    account: config.instanceId,
  });
  const result = await runIngestion({
    store,
    config,
    logger,
    scope: EMAIL_REVIEW_SCOPE,
    adapter,
    triggerName: "cli_local_email_semantic_reviews",
  });
  process.stdout.write(`${JSON.stringify({
    ...result,
    authorityMode: EMAIL_REVIEW_AUTHORITY_MODE,
    sourceFileUsed: true,
    localWorldStateMutationAuthorized: true,
    providerReadPerformed: false,
    networkUsed: false,
    semanticDecisionCreatedByIngestion: false,
    taskCreationAuthorized: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  })}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "jarvis_email_semantic_reviews_ingest_failed",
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
    throw new RangeError(`Unknown email semantic review ingestion argument: ${arg}`);
  }
  return { applyLocal, filePath };
}
