import fs from "node:fs";
import { ConfigurationError } from "../config.js";
import { GmailReadonlyClient } from "./gmail-readonly-client.js";
import { createGoogleOAuthAccessTokenProvider } from "./google-oauth-token-provider.js";

const ENV_KEYS = Object.freeze([
  "GMAIL_READONLY_CONNECTION_ID",
  "GMAIL_OAUTH_CLIENT_ID",
  "GMAIL_OAUTH_CLIENT_SECRET",
  "GMAIL_READONLY_REFRESH_TOKEN",
]);
const ENV_KEY_SET = new Set(ENV_KEYS);

export function resolveGmailReadonlyConnectionId(env = process.env) {
  const value = env.GMAIL_READONLY_CONNECTION_ID || "default";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value)) {
    throw new ConfigurationError("GMAIL_READONLY_CONNECTION_ID has an invalid format");
  }
  return value;
}

export function hasGmailReadonlyCredentialSet(env = process.env) {
  const accessToken = nonEmpty(env.GMAIL_READONLY_ACCESS_TOKEN);
  if (accessToken) return true;
  return Boolean(
    nonEmpty(env.GMAIL_OAUTH_CLIENT_ID)
    && nonEmpty(env.GMAIL_OAUTH_CLIENT_SECRET)
    && nonEmpty(env.GMAIL_READONLY_REFRESH_TOKEN),
  );
}

export function assertGmailReadonlyCredentialSet(env = process.env) {
  if (!hasGmailReadonlyCredentialSet(env)) {
    throw new ConfigurationError(
      "Gmail read-only credentials are not configured; run the local OAuth bootstrap or provide a short-lived access token",
    );
  }
}

export function createGmailReadonlyClientFromEnv(env = process.env, options = {}) {
  assertGmailReadonlyCredentialSet(env);
  const accessToken = nonEmpty(env.GMAIL_READONLY_ACCESS_TOKEN);
  const getAccessToken = createGoogleOAuthAccessTokenProvider({
    accessToken,
    clientId: accessToken ? null : env.GMAIL_OAUTH_CLIENT_ID || null,
    clientSecret: accessToken ? null : env.GMAIL_OAUTH_CLIENT_SECRET || null,
    refreshToken: accessToken ? null : env.GMAIL_READONLY_REFRESH_TOKEN || null,
    ...(options.oauth || {}),
  });
  return new GmailReadonlyClient({
    getAccessToken,
    ...(options.client || {}),
  });
}

export function gmailReadonlySecretValues(env = process.env) {
  return [
    env.GMAIL_READONLY_ACCESS_TOKEN,
    env.GMAIL_OAUTH_CLIENT_SECRET,
    env.GMAIL_READONLY_REFRESH_TOKEN,
  ].filter((value) => typeof value === "string" && value.length > 0);
}

export function loadGmailReadonlyEnvFile(filePath) {
  if (!filePath || typeof filePath !== "string") throw new ConfigurationError("Gmail credential env path is required");
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (cause) {
    throw new ConfigurationError(`Could not read Gmail credential env file: ${cause?.code || "read_failed"}`);
  }

  const output = {};
  const seen = new Set();
  for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (!match) throw new ConfigurationError(`Invalid Gmail credential env line ${index + 1}`);
    const [, key, rawValue] = match;
    if (!ENV_KEY_SET.has(key)) throw new ConfigurationError(`Unsupported key in Gmail credential env file: ${key}`);
    if (seen.has(key)) throw new ConfigurationError(`Duplicate key in Gmail credential env file: ${key}`);
    seen.add(key);
    output[key] = parseEnvValue(rawValue, index + 1);
  }

  const missing = ENV_KEYS.filter((key) => typeof output[key] !== "string" || output[key].length === 0);
  if (missing.length > 0) throw new ConfigurationError(`Gmail credential env file is missing required keys: ${missing.join(", ")}`);
  if (!hasGmailReadonlyCredentialSet(output)) throw new ConfigurationError("Gmail credential env file does not contain a complete read-only credential set");
  resolveGmailReadonlyConnectionId(output);
  return Object.freeze({ ...output });
}

function parseEnvValue(rawValue, lineNumber) {
  const value = rawValue.trim();
  if (!value) throw new ConfigurationError(`Empty Gmail credential value on line ${lineNumber}`);
  if (value.startsWith('"')) {
    try {
      const decoded = JSON.parse(value);
      if (typeof decoded !== "string" || decoded.length === 0 || /\r|\n|\0/.test(decoded)) throw new Error("invalid value");
      return decoded;
    } catch {
      throw new ConfigurationError(`Invalid quoted Gmail credential value on line ${lineNumber}`);
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    const decoded = value.slice(1, -1);
    if (!decoded || /\r|\n|\0/.test(decoded)) throw new ConfigurationError(`Invalid Gmail credential value on line ${lineNumber}`);
    return decoded;
  }
  if (/\s|\r|\n|\0/.test(value)) throw new ConfigurationError(`Unquoted Gmail credential value contains whitespace on line ${lineNumber}`);
  return value;
}

function nonEmpty(value) {
  return typeof value === "string" && value.length >= 8 ? value : null;
}
