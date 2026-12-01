const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const MAX_RETRY_DELAY_MS = 5_000;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

export class GoogleOAuthTokenError extends Error {
  constructor(message, code = "google_oauth_error", cause) {
    super(message, { cause });
    this.name = "GoogleOAuthTokenError";
    this.code = code;
  }
}

export function createGoogleOAuthAccessTokenProvider({
  accessToken = null,
  clientId = null,
  clientSecret = null,
  refreshToken = null,
  fetchImpl = globalThis.fetch,
  nowImpl = Date.now,
  timeoutMs = 20_000,
  maxRetries = 2,
  retryBaseDelayMs = 250,
  refreshSkewMs = 60_000,
  sleepImpl = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
} = {}) {
  if (accessToken) {
    validateSecret(accessToken, "Google access token");
    return async () => accessToken;
  }
  validateSecret(clientId, "Google OAuth client id");
  validateSecret(clientSecret, "Google OAuth client secret");
  validateSecret(refreshToken, "Google OAuth refresh token");
  if (typeof fetchImpl !== "function") throw new GoogleOAuthTokenError("fetch implementation is required", "configuration_error");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new GoogleOAuthTokenError("timeoutMs must be between 1 and 60000", "configuration_error");
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 4) {
    throw new GoogleOAuthTokenError("maxRetries must be between 0 and 4", "configuration_error");
  }
  if (!Number.isInteger(retryBaseDelayMs) || retryBaseDelayMs < 0 || retryBaseDelayMs > MAX_RETRY_DELAY_MS) {
    throw new GoogleOAuthTokenError("retryBaseDelayMs must be between 0 and 5000", "configuration_error");
  }
  if (!Number.isInteger(refreshSkewMs) || refreshSkewMs < 0 || refreshSkewMs > 10 * 60_000) {
    throw new GoogleOAuthTokenError("refreshSkewMs must be between 0 and 600000", "configuration_error");
  }

  let cached = null;
  let refreshInFlight = null;

  return async () => {
    const now = nowImpl();
    if (cached && now < cached.refreshAt) return cached.accessToken;
    if (refreshInFlight) return refreshInFlight;

    refreshInFlight = refreshAccessToken({
      clientId,
      clientSecret,
      refreshToken,
      cached,
      fetchImpl,
      nowImpl,
      timeoutMs,
      maxRetries,
      retryBaseDelayMs,
      refreshSkewMs,
      sleepImpl,
    }).then((next) => {
      cached = next.cached;
      return next.accessToken;
    }).finally(() => {
      refreshInFlight = null;
    });

    return refreshInFlight;
  };
}

export function createGoogleOAuthAccessTokenProviderFromEnv(env = process.env, options = {}) {
  const accessToken = env.GOOGLE_CALENDAR_ACCESS_TOKEN || null;
  if (accessToken) return createGoogleOAuthAccessTokenProvider({ accessToken, ...options });
  return createGoogleOAuthAccessTokenProvider({
    clientId: env.GOOGLE_OAUTH_CLIENT_ID || null,
    clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET || null,
    refreshToken: env.GOOGLE_CALENDAR_REFRESH_TOKEN || null,
    ...options,
  });
}

async function refreshAccessToken({
  clientId,
  clientSecret,
  refreshToken,
  cached,
  fetchImpl,
  nowImpl,
  timeoutMs,
  maxRetries,
  retryBaseDelayMs,
  refreshSkewMs,
  sleepImpl,
}) {
  const secrets = [clientSecret, refreshToken, cached?.accessToken].filter(Boolean);
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });

  let response;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      response = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
        },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      if (attempt < maxRetries) {
        await sleepImpl(retryDelay(attempt, null, retryBaseDelayMs));
        continue;
      }
      throw new GoogleOAuthTokenError(
        "Could not reach Google OAuth token endpoint",
        cause?.name === "TimeoutError" ? "timeout" : "network_error",
        cause,
      );
    }
    if (response.ok || !RETRYABLE_STATUS.has(response.status) || attempt === maxRetries) break;
    await sleepImpl(retryDelay(attempt, response.headers.get("retry-after"), retryBaseDelayMs));
  }

  const payload = await readJsonResponse(response, secrets);
  if (!response.ok) {
    const providerCode = typeof payload?.error === "string" ? payload.error : null;
    const providerMessage = typeof payload?.error_description === "string"
      ? payload.error_description
      : `Google OAuth returned HTTP ${response.status}`;
    const message = sanitize(providerMessage, secrets);
    if (providerCode === "invalid_grant" || response.status === 401) {
      throw new GoogleOAuthTokenError(message, "authentication_required");
    }
    if (providerCode === "invalid_client" || response.status === 403) {
      throw new GoogleOAuthTokenError(message, "permission_denied");
    }
    if (response.status === 429) throw new GoogleOAuthTokenError(message, "rate_limited");
    throw new GoogleOAuthTokenError(message, "token_refresh_failed");
  }

  const newAccessToken = payload?.access_token;
  const expiresIn = Number(payload?.expires_in);
  const tokenType = payload?.token_type;
  if (typeof newAccessToken !== "string" || newAccessToken.length < 8
    || !Number.isFinite(expiresIn) || expiresIn <= 0
    || (tokenType && String(tokenType).toLowerCase() !== "bearer")) {
    throw new GoogleOAuthTokenError("Google OAuth returned an invalid access token response", "invalid_response");
  }

  const now = nowImpl();
  const expiresAt = now + Math.floor(expiresIn * 1000);
  const nextCached = Object.freeze({
    accessToken: newAccessToken,
    refreshAt: Math.max(now, expiresAt - refreshSkewMs),
  });
  return Object.freeze({ accessToken: newAccessToken, cached: nextCached });
}

async function readJsonResponse(response, secrets) {
  if (!response) throw new GoogleOAuthTokenError("Google OAuth returned no response", "network_error");
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    const declared = Number(declaredLength);
    if (!Number.isSafeInteger(declared) || declared < 0) {
      throw new GoogleOAuthTokenError("Google OAuth response has an invalid Content-Length", "invalid_response");
    }
    if (declared > MAX_TOKEN_RESPONSE_BYTES) {
      throw new GoogleOAuthTokenError("Google OAuth response is too large", "response_too_large");
    }
  }
  const bytes = await readLimitedBody(response.body, MAX_TOKEN_RESPONSE_BYTES);
  const text = new TextDecoder().decode(bytes);
  if (!text) return {};
  try {
    return sanitize(JSON.parse(text), secrets);
  } catch (cause) {
    throw new GoogleOAuthTokenError("Google OAuth returned non-JSON data", "invalid_response", cause);
  }
}

async function readLimitedBody(body, maxBytes) {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new GoogleOAuthTokenError("Google OAuth response is too large", "response_too_large");
      }
      chunks.push(value);
    }
  } catch (cause) {
    if (cause instanceof GoogleOAuthTokenError) throw cause;
    throw new GoogleOAuthTokenError("Google OAuth response was interrupted", "network_error", cause);
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function validateSecret(value, label) {
  if (typeof value !== "string" || value.length < 8) {
    throw new GoogleOAuthTokenError(`${label} is required`, "authentication_required");
  }
}

function retryDelay(attempt, retryAfter, baseDelay) {
  const serverDelay = parseRetryAfter(retryAfter);
  if (serverDelay !== null) return Math.min(serverDelay, MAX_RETRY_DELAY_MS);
  return Math.min(baseDelay * (2 ** attempt), MAX_RETRY_DELAY_MS);
}

function parseRetryAfter(value, now = Date.now()) {
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, parsed - now);
}

function sanitize(value, secrets) {
  const secretList = Array.isArray(secrets) ? secrets.filter((secret) => typeof secret === "string" && secret.length > 0) : [];
  if (typeof value === "string") {
    return secretList.reduce((output, secret) => output.split(secret).join("[REDACTED]"), value);
  }
  if (Array.isArray(value)) return value.map((item) => sanitize(item, secretList));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitize(item, secretList)]));
  }
  return value;
}
