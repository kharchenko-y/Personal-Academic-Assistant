import path from "node:path";
import { runGmailReadonlyConnectivityProbe } from "../academic/gmail-readonly-probe.js";
import { loadConfig, ConfigurationError } from "../config.js";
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
    throw new ConfigurationError("Gmail connectivity probe requires JARVIS_OPERATION_MODE=read_only");
  }
  if (!config.allowNetwork) {
    throw new ConfigurationError("Gmail connectivity probe requires JARVIS_ALLOW_NETWORK=true");
  }

  const credentialEnv = loadGmailReadonlyEnvFile(path.resolve(args.envFile));
  const mergedEnv = Object.freeze({ ...process.env, ...credentialEnv });
  const connectionId = resolveGmailReadonlyConnectionId(mergedEnv);
  const client = createGmailReadonlyClientFromEnv(mergedEnv);
  const result = await runGmailReadonlyConnectivityProbe({
    client,
    checkedAtUnix: Math.floor(Date.now() / 1000),
    lookbackSeconds: args.lookbackDays * 86_400,
  });

  process.stdout.write(`${JSON.stringify({
    ...result,
    connectionId,
    credentialSource: "local_env_file",
    secretValuesPrinted: false,
  })}\n`);
  if (!["verified_body_read", "verified_list_only"].includes(result.state)) process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "gmail_readonly_connectivity_probe_failed",
    error_code: error.code || "internal_error",
    message: safeErrorMessage(error),
    secretValuesPrinted: false,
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
      throw new RangeError(`Unknown Gmail connectivity probe argument: ${arg}`);
    }
  }
  if (!envFile) throw new RangeError("--env must not be empty");
  if (!Number.isInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 14) {
    throw new RangeError("--lookback-days must be between 1 and 14");
  }
  return { envFile, lookbackDays };
}

function safeErrorMessage(error) {
  if (error?.code === "configuration_error") return "Gmail read-only probe configuration is invalid";
  if (error?.code === "authentication_required") return "Gmail read-only authentication is required";
  if (error?.code === "permission_denied") return "Gmail read-only permission was denied";
  if (error?.code === "rate_limited") return "Gmail read-only provider rate limit was reached";
  if (error?.code === "network_error") return "Gmail read-only provider could not be reached";
  return "Gmail read-only connectivity probe failed";
}
