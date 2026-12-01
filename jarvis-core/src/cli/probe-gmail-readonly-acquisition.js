import path from "node:path";
import { loadConfig, ConfigurationError } from "../config.js";
import {
  buildGmailReadonlyQueryPlan,
  executeGmailReadonlyPoll,
} from "../academic/gmail-readonly-acquisition.js";
import { buildGmailAcquisitionHeartbeat } from "../academic/gmail-readonly-health.js";
import {
  DEFAULT_GMAIL_LIVE_QUERY_FAMILIES,
  summarizeGmailReadonlyLiveDryRun,
} from "../academic/gmail-readonly-live-dry-run.js";
import {
  createGmailReadonlyClientFromEnv,
  loadGmailReadonlyEnvFile,
  resolveGmailReadonlyConnectionId,
} from "../connectors/gmail-readonly-runtime.js";

const DEFAULT_ENV_PATH = "./data/credentials/gmail-readonly.env";

try {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  if (config.operationMode !== "read_only") {
    throw new ConfigurationError("Gmail acquisition dry-run requires JARVIS_OPERATION_MODE=read_only");
  }
  if (!config.allowNetwork) {
    throw new ConfigurationError("Gmail acquisition dry-run requires JARVIS_ALLOW_NETWORK=true");
  }

  const credentialEnv = loadGmailReadonlyEnvFile(path.resolve(args.envFile));
  const mergedEnv = Object.freeze({ ...process.env, ...credentialEnv });
  const connectionId = resolveGmailReadonlyConnectionId(mergedEnv);
  const client = createGmailReadonlyClientFromEnv(mergedEnv);
  const pollStartedUnix = Math.floor(Date.now() / 1000);
  const plan = buildGmailReadonlyQueryPlan({
    pollStartedUnix,
    previousCheckpointUnix: null,
    queryFamilies: DEFAULT_GMAIL_LIVE_QUERY_FAMILIES,
    bootstrapLookbackSeconds: args.lookbackDays * 86_400,
    maxPagesPerFamily: 3,
    pageSize: 25,
    maxMessagesPerPoll: 50,
  });
  const poll = await executeGmailReadonlyPoll({ client, plan });
  const health = buildGmailAcquisitionHeartbeat({
    checkedAtUnix: Math.floor(Date.now() / 1000),
    credentialsState: "present",
    forwardingState: "unknown",
    poll,
  });
  const summary = summarizeGmailReadonlyLiveDryRun({ poll, health, connectionId });
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  if (summary.state !== "healthy") process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "gmail_readonly_acquisition_dry_run_failed",
    error_code: error.code || "internal_error",
    message: safeErrorMessage(error),
    providerContentReturnedToCaller: false,
    providerContentPersisted: false,
    credentialMaterialPrinted: false,
  })}\n`);
  process.exitCode = 1;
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
      throw new RangeError(`Unknown Gmail acquisition dry-run argument: ${arg}`);
    }
  }
  if (!envFile) throw new RangeError("--env must not be empty");
  if (!Number.isInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 14) {
    throw new RangeError("--lookback-days must be between 1 and 14");
  }
  return { envFile, lookbackDays };
}

function safeErrorMessage(error) {
  if (error?.code === "configuration_error") return "Gmail read-only acquisition dry-run configuration is invalid";
  if (error?.code === "authentication_required") return "Gmail read-only authentication is required";
  if (error?.code === "permission_denied") return "Gmail read-only permission was denied";
  if (error?.code === "rate_limited") return "Gmail read-only provider rate limit was reached";
  if (error?.code === "network_error") return "Gmail read-only provider could not be reached";
  if (error?.code === "response_too_large") return "Gmail read-only bounded response limit was reached";
  if (error?.code === "pagination_limit_reached") return "Gmail read-only pagination limit was reached";
  return "Gmail read-only acquisition dry-run failed";
}
