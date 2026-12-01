import { classifyGmailReadError, gmailReadonlyRetryDecision } from "../academic/gmail-readonly-health.js";

const GMAIL_ORIGIN = "https://gmail.googleapis.com";
const MESSAGE_LIST_PATH = "/gmail/v1/users/me/messages";
const MESSAGE_GET_PREFIX = "/gmail/v1/users/me/messages/";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_QUERY_LENGTH = 2_048;
const MAX_PAGE_TOKEN_LENGTH = 2_048;
const MAX_MESSAGE_ID_LENGTH = 512;

export class GmailReadonlyClientError extends Error {
  constructor(message, code = "gmail_readonly_error", cause) {
    super(message, { cause });
    this.name = "GmailReadonlyClientError";
    this.code = code;
  }
}

export class GmailReadonlyClient {
  constructor({
    accessToken = null,
    getAccessToken = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = 20_000,
    maxRetries = 2,
    retryBaseDelayMs = 500,
    sleepImpl = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  } = {}) {
    if (accessToken !== null && typeof accessToken !== "string") {
      throw new GmailReadonlyClientError("Gmail access token must be a string", "configuration_error");
    }
    if (getAccessToken !== null && typeof getAccessToken !== "function") {
      throw new GmailReadonlyClientError("getAccessToken must be a function", "configuration_error");
    }
    if (accessToken && getAccessToken) {
      throw new GmailReadonlyClientError("Gmail transport requires exactly one credential source", "configuration_error");
    }
    if (!accessToken && !getAccessToken) {
      throw new GmailReadonlyClientError("Gmail read transport requires an access token provider", "authentication_required");
    }
    if (accessToken && accessToken.length < 8) {
      throw new GmailReadonlyClientError("Gmail access token is too short", "authentication_required");
    }
    if (typeof fetchImpl !== "function") throw new GmailReadonlyClientError("fetch implementation is required", "configuration_error");
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
      throw new GmailReadonlyClientError("timeoutMs must be between 1 and 60000", "configuration_error");
    }
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 4) {
      throw new GmailReadonlyClientError("maxRetries must be between 0 and 4", "configuration_error");
    }
    if (!Number.isInteger(retryBaseDelayMs) || retryBaseDelayMs < 0 || retryBaseDelayMs > 5_000) {
      throw new GmailReadonlyClientError("retryBaseDelayMs must be between 0 and 5000", "configuration_error");
    }

    this.fixedAccessToken = accessToken;
    this.getAccessTokenImpl = getAccessToken;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.retryBaseDelayMs = retryBaseDelayMs;
    this.sleep = sleepImpl;
  }

  async listMessages({
    userId = "me",
    q,
    pageToken = null,
    maxResults = 50,
    includeSpamTrash = false,
  } = {}) {
    requireMe(userId);
    if (typeof q !== "string" || q.trim().length === 0 || q.length > MAX_QUERY_LENGTH) {
      throw new GmailReadonlyClientError("Bounded Gmail query is required", "configuration_error");
    }
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 500) {
      throw new GmailReadonlyClientError("maxResults must be between 1 and 500", "configuration_error");
    }
    if (includeSpamTrash !== false) {
      throw new GmailReadonlyClientError("Gmail academic polling excludes spam and trash", "read_contract_violation");
    }
    if (pageToken !== null && (typeof pageToken !== "string" || pageToken.length === 0 || pageToken.length > MAX_PAGE_TOKEN_LENGTH)) {
      throw new GmailReadonlyClientError("Gmail pageToken is invalid", "configuration_error");
    }

    const params = new URLSearchParams({
      q,
      maxResults: String(maxResults),
      includeSpamTrash: "false",
    });
    if (pageToken) params.set("pageToken", pageToken);
    return this.#getJson(MESSAGE_LIST_PATH, params);
  }

  async getMessage({ userId = "me", id, format = "full" } = {}) {
    requireMe(userId);
    if (typeof id !== "string" || id.trim().length === 0 || id.length > MAX_MESSAGE_ID_LENGTH) {
      throw new GmailReadonlyClientError("Gmail message id is invalid", "configuration_error");
    }
    if (format !== "full") {
      throw new GmailReadonlyClientError("Gmail body acquisition requires format=full", "read_contract_violation");
    }
    const encodedId = encodeURIComponent(id);
    const params = new URLSearchParams({ format: "full" });
    return this.#getJson(`${MESSAGE_GET_PREFIX}${encodedId}`, params);
  }

  async #getJson(pathname, params) {
    if (!isAllowedReadPath(pathname)) {
      throw new GmailReadonlyClientError("Blocked Gmail API path", "read_contract_violation");
    }
    const url = new URL(pathname, GMAIL_ORIGIN);
    url.search = params?.toString() || "";
    if (url.origin !== GMAIL_ORIGIN || !isAllowedReadPath(url.pathname)) {
      throw new GmailReadonlyClientError("Blocked external Gmail URL", "read_contract_violation");
    }

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const accessToken = await this.#accessToken();
      let response;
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
        const code = cause?.name === "TimeoutError" || cause?.name === "AbortError" ? "network_error" : "network_error";
        const decision = gmailReadonlyRetryDecision({
          errorCode: code,
          attempt,
          maxRetries: this.maxRetries,
          baseDelayMs: this.retryBaseDelayMs,
        });
        if (decision.retry) {
          await this.sleep(decision.delayMs);
          continue;
        }
        throw new GmailReadonlyClientError("Could not reach Gmail", code, cause);
      }

      const payload = await readJsonResponse(response);
      if (response.ok) return payload;

      const code = classifyGmailHttpFailure(response.status, payload);
      const decision = gmailReadonlyRetryDecision({
        errorCode: code,
        attempt,
        maxRetries: this.maxRetries,
        baseDelayMs: this.retryBaseDelayMs,
      });
      if (decision.retry) {
        await this.sleep(decision.delayMs);
        continue;
      }
      throw new GmailReadonlyClientError(safeProviderErrorMessage(code), code);
    }

    throw new GmailReadonlyClientError("Gmail retry budget exhausted", "transient_provider_error");
  }

  async #accessToken() {
    const value = this.getAccessTokenImpl ? await this.getAccessTokenImpl() : this.fixedAccessToken;
    if (typeof value !== "string" || value.length < 8) {
      throw new GmailReadonlyClientError("Gmail access token provider returned no usable token", "authentication_required");
    }
    return value;
  }
}

async function readJsonResponse(response) {
  if (!response || typeof response !== "object" || typeof response.ok !== "boolean" || !response.headers) {
    throw new GmailReadonlyClientError("Gmail transport returned an invalid response object", "malformed_provider_response");
  }
  const bytes = await readLimitedResponse(response, MAX_RESPONSE_BYTES);
  if (bytes.byteLength === 0) return {};
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(bytes));
  } catch (cause) {
    throw new GmailReadonlyClientError("Gmail returned non-JSON data", "malformed_provider_response", cause);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new GmailReadonlyClientError("Gmail returned an invalid JSON object", "malformed_provider_response");
  }
  return payload;
}

async function readLimitedResponse(response, maxBytes) {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    const declared = Number(declaredLength);
    if (!Number.isSafeInteger(declared) || declared < 0) {
      throw new GmailReadonlyClientError("Gmail response has invalid Content-Length", "malformed_provider_response");
    }
    if (declared > maxBytes) {
      throw new GmailReadonlyClientError("Gmail response is too large", "response_too_large");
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
        throw new GmailReadonlyClientError("Gmail response is too large", "response_too_large");
      }
      chunks.push(value);
    }
  } catch (cause) {
    if (cause instanceof GmailReadonlyClientError) throw cause;
    throw new GmailReadonlyClientError("Gmail response was interrupted", "network_error", cause);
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

function classifyGmailHttpFailure(status, payload) {
  const reason = payload?.error?.errors?.[0]?.reason;
  return classifyGmailReadError({
    status,
    reason: typeof reason === "string" ? reason : null,
  });
}

function safeProviderErrorMessage(code) {
  if (code === "authentication_required") return "Gmail authentication is required";
  if (code === "permission_denied") return "Gmail permission was denied";
  if (code === "rate_limited") return "Gmail rate limit was reached";
  if (code === "transient_provider_error") return "Gmail reported a transient provider failure";
  if (code === "network_error") return "Gmail network request failed";
  return "Gmail read request failed";
}

function isAllowedReadPath(pathname) {
  return pathname === MESSAGE_LIST_PATH || (pathname.startsWith(MESSAGE_GET_PREFIX) && pathname.length > MESSAGE_GET_PREFIX.length);
}

function requireMe(userId) {
  if (userId !== "me") {
    throw new GmailReadonlyClientError("Gmail read transport is bound to the authenticated user", "read_contract_violation");
  }
}
