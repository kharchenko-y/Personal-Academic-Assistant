import fs from "node:fs";
import {
  createPkcePair,
  readGoogleDesktopClientCredentials,
  validateLoopbackRedirect,
} from "./google-oauth-bootstrap.js";

export const GMAIL_READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;

export class GmailOAuthBootstrapError extends Error {
  constructor(message, code = "gmail_oauth_bootstrap_error", cause) {
    super(message, { cause });
    this.name = "GmailOAuthBootstrapError";
    this.code = code;
  }
}

export function readGmailDesktopClientCredentials(filePath) {
  try {
    return readGoogleDesktopClientCredentials(filePath);
  } catch (cause) {
    throw new GmailOAuthBootstrapError("Could not read Google Desktop OAuth client credentials", cause?.code || "invalid_client_file", cause);
  }
}

export function createGmailPkcePair() {
  return createPkcePair();
}

export function buildGmailReadonlyAuthorizationUrl({ clientId, redirectUri, state, codeChallenge } = {}) {
  requireSafeString(clientId, "clientId");
  validateGmailLoopbackRedirect(redirectUri);
  requireSafeString(state, "state");
  requireSafeString(codeChallenge, "codeChallenge");

  const url = new URL(GOOGLE_AUTH_ENDPOINT);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GMAIL_READONLY_SCOPE);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export async function exchangeGmailAuthorizationCode({
  clientId,
  clientSecret,
  code,
  codeVerifier,
  redirectUri,
  fetchImpl = globalThis.fetch,
  timeoutMs = 20_000,
} = {}) {
  requireSafeString(clientId, "clientId");
  requireSafeString(clientSecret, "clientSecret");
  requireSafeString(code, "authorization code");
  requireSafeString(codeVerifier, "code verifier");
  validateGmailLoopbackRedirect(redirectUri);
  if (typeof fetchImpl !== "function") throw new GmailOAuthBootstrapError("fetch implementation is required", "configuration_error");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new GmailOAuthBootstrapError("timeoutMs must be between 1 and 60000", "configuration_error");
  }

  let response;
  try {
    response = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
      },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (cause) {
    throw new GmailOAuthBootstrapError(
      "Could not reach Google OAuth token endpoint",
      cause?.name === "TimeoutError" ? "timeout" : "network_error",
      cause,
    );
  }

  const secrets = [clientSecret, code, codeVerifier];
  const payload = await readLimitedJson(response, secrets);
  if (!response.ok) {
    const providerMessage = typeof payload?.error_description === "string"
      ? payload.error_description
      : `Google OAuth returned HTTP ${response.status}`;
    throw new GmailOAuthBootstrapError(sanitize(providerMessage, secrets), "authorization_exchange_failed");
  }

  const refreshToken = payload?.refresh_token;
  const accessToken = payload?.access_token;
  if (typeof refreshToken !== "string" || refreshToken.length < 8) {
    throw new GmailOAuthBootstrapError("Google OAuth did not return a refresh token; consent must use offline access", "missing_refresh_token");
  }
  if (typeof accessToken !== "string" || accessToken.length < 8) {
    throw new GmailOAuthBootstrapError("Google OAuth returned no usable access token", "invalid_response");
  }
  if (payload?.token_type && String(payload.token_type).toLowerCase() !== "bearer") {
    throw new GmailOAuthBootstrapError("Google OAuth returned an unsupported token type", "invalid_response");
  }

  const returnedScopes = typeof payload?.scope === "string"
    ? payload.scope.split(/\s+/).filter(Boolean)
    : [GMAIL_READONLY_SCOPE];
  if (!returnedScopes.includes(GMAIL_READONLY_SCOPE)) {
    throw new GmailOAuthBootstrapError("Google OAuth response does not include gmail.readonly scope", "scope_not_granted");
  }
  const unexpectedScopes = returnedScopes.filter((scope) => scope !== GMAIL_READONLY_SCOPE);
  if (unexpectedScopes.length > 0) {
    throw new GmailOAuthBootstrapError("Google OAuth returned scopes broader than gmail.readonly", "scope_not_read_only");
  }

  return Object.freeze({
    refreshToken,
    accessToken,
    expiresIn: Number.isFinite(Number(payload.expires_in)) ? Number(payload.expires_in) : null,
    scope: GMAIL_READONLY_SCOPE,
  });
}

export function writeGmailReadonlyEnvFile({
  filePath,
  clientId,
  clientSecret,
  refreshToken,
  connectionId = "default",
} = {}) {
  if (!filePath || typeof filePath !== "string") throw new GmailOAuthBootstrapError("Output env path is required", "configuration_error");
  requireSafeString(clientId, "clientId");
  requireSafeString(clientSecret, "clientSecret");
  requireSafeString(refreshToken, "refreshToken");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(connectionId)) {
    throw new GmailOAuthBootstrapError("connectionId has an invalid format", "configuration_error");
  }
  for (const value of [clientId, clientSecret, refreshToken]) {
    if (/\r|\n|\0/.test(value)) throw new GmailOAuthBootstrapError("OAuth credentials contain unsupported control characters", "invalid_credential_value");
  }

  const content = [
    `GMAIL_READONLY_CONNECTION_ID=${connectionId}`,
    `GMAIL_OAUTH_CLIENT_ID=${envQuote(clientId)}`,
    `GMAIL_OAUTH_CLIENT_SECRET=${envQuote(clientSecret)}`,
    `GMAIL_READONLY_REFRESH_TOKEN=${envQuote(refreshToken)}`,
    "",
  ].join("\n");
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
  return Object.freeze({ filePath, connectionId, scope: GMAIL_READONLY_SCOPE });
}

export function validateGmailLoopbackRedirect(value) {
  try {
    return validateLoopbackRedirect(value);
  } catch (cause) {
    throw new GmailOAuthBootstrapError("OAuth redirect must use a 127.0.0.1 loopback callback", "invalid_redirect_uri", cause);
  }
}

async function readLimitedJson(response, secrets) {
  if (!response || typeof response !== "object" || typeof response.ok !== "boolean" || !response.headers) {
    throw new GmailOAuthBootstrapError("OAuth endpoint returned an invalid response object", "invalid_response");
  }
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const value = Number(declared);
    if (!Number.isSafeInteger(value) || value < 0) throw new GmailOAuthBootstrapError("OAuth response has invalid Content-Length", "invalid_response");
    if (value > MAX_TOKEN_RESPONSE_BYTES) throw new GmailOAuthBootstrapError("OAuth response is too large", "response_too_large");
  }
  if (!response.body) return {};

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_TOKEN_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new GmailOAuthBootstrapError("OAuth response is too large", "response_too_large");
      }
      chunks.push(value);
    }
  } catch (cause) {
    if (cause instanceof GmailOAuthBootstrapError) throw cause;
    throw new GmailOAuthBootstrapError("OAuth response was interrupted", "network_error", cause);
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return sanitize(JSON.parse(new TextDecoder().decode(bytes)), secrets);
  } catch (cause) {
    if (cause instanceof GmailOAuthBootstrapError) throw cause;
    throw new GmailOAuthBootstrapError("OAuth response is not valid JSON", "invalid_response", cause);
  }
}

function requireSafeString(value, label) {
  if (typeof value !== "string" || value.length < 8 || /\r|\n|\0/.test(value)) {
    throw new GmailOAuthBootstrapError(`${label} is missing, too short, or invalid`, "configuration_error");
  }
  return value;
}

function envQuote(value) {
  return JSON.stringify(value);
}

function sanitize(value, secrets) {
  const list = (secrets || []).filter((secret) => typeof secret === "string" && secret.length > 0);
  if (typeof value === "string") return list.reduce((output, secret) => output.split(secret).join("[REDACTED]"), value);
  if (Array.isArray(value)) return value.map((item) => sanitize(item, list));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitize(item, list)]));
  }
  return value;
}
