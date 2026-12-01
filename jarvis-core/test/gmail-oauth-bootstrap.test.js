import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  GMAIL_READONLY_SCOPE,
  buildGmailReadonlyAuthorizationUrl,
  exchangeGmailAuthorizationCode,
  writeGmailReadonlyEnvFile,
} from "../src/connectors/gmail-oauth-bootstrap.js";

const CLIENT_ID = "client-id-123456.apps.googleusercontent.com";
const CLIENT_SECRET = "client-secret-123456";
const CODE = "authorization-code-123456";
const VERIFIER = "pkce-verifier-1234567890";
const REDIRECT = "http://127.0.0.1:32123/oauth2/callback";

test("Gmail OAuth authorization URL requests only gmail.readonly with offline PKCE", () => {
  const url = new URL(buildGmailReadonlyAuthorizationUrl({
    clientId: CLIENT_ID,
    redirectUri: REDIRECT,
    state: "state-value-123456",
    codeChallenge: "challenge-value-123456",
  }));

  assert.equal(url.origin, "https://accounts.google.com");
  assert.equal(url.pathname, "/o/oauth2/v2/auth");
  assert.equal(url.searchParams.get("scope"), GMAIL_READONLY_SCOPE);
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("prompt"), "consent");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.getAll("scope").length, 1);
});

test("Gmail OAuth code exchange uses pinned token endpoint and accepts exact read-only scope", async () => {
  let request;
  const result = await exchangeGmailAuthorizationCode({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    code: CODE,
    codeVerifier: VERIFIER,
    redirectUri: REDIRECT,
    fetchImpl: async (url, options) => {
      request = { url, options };
      return jsonResponse({
        access_token: "access-token-123456",
        refresh_token: "refresh-token-123456",
        expires_in: 3600,
        token_type: "Bearer",
        scope: GMAIL_READONLY_SCOPE,
      });
    },
  });

  assert.equal(request.url, "https://oauth2.googleapis.com/token");
  assert.equal(request.options.method, "POST");
  assert.equal(request.options.redirect, "error");
  assert.equal(request.options.body.get("grant_type"), "authorization_code");
  assert.equal(request.options.body.get("client_secret"), CLIENT_SECRET);
  assert.equal(result.scope, GMAIL_READONLY_SCOPE);
  assert.equal(result.refreshToken, "refresh-token-123456");
});

test("Gmail OAuth code exchange rejects broader returned scope", async () => {
  await assert.rejects(
    exchangeGmailAuthorizationCode({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      code: CODE,
      codeVerifier: VERIFIER,
      redirectUri: REDIRECT,
      fetchImpl: async () => jsonResponse({
        access_token: "access-token-123456",
        refresh_token: "refresh-token-123456",
        expires_in: 3600,
        token_type: "Bearer",
        scope: `${GMAIL_READONLY_SCOPE} https://www.googleapis.com/auth/gmail.modify`,
      }),
    }),
    (error) => error?.code === "scope_not_read_only",
  );
});

test("Gmail OAuth code exchange redacts authorization secrets from provider errors", async () => {
  await assert.rejects(
    exchangeGmailAuthorizationCode({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      code: CODE,
      codeVerifier: VERIFIER,
      redirectUri: REDIRECT,
      fetchImpl: async () => jsonResponse({
        error: "invalid_grant",
        error_description: `bad ${CLIENT_SECRET} and ${CODE}`,
      }, 400),
    }),
    (error) => {
      assert.equal(error.code, "authorization_exchange_failed");
      assert.equal(error.message.includes(CLIENT_SECRET), false);
      assert.equal(error.message.includes(CODE), false);
      assert.match(error.message, /\[REDACTED\]/);
      return true;
    },
  );
});

test("Gmail OAuth credential file stores only isolated read-only credential keys and refuses overwrite", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-gmail-oauth-"));
  const filePath = path.join(directory, "gmail-readonly.env");
  try {
    const result = writeGmailReadonlyEnvFile({
      filePath,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      refreshToken: "refresh-token-123456",
      connectionId: "primary",
    });
    const text = fs.readFileSync(filePath, "utf8");
    assert.equal(result.scope, GMAIL_READONLY_SCOPE);
    assert.match(text, /^GMAIL_READONLY_CONNECTION_ID=primary$/m);
    assert.match(text, /^GMAIL_OAUTH_CLIENT_ID=/m);
    assert.match(text, /^GMAIL_OAUTH_CLIENT_SECRET=/m);
    assert.match(text, /^GMAIL_READONLY_REFRESH_TOKEN=/m);
    assert.equal(text.includes("ACCESS_TOKEN"), false);
    assert.equal(text.includes("CALENDAR"), false);
    assert.throws(() => writeGmailReadonlyEnvFile({
      filePath,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      refreshToken: "refresh-token-123456",
    }));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
