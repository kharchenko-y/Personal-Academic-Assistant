const GOOGLE_CALENDAR_ORIGIN = "https://www.googleapis.com";
const API_PREFIX = "/calendar/v3";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_RETRY_DELAY_MS = 5_000;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

export class GoogleCalendarClientError extends Error {
  constructor(message, code = "google_calendar_error", cause) {
    super(message, { cause });
    this.name = "GoogleCalendarClientError";
    this.code = code;
  }
}

export class GoogleCalendarClient {
  constructor({
    accessToken = null,
    getAccessToken = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = 20_000,
    maxRetries = 2,
    retryBaseDelayMs = 250,
    maxPages = 10,
    sleepImpl = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  } = {}) {
    if (accessToken !== null && typeof accessToken !== "string") {
      throw new GoogleCalendarClientError("Google Calendar access token must be a string", "configuration_error");
    }
    if (getAccessToken !== null && typeof getAccessToken !== "function") {
      throw new GoogleCalendarClientError("getAccessToken must be a function", "configuration_error");
    }
    if (accessToken && getAccessToken) {
      throw new GoogleCalendarClientError("Google Calendar transport requires exactly one credential source", "configuration_error");
    }
    if (!accessToken && !getAccessToken) {
      throw new GoogleCalendarClientError("Google Calendar read transport requires an access token provider", "authentication_required");
    }
    if (accessToken && accessToken.length < 8) {
      throw new GoogleCalendarClientError("Google Calendar access token is too short", "authentication_required");
    }
    if (typeof fetchImpl !== "function") throw new GoogleCalendarClientError("fetch implementation is required", "configuration_error");
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
      throw new GoogleCalendarClientError("timeoutMs must be between 1 and 60000", "configuration_error");
    }
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 4) {
      throw new GoogleCalendarClientError("maxRetries must be between 0 and 4", "configuration_error");
    }
    if (!Number.isInteger(retryBaseDelayMs) || retryBaseDelayMs < 0 || retryBaseDelayMs > MAX_RETRY_DELAY_MS) {
      throw new GoogleCalendarClientError("retryBaseDelayMs must be between 0 and 5000", "configuration_error");
    }
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 20) {
      throw new GoogleCalendarClientError("maxPages must be between 1 and 20", "configuration_error");
    }

    this.fixedAccessToken = accessToken;
    this.getAccessTokenImpl = getAccessToken;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.retryBaseDelayMs = retryBaseDelayMs;
    this.maxPages = maxPages;
    this.sleep = sleepImpl;
  }

  async listCalendars() {
    const items = [];
    let pageToken = null;
    for (let page = 0; page < this.maxPages; page += 1) {
      const params = new URLSearchParams({
        maxResults: "250",
        showHidden: "true",
        showDeleted: "true",
      });
      if (pageToken) params.set("pageToken", pageToken);
      const payload = await this.#getJson(`${API_PREFIX}/users/me/calendarList`, params);
      if (!payload || typeof payload !== "object" || !Array.isArray(payload.items)) {
        throw new GoogleCalendarClientError("Google Calendar returned an invalid calendar list", "invalid_response");
      }
      items.push(...payload.items);
      pageToken = nonEmptyString(payload.nextPageToken);
      if (!pageToken) return { items };
    }
    throw new GoogleCalendarClientError("Google Calendar list exceeded the pagination limit", "pagination_limit_exceeded");
  }

  async listOccurrences({ calendarId, timeMin, timeMax, singleEvents = true, maxResults = 2500 } = {}) {
    if (!calendarId || typeof calendarId !== "string") {
      throw new GoogleCalendarClientError("calendarId is required", "invalid_argument");
    }
    validateRfc3339(timeMin, "timeMin");
    validateRfc3339(timeMax, "timeMax");
    if (Date.parse(timeMin) >= Date.parse(timeMax)) {
      throw new GoogleCalendarClientError("timeMin must be before timeMax", "invalid_argument");
    }
    if (singleEvents !== true) {
      throw new GoogleCalendarClientError("Calendar occurrence reads require singleEvents=true", "read_contract_violation");
    }
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 2500) {
      throw new GoogleCalendarClientError("maxResults must be between 1 and 2500", "invalid_argument");
    }

    const items = [];
    let pageToken = null;
    const encodedCalendar = encodeURIComponent(calendarId);
    for (let page = 0; page < this.maxPages; page += 1) {
      const params = new URLSearchParams({
        timeMin,
        timeMax,
        singleEvents: "true",
        showDeleted: "true",
        orderBy: "startTime",
        maxResults: String(maxResults),
      });
      if (pageToken) params.set("pageToken", pageToken);
      const payload = await this.#getJson(`${API_PREFIX}/calendars/${encodedCalendar}/events`, params);
      if (!payload || typeof payload !== "object" || !Array.isArray(payload.items)) {
        throw new GoogleCalendarClientError(`Google Calendar ${calendarId} returned an invalid event list`, "invalid_response");
      }
      items.push(...payload.items);
      pageToken = nonEmptyString(payload.nextPageToken);
      if (!pageToken) return { items };
    }
    throw new GoogleCalendarClientError(`Calendar ${calendarId} exceeded the pagination limit`, "pagination_limit_exceeded");
  }

  async #getJson(pathname, params) {
    if (typeof pathname !== "string" || !pathname.startsWith(`${API_PREFIX}/`)) {
      throw new GoogleCalendarClientError("Blocked Google Calendar API path", "read_only_violation");
    }
    const url = new URL(pathname, GOOGLE_CALENDAR_ORIGIN);
    url.search = params?.toString() || "";
    if (url.origin !== GOOGLE_CALENDAR_ORIGIN || !url.pathname.startsWith(`${API_PREFIX}/`)) {
      throw new GoogleCalendarClientError("Blocked external Google Calendar URL", "read_only_violation");
    }

    let response;
    let tokenForRedaction = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const accessToken = await this.#accessToken();
      tokenForRedaction = accessToken;
      try {
        response = await this.fetch(url, {
          method: "GET",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${accessToken}`,
          },
          redirect: "error",
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (cause) {
        if (attempt < this.maxRetries) {
          await this.sleep(this.#retryDelay(attempt));
          continue;
        }
        throw new GoogleCalendarClientError(
          "Could not reach Google Calendar",
          cause?.name === "TimeoutError" ? "timeout" : "network_error",
          cause,
        );
      }
      if (response.ok || !RETRYABLE_STATUS.has(response.status) || attempt === this.maxRetries) break;
      await this.sleep(this.#retryDelay(attempt, response.headers.get("retry-after")));
    }

    const bytes = await readLimitedResponse(response, MAX_RESPONSE_BYTES);
    const text = new TextDecoder().decode(bytes);
    let payload = null;
    if (text.length > 0) {
      try {
        payload = JSON.parse(text);
      } catch (cause) {
        throw new GoogleCalendarClientError("Google Calendar returned non-JSON data", "invalid_response", cause);
      }
    }

    if (!response.ok) {
      const providerMessage = sanitize(payload?.error?.message || `Google Calendar returned HTTP ${response.status}`, tokenForRedaction);
      if (response.status === 401) throw new GoogleCalendarClientError(providerMessage, "authentication_required");
      if (response.status === 403) throw new GoogleCalendarClientError(providerMessage, "permission_denied");
      if (response.status === 404) throw new GoogleCalendarClientError(providerMessage, "not_found");
      if (response.status === 429) throw new GoogleCalendarClientError(providerMessage, "rate_limited");
      throw new GoogleCalendarClientError(providerMessage, "http_error");
    }

    return sanitize(payload, tokenForRedaction);
  }

  async #accessToken() {
    const value = this.getAccessTokenImpl ? await this.getAccessTokenImpl() : this.fixedAccessToken;
    if (typeof value !== "string" || value.length < 8) {
      throw new GoogleCalendarClientError("Google Calendar access token provider returned no usable token", "authentication_required");
    }
    return value;
  }

  #retryDelay(attempt, retryAfter = null) {
    const serverDelay = parseRetryAfter(retryAfter);
    if (serverDelay !== null) return Math.min(serverDelay, MAX_RETRY_DELAY_MS);
    return Math.min(this.retryBaseDelayMs * (2 ** attempt), MAX_RETRY_DELAY_MS);
  }
}

async function readLimitedResponse(response, maxBytes) {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    const declared = Number(declaredLength);
    if (!Number.isSafeInteger(declared) || declared < 0) {
      throw new GoogleCalendarClientError("Google Calendar response has an invalid Content-Length", "invalid_response");
    }
    if (declared > maxBytes) {
      throw new GoogleCalendarClientError("Google Calendar response is too large", "response_too_large");
    }
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new GoogleCalendarClientError("Google Calendar response is too large", "response_too_large");
      }
      chunks.push(value);
    }
  } catch (cause) {
    if (cause instanceof GoogleCalendarClientError) throw cause;
    throw new GoogleCalendarClientError("Google Calendar response was interrupted", "network_error", cause);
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

function validateRfc3339(value, name) {
  if (typeof value !== "string" || !/(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new GoogleCalendarClientError(`${name} must be RFC3339 with an explicit offset`, "invalid_argument");
  }
}

function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parseRetryAfter(value, now = Date.now()) {
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, parsed - now);
}

function sanitize(value, secret) {
  if (!secret) return structuredClone(value);
  if (typeof value === "string") return value.split(secret).join("[REDACTED]");
  if (Array.isArray(value)) return value.map((item) => sanitize(item, secret));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitize(item, secret)]));
  }
  return value;
}
