import assert from "node:assert/strict";
import test from "node:test";
import {
  createGoogleOAuthAccessTokenProvider,
  createGoogleOAuthAccessTokenProviderFromEnv,
  GoogleOAuthTokenError,
} from "../src/connectors/google-oauth-token-provider.js";

const CLIENT_ID = "client-id-123456";
const CLIENT_SECRET = "client-secret-123456";
const REFRESH_TOKEN = "refresh-token-123456";

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

test("fixed access token provider performs no network request", async () => {
  let calls = 0;
  const provider = createGoogleOAuthAccessTokenProvider({
    accessToken: "fixed-access-token",
    fetchImpl: async () => { calls += 1; throw new Error("must not call"); },
  });

  assert.equal(await provider(), "fixed-access-token");
  assert.equal(await provider(), "fixed-access-token");
  assert.equal(calls, 0);
});

test("refresh flow sends credentials only in POST body and caches access token in memory", async () => {
  let calls = 0;
  let observed;
  let now = 1_000_000;
  const provider = createGoogleOAuthAccessTokenProvider({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    refreshToken: REFRESH_TOKEN,
    nowImpl: () => now,
    maxRetries: 0,
    fetchImpl: async (url, options) => {
      calls += 1;
      observed = { url: String(url), options };
      return jsonResponse({
        access_token: "fresh-access-token-123",
        expires_in: 3600,
        token_type: "Bearer",
      });
    },
  });

  assert.equal(await provider(), "fresh-access-token-123");
  now += 60_000;
  assert.equal(await provider(), "fresh-access-token-123");
  assert.equal(calls, 1);
  assert.equal(observed.url, "https://oauth2.googleapis.com/token");
  assert.equal(observed.url.includes(CLIENT_SECRET), false);
  assert.equal(observed.url.includes(REFRESH_TOKEN), false);
  const body = observed.options.body;
  assert.equal(body.get("client_id"), CLIENT_ID);
  assert.equal(body.get("client_secret"), CLIENT_SECRET);
  assert.equal(body.get("refresh_token"), REFRESH_TOKEN);
  assert.equal(body.get("grant_type"), "refresh_token");
});

test("concurrent token requests share one in-flight refresh exchange", async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const provider = createGoogleOAuthAccessTokenProvider({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    refreshToken: REFRESH_TOKEN,
    maxRetries: 0,
    fetchImpl: async () => {
      calls += 1;
      await gate;
      return jsonResponse({ access_token: "single-flight-access-token", expires_in: 3600, token_type: "Bearer" });
    },
  });

  const first = provider();
  const second = provider();
  const third = provider();
  await Promise.resolve();
  assert.equal(calls, 1);
  release();
  assert.deepEqual(await Promise.all([first, second, third]), [
    "single-flight-access-token",
    "single-flight-access-token",
    "single-flight-access-token",
  ]);
  assert.equal(calls, 1);
});

test("failed in-flight refresh clears the single-flight lock so a later request can recover", async () => {
  let calls = 0;
  const provider = createGoogleOAuthAccessTokenProvider({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    refreshToken: REFRESH_TOKEN,
    maxRetries: 0,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({ error: "temporarily_unavailable" }, 503);
      return jsonResponse({ access_token: "recovered-after-failure", expires_in: 3600, token_type: "Bearer" });
    },
  });

  const pair = await Promise.allSettled([provider(), provider()]);
  assert.equal(calls, 1);
  assert.equal(pair.every((item) => item.status === "rejected"), true);
  assert.equal(pair[0].reason.code, "token_refresh_failed");
  assert.equal(await provider(), "recovered-after-failure");
  assert.equal(calls, 2);
});

test("cached token is refreshed near expiry", async () => {
  let calls = 0;
  let now = 1_000_000;
  const provider = createGoogleOAuthAccessTokenProvider({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    refreshToken: REFRESH_TOKEN,
    nowImpl: () => now,
    maxRetries: 0,
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ access_token: `access-token-${calls}-long`, expires_in: 120, token_type: "Bearer" });
    },
  });

  assert.equal(await provider(), "access-token-1-long");
  now += 30_000;
  assert.equal(await provider(), "access-token-1-long");
  now += 31_000;
  assert.equal(await provider(), "access-token-2-long");
  assert.equal(calls, 2);
});

test("invalid grant is authentication_required and secrets are never exposed", async () => {
  const provider = createGoogleOAuthAccessTokenProvider({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    refreshToken: REFRESH_TOKEN,
    maxRetries: 0,
    fetchImpl: async () => jsonResponse({
      error: "invalid_grant",
      error_description: `refresh rejected: ${REFRESH_TOKEN} ${CLIENT_SECRET}`,
    }, 400),
  });

  await assert.rejects(provider(), (error) => {
    assert.equal(error instanceof GoogleOAuthTokenError, true);
    assert.equal(error.code, "authentication_required");
    assert.equal(error.message.includes(REFRESH_TOKEN), false);
    assert.equal(error.message.includes(CLIENT_SECRET), false);
    assert.equal(error.message.includes("[REDACTED]"), true);
    return true;
  });
});

test("transient token endpoint failure is retried", async () => {
  let calls = 0;
  const provider = createGoogleOAuthAccessTokenProvider({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    refreshToken: REFRESH_TOKEN,
    maxRetries: 1,
    retryBaseDelayMs: 0,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({ error: "temporarily_unavailable" }, 503);
      return jsonResponse({ access_token: "recovered-access-token", expires_in: 3600, token_type: "Bearer" });
    },
  });

  assert.equal(await provider(), "recovered-access-token");
  assert.equal(calls, 2);
});

test("environment factory prefers explicit short-lived access token", async () => {
  const provider = createGoogleOAuthAccessTokenProviderFromEnv({
    GOOGLE_CALENDAR_ACCESS_TOKEN: "env-access-token",
    GOOGLE_OAUTH_CLIENT_ID: CLIENT_ID,
    GOOGLE_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
    GOOGLE_CALENDAR_REFRESH_TOKEN: REFRESH_TOKEN,
  });
  assert.equal(await provider(), "env-access-token");
});

test("missing credential set fails closed", () => {
  assert.throws(() => createGoogleOAuthAccessTokenProviderFromEnv({}), (error) => {
    assert.equal(error.code, "authentication_required");
    return true;
  });
});
