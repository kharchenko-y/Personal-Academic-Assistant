import path from "node:path";
import { fileURLToPath } from "node:url";

const KNOWN_JARVIS_KEYS = new Set([
  "JARVIS_OPERATION_MODE",
  "JARVIS_ALLOW_NETWORK",
  "JARVIS_DB_PATH",
  "JARVIS_INSTANCE_ID",
  "JARVIS_LOG_LEVEL",
]);

const MODES = new Set(["halt", "read_only"]);
const LOG_LEVELS = new Set(["debug", "info", "warn", "error"]);
const DEFAULT_VU_MOODLE_BASE_URL = "https://emokymai.vu.lt";
const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));

export class ConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigurationError";
    this.code = "configuration_error";
  }
}

export function loadConfig(env = process.env, { cwd = PROJECT_ROOT } = {}) {
  const unknownKeys = Object.keys(env)
    .filter((key) => key.startsWith("JARVIS_") && !KNOWN_JARVIS_KEYS.has(key))
    .sort();
  if (unknownKeys.length > 0) {
    throw new ConfigurationError(`Unknown Jarvis configuration: ${unknownKeys.join(", ")}`);
  }

  const operationMode = env.JARVIS_OPERATION_MODE || "halt";
  if (!MODES.has(operationMode)) {
    throw new ConfigurationError("JARVIS_OPERATION_MODE must be halt or read_only");
  }

  const logLevel = env.JARVIS_LOG_LEVEL || "info";
  if (!LOG_LEVELS.has(logLevel)) {
    throw new ConfigurationError("JARVIS_LOG_LEVEL must be debug, info, warn, or error");
  }

  const instanceId = env.JARVIS_INSTANCE_ID || "local";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(instanceId)) {
    throw new ConfigurationError("JARVIS_INSTANCE_ID has an invalid format");
  }

  const dbPath = path.resolve(cwd, env.JARVIS_DB_PATH || "data/jarvis.sqlite");
  const allowNetwork = parseBoolean(env.JARVIS_ALLOW_NETWORK, false, "JARVIS_ALLOW_NETWORK");
  const moodleBaseUrl = env.VU_MOODLE_BASE_URL || DEFAULT_VU_MOODLE_BASE_URL;

  return Object.freeze({ operationMode, logLevel, instanceId, dbPath, allowNetwork, moodleBaseUrl });
}

function parseBoolean(value, fallback, name) {
  if (value === undefined || value === "") return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new ConfigurationError(`${name} must be true or false`);
}
