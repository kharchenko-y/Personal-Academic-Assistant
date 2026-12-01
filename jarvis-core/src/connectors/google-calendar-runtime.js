import fs from "node:fs";
import { ConfigurationError } from "../config.js";
import { GoogleCalendarClient } from "./google-calendar-client.js";
import { createGoogleOAuthAccessTokenProviderFromEnv } from "./google-oauth-token-provider.js";

const ENV_KEYS = Object.freeze([
  "GOOGLE_CALENDAR_CONNECTION_ID",
  "GOOGLE_OAUTH_CLIENT_ID",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "GOOGLE_CALENDAR_REFRESH_TOKEN",
]);
const ENV_KEY_SET = new Set(ENV_KEYS);

export function resolveGoogleCalendarConnectionId(env = process.env) {
  const value = env.GOOGLE_CALENDAR_CONNECTION_ID || "default";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value)) {
    throw new ConfigurationError("GOOGLE_CALENDAR_CONNECTION_ID has an invalid format");
  }
  return value;
}

export function hasGoogleCalendarCredentialSet(env = process.env) {
  const accessToken = nonEmpty(env.GOOGLE_CALENDAR_ACCESS_TOKEN);
  if (accessToken) return true;
  return Boolean(
    nonEmpty(env.GOOGLE_OAUTH_CLIENT_ID)
    && nonEmpty(env.GOOGLE_OAUTH_CLIENT_SECRET)
    && nonEmpty(env.GOOGLE_CALENDAR_REFRESH_TOKEN),
  );
}

export function assertGoogleCalendarCredentialSet(env = process.env) {
  if (!hasGoogleCalendarCredentialSet(env)) {
    throw new ConfigurationError(
      "Google Calendar read-only credentials are not configured; run the OAuth bootstrap or provide a short-lived access token",
    );
  }
}

export function createGoogleCalendarClientFromEnv(env = process.env, options = {}) {
  assertGoogleCalendarCredentialSet(env);
  const getAccessToken = createGoogleOAuthAccessTokenProviderFromEnv(env, options.oauth || {});
  return new GoogleCalendarClient({
    getAccessToken,
    ...(options.client || {}),
  });
}

export function googleCalendarSecretValues(env = process.env) {
  return [
    env.GOOGLE_CALENDAR_ACCESS_TOKEN,
    env.GOOGLE_OAUTH_CLIENT_SECRET,
    env.GOOGLE_CALENDAR_REFRESH_TOKEN,
  ].filter((value) => typeof value === "string" && value.length > 0);
}

export function loadGoogleCalendarEnvFile(filePath) {
  if (!filePath || typeof filePath !== "string") throw new ConfigurationError("Google Calendar credential env path is required");
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (cause) {
    throw new ConfigurationError(`Could not read Google Calendar credential env file: ${cause?.code || "read_failed"}`);
  }

  const output = {};
  const seen = new Set();
  for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (!match) throw new ConfigurationError(`Invalid Google Calendar credential env line ${index + 1}`);
    const [, key, rawValue] = match;
    if (!ENV_KEY_SET.has(key)) throw new ConfigurationError(`Unsupported key in Google Calendar credential env file: ${key}`);
    if (seen.has(key)) throw new ConfigurationError(`Duplicate key in Google Calendar credential env file: ${key}`);
    seen.add(key);
    output[key] = parseEnvValue(rawValue, index + 1);
  }

  const missing = ENV_KEYS.filter((key) => typeof output[key] !== "string" || output[key].length === 0);
  if (missing.length > 0) {
    throw new ConfigurationError(`Google Calendar credential env file is missing required keys: ${missing.join(", ")}`);
  }
  if (!hasGoogleCalendarCredentialSet(output)) {
    throw new ConfigurationError("Google Calendar credential env file does not contain a complete read-only credential set");
  }
  resolveGoogleCalendarConnectionId(output);
  return Object.freeze({ ...output });
}

function parseEnvValue(rawValue, lineNumber) {
  const value = rawValue.trim();
  if (!value) throw new ConfigurationError(`Empty Google Calendar credential value on line ${lineNumber}`);
  if (value.startsWith('"')) {
    try {
      const decoded = JSON.parse(value);
      if (typeof decoded !== "string" || decoded.length === 0 || /\r|\n|\0/.test(decoded)) throw new Error("invalid value");
      return decoded;
    } catch {
      throw new ConfigurationError(`Invalid quoted Google Calendar credential value on line ${lineNumber}`);
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    const decoded = value.slice(1, -1);
    if (!decoded || /\r|\n|\0/.test(decoded)) {
      throw new ConfigurationError(`Invalid Google Calendar credential value on line ${lineNumber}`);
    }
    return decoded;
  }
  if (/\s|\r|\n|\0/.test(value)) {
    throw new ConfigurationError(`Unquoted Google Calendar credential value contains whitespace on line ${lineNumber}`);
  }
  return value;
}

function nonEmpty(value) {
  return typeof value === "string" && value.length >= 8 ? value : null;
}
