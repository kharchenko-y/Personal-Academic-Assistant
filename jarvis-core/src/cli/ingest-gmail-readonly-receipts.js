import path from "node:path";
import { loadConfig, ConfigurationError } from "../config.js";
import { openStore } from "../store.js";
import { runIngestion } from "../ingest.js";
import { createLogger } from "../logger.js";
import { createGmailReadonlyReceiptsAdapter } from "../adapters/gmail-readonly-receipts.js";
import { deriveGmailCredentialSourceAccount } from "../academic/gmail-credential-source-binding.js";
import {
  createGmailReadonlyClientFromEnv,
  gmailReadonlySecretValues,
  loadGmailReadonlyEnvFile,
  resolveGmailReadonlyConnectionId,
} from "../connectors/gmail-readonly-runtime.js";

const DEFAULT_ENV_PATH = "./data/credentials/gmail-readonly.env";
const SCOPE = "academic_mail_receipts";
let store = null;

try {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  if (config.operationMode !== "read_only") {
    throw new ConfigurationError("Gmail World State ingestion requires JARVIS_OPERATION_MODE=read_only");
  }
  if (!config.allowNetwork) {
    throw new ConfigurationError("Gmail World State ingestion requires JARVIS_ALLOW_NETWORK=true");
  }

  const credentialEnv = loadGmailReadonlyEnvFile(path.resolve(args.envFile));
  const mergedEnv = Object.freeze({ ...process.env, ...credentialEnv });
  const connectionId = resolveGmailReadonlyConnectionId(mergedEnv);
  const sourceBinding = deriveGmailCredentialSourceAccount({
    connectionId,
    clientId: mergedEnv.GMAIL_OAUTH_CLIENT_ID,
    refreshToken: mergedEnv.GMAIL_READONLY_REFRESH_TOKEN,
  });
  const sourceAccount = sourceBinding.sourceAccount;
  const client = createGmailReadonlyClientFromEnv(mergedEnv);
  const logger = createLogger({
    level: config.logLevel,
    secrets: gmailReadonlySecretValues(mergedEnv),
  });
  store = openStore(config.dbPath);
  const adapter = createGmailReadonlyReceiptsAdapter({
    client,
    account: sourceAccount,
    store,
    bootstrapLookbackSeconds: args.lookbackDays * 86_400,
  });

  const result = await runIngestion({
    store,
    adapter,
    config,
    logger,
    scope: SCOPE,
    triggerName: "gmail_readonly_receipts_live",
  });
  const current = store.getCurrentEntities({
    sourceType: "gmail",
    sourceAccount,
    scope: SCOPE,
  });
  const checkpoint = store.getCheckpoint({
    sourceType: "gmail",
    sourceAccount,
    scope: SCOPE,
  });
  const projection = store.getProjectionScope({
    sourceType: "gmail",
    sourceAccount,
    scope: SCOPE,
  });
  const health = current.find((item) => item.entityType === "gmail_acquisition_health")?.payload || null;
  const durableReceipts = current.filter((item) => item.entityType === "gmail_delivery_receipt").length;

  process.stdout.write(`${JSON.stringify({
    version: "gmail-readonly-world-state-ingest-v1",
    provider: "gmail",
    status: result.status,
    runId: result.runId,
    scope: SCOPE,
    sourceAccount,
    credentialInstanceBound: true,
    providerMailboxIdentityVerified: false,
    inserted: result.inserted || 0,
    duplicates: result.duplicates || 0,
    changed: result.changed || 0,
    restored: result.restored || 0,
    removed: result.removed || 0,
    durableReceipts,
    healthState: health?.state || null,
    scopeComplete: health?.scopeComplete === true,
    matchedMessages: health?.matchedMessages || 0,
    acquiredMessages: health?.acquiredMessages || 0,
    checkpointPersisted: Number.isInteger(checkpoint?.cursor?.gmail_checkpoint_unix),
    checkpointUnix: checkpoint?.cursor?.gmail_checkpoint_unix ?? null,
    projectionStatus: projection.status,
    coverageClaim: "gmail_query_scope_only",
    providerContentReturnedToCaller: false,
    rawBodyPersisted: false,
    rawHtmlPersisted: false,
    rawHeadersPersisted: false,
    rawAddressesPersisted: false,
    urlsPersisted: false,
    attachmentsDownloaded: false,
    contentTrust: "untrusted",
    instructionAuthority: "none",
    externalWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
    credentialMaterialPrinted: false,
  })}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "gmail_readonly_world_state_ingest_failed",
    error_code: error.code || "internal_error",
    message: safeErrorMessage(error),
    providerContentReturnedToCaller: false,
    credentialMaterialPrinted: false,
  })}\n`);
  process.exitCode = 1;
} finally {
  store?.close();
}

function parseArgs(args) {
  let envFile = DEFAULT_ENV_PATH;
  let lookbackDays = 7;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--env") {
      envFile = args[++index] || null;
    } else if (arg === "--lookback-days") {
      lookbackDays = Number(args[++index]);
    } else {
      throw new RangeError(`Unknown Gmail World State ingestion argument: ${arg}`);
    }
  }
  if (!envFile) throw new RangeError("--env must not be empty");
  if (!Number.isInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 14) {
    throw new RangeError("--lookback-days must be between 1 and 14");
  }
  return { envFile, lookbackDays };
}

function safeErrorMessage(error) {
  if (error?.code === "configuration_error") return "Gmail read-only World State ingestion configuration is invalid";
  if (error?.code === "authentication_required") return "Gmail read-only authentication is required";
  if (error?.code === "permission_denied") return "Gmail read-only permission was denied";
  if (error?.code === "rate_limited") return "Gmail read-only provider rate limit was reached";
  if (error?.code === "network_error") return "Gmail read-only provider could not be reached";
  if (error?.code === "response_too_large") return "Gmail read-only bounded response limit was reached";
  if (error?.code === "transport_response_too_large") return "A Gmail read-only response exceeded the transport limit";
  if (error?.code === "pagination_limit_reached") return "Gmail read-only pagination limit was reached";
  if (error?.code === "gmail_receipt_limit_reached") return "Gmail durable receipt bound was reached";
  if (error?.code === "gmail_receipt_identity_conflict") return "Gmail durable delivery identity conflict requires review";
  if (error?.code === "invalid_connection_id" || error?.code === "invalid_credential_binding_material") {
    return "Gmail World State credential binding is invalid";
  }
  return "Gmail read-only World State ingestion failed";
}
