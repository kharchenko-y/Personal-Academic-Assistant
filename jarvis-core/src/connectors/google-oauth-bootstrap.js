import crypto from "node:crypto";
import fs from "node:fs";

export const GOOGLE_CALENDAR_READONLY_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_DESKTOP_CLIENT_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;

export class GoogleOAuthBootstrapError extends Error {
  constructor(message, code = "google_oauth_bootstrap_error", cause) {
    super(message, { cause });
    this.name = "GoogleOAuthBootstrapError";
    this.code = code;
  }
}

export function readGoogleDesktopClientCredentials(filePath) {
  if (!filePath || typeof filePath !== "string") {
    throw new GoogleOAuthBootstrapError("OAuth client JSON path is required", "configuration_error");
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (cause) {
    throw new GoogleOAuthBootstrapError("Could not read Google OAuth client JSON", "invalid_client_file", cause);
  }
  const client = parsed?.installed;
  if (!client || typeof client !== "object") {
    throw new GoogleOAuthBootstrapError("Google OAuth JSON must contain Desktop app credentials", "invalid_client_file");
  }
  const clientId = requireSafeString(client.client_id, "client_id");
  const clientSecret = requireSafeString(client.client_secret, "client_secret");
  const authUri = client.auth_uri || GOOGLE_AUTH_ENDPOINT;
  const tokenUri = client.token_uri || GOOGLE_TOKEN_ENDPOINT;
  const supportedAuthUris = new Set([GOOGLE_AUTH_ENDPOINT, GOOGLE_DESKTOP_CLIENT_AUTH_ENDPOINT]);
  if (!supportedAuthUris.has(authUri) || tokenUri !== GOOGLE_TOKEN_ENDPOINT) {
    throw new GoogleOAuthBootstrapError("OAuth client JSON points outside supported Google endpoints", "invalid_client_file");
  }
  return Object.freeze({ clientId, clientSecret, authUri: GOOGLE_AUTH_ENDPOINT, tokenUri });
}

export function createPkcePair() {
  const verifier = base64Url(crypto.randomBytes(48));
  const challenge = base64Url(crypto.createHash("sha256").update(verifier).digest());
  return Object.freeze({ verifier, challenge });
}

export function buildGoogleCalendarAuthorizationUrl({ clientId, redirectUri, state, codeChallenge } = {}) {
  requireSafeString(clientId, "clientId");
  validateLoopbackRedirect(redirectUri);
  requireSafeString(state, "state");
  requireSafeString(codeChallenge, "codeChallenge");
  const url = new URL(GOOGLE_AUTH_ENDPOINT);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_CALENDAR_READONLY_SCOPE);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export async function exchangeGoogleAuthorizationCode({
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
  validateLoopbackRedirect(redirectUri);
  if (typeof fetchImpl !== "function") throw new GoogleOAuthBootstrapError("fetch implementation is required", "configuration_error");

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
    throw new GoogleOAuthBootstrapError("Could not reach Google OAuth token endpoint", cause?.name === "TimeoutError" ? "timeout" : "network_error", cause);
  }

  const payload = await readLimitedJson(response, [clientSecret, code]);
  if (!response.ok) {
    const providerMessage = typeof payload?.error_description === "string"
      ? payload.error_description
      : `Google OAuth returned HTTP ${response.status}`;
    throw new GoogleOAuthBootstrapError(sanitize(providerMessage, [clientSecret, code]), "authorization_exchange_failed");
  }
  const refreshToken = payload?.refresh_token;
  const accessToken = payload?.access_token;
  if (typeof refreshToken !== "string" || refreshToken.length < 8) {
    throw new GoogleOAuthBootstrapError("Google OAuth did not return a refresh token; consent must use offline access", "missing_refresh_token");
  }
  if (typeof accessToken !== "string" || accessToken.length < 8) {
    throw new GoogleOAuthBootstrapError("Google OAuth returned no usable access token", "invalid_response");
  }
  if (payload?.token_type && String(payload.token_type).toLowerCase() !== "bearer") {
    throw new GoogleOAuthBootstrapError("Google OAuth returned an unsupported token type", "invalid_response");
  }

  const returnedScopes = typeof payload?.scope === "string"
    ? payload.scope.split(/\s+/).filter(Boolean)
    : [GOOGLE_CALENDAR_READONLY_SCOPE];
  if (!returnedScopes.includes(GOOGLE_CALENDAR_READONLY_SCOPE)) {
    throw new GoogleOAuthBootstrapError("Google OAuth response does not include calendar.readonly scope", "scope_not_granted");
  }
  const unexpectedScopes = returnedScopes.filter((scope) => scope !== GOOGLE_CALENDAR_READONLY_SCOPE);
  if (unexpectedScopes.length > 0) {
    throw new GoogleOAuthBootstrapError("Google OAuth returned scopes broader than calendar.readonly", "scope_not_read_only");
  }

  return Object.freeze({
    refreshToken,
    accessToken,
    expiresIn: Number.isFinite(Number(payload.expires_in)) ? Number(payload.expires_in) : null,
    scope: GOOGLE_CALENDAR_READONLY_SCOPE,
  });
}

export function writeGoogleCalendarEnvFile({
  filePath,
  clientId,
  clientSecret,
  refreshToken,
  connectionId = "default",
} = {}) {
  if (!filePath || typeof filePath !== "string") throw new GoogleOAuthBootstrapError("Output env path is required", "configuration_error");
  requireSafeString(clientId, "clientId");
  requireSafeString(clientSecret, "clientSecret");
  requireSafeString(refreshToken, "refreshToken");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(connectionId)) {
    throw new GoogleOAuthBootstrapError("connectionId has an invalid format", "configuration_error");
  }
  for (const value of [clientId, clientSecret, refreshToken]) {
    if (/\r|\n|\0/.test(value)) throw new GoogleOAuthBootstrapError("OAuth credentials contain unsupported control characters", "invalid_credential_value");
  }
  const content = [
    `GOOGLE_CALENDAR_CONNECTION_ID=${connectionId}`,
    `GOOGLE_OAUTH_CLIENT_ID=${envQuote(clientId)}`,
    `GOOGLE_OAUTH_CLIENT_SECRET=${envQuote(clientSecret)}`,
    `GOOGLE_CALENDAR_REFRESH_TOKEN=${envQuote(refreshToken)}`,
    "",
  ].join("\n");
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
  return Object.freeze({ filePath, connectionId, scope: GOOGLE_CALENDAR_READONLY_SCOPE });
}

export function validateLoopbackRedirect(value) {
  let url;
  try { url = new URL(value); }
  catch { throw new GoogleOAuthBootstrapError("OAuth redirect URI is invalid", "invalid_redirect_uri"); }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.pathname !== "/oauth2/callback") {
    throw new GoogleOAuthBootstrapError("OAuth redirect must use http://127.0.0.1:<port>/oauth2/callback", "invalid_redirect_uri");
  }
  return url.toString();
}

async function readLimitedJson(response, secrets) {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const value = Number(declared);
    if (!Number.isSafeInteger(value) || value < 0) throw new GoogleOAuthBootstrapError("OAuth response has invalid Content-Length", "invalid_response");
    if (value > MAX_TOKEN_RESPONSE_BYTES) throw new GoogleOAuthBootstrapError("OAuth response is too large", "response_too_large");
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
        throw new GoogleOAuthBootstrapError("OAuth response is too large", "response_too_large");
      }
      chunks.push(value);
    }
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
    if (cause instanceof GoogleOAuthBootstrapError) throw cause;
    throw new GoogleOAuthBootstrapError("OAuth response is not valid JSON", "invalid_response", cause);
  }
}

function requireSafeString(value, label) {
  if (typeof value !== "string" || value.length < 8) {
    throw new GoogleOAuthBootstrapError(`${label} is missing or too short`, "configuration_error");
  }
  return value;
}

function envQuote(value) {
  return JSON.stringify(value);
}

function base64Url(value) {
  return Buffer.from(value).toString("base64url");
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
