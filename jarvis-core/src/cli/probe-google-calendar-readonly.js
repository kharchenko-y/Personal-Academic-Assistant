import path from "node:path";
import { runGoogleCalendarReadonlyConnectivityProbe } from "../academic/google-calendar-readonly-probe.js";
import { loadConfig, ConfigurationError } from "../config.js";
import {
  createGoogleCalendarClientFromEnv,
  loadGoogleCalendarEnvFile,
  resolveGoogleCalendarConnectionId,
} from "../connectors/google-calendar-runtime.js";

const DEFAULT_ENV_PATH = "./data/credentials/google-calendar.env";

try {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  if (config.operationMode !== "read_only") {
    throw new ConfigurationError("Google Calendar connectivity probe requires JARVIS_OPERATION_MODE=read_only");
  }
  if (!config.allowNetwork) {
    throw new ConfigurationError("Google Calendar connectivity probe requires JARVIS_ALLOW_NETWORK=true");
  }

  const credentialEnv = loadGoogleCalendarEnvFile(path.resolve(args.envFile));
  const mergedEnv = Object.freeze({ ...process.env, ...credentialEnv });
  const connectionId = resolveGoogleCalendarConnectionId(mergedEnv);
  const client = createGoogleCalendarClientFromEnv(mergedEnv);
  const result = await runGoogleCalendarReadonlyConnectivityProbe({
    client,
    checkedAtUnix: Math.floor(Date.now() / 1000),
  });

  process.stdout.write(`${JSON.stringify({
    ...result,
    connectionId,
    credentialSource: "local_env_file",
    secretValuesPrinted: false,
  })}\n`);
  if (result.state !== "verified_registry_read") process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "google_calendar_readonly_connectivity_probe_failed",
    error_code: error.code || "internal_error",
    message: safeErrorMessage(error),
    secretValuesPrinted: false,
  })}\n`);
  process.exitCode = 1;
}

function parseArgs(args) {
  let envFile = DEFAULT_ENV_PATH;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--env") {
      envFile = args[++index] || null;
    } else {
      throw new RangeError(`Unknown Google Calendar connectivity probe argument: ${arg}`);
    }
  }
  if (!envFile) throw new RangeError("--env must not be empty");
  return { envFile };
}

function safeErrorMessage(error) {
  if (error?.code === "configuration_error") return "Google Calendar read-only probe configuration is invalid";
  if (error?.code === "authentication_required") return "Google Calendar read-only authentication is required";
  if (error?.code === "permission_denied") return "Google Calendar read-only permission was denied";
  if (error?.code === "rate_limited") return "Google Calendar provider rate limit was reached";
  if (error?.code === "network_error") return "Google Calendar provider could not be reached";
  return "Google Calendar read-only connectivity probe failed";
}
