import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildGoogleCalendarAuthorizationUrl,
  createPkcePair,
  exchangeGoogleAuthorizationCode,
  GOOGLE_CALENDAR_READONLY_SCOPE,
  readGoogleDesktopClientCredentials,
  writeGoogleCalendarEnvFile,
} from "../src/connectors/google-oauth-bootstrap.js";

const CLIENT_ID = "desktop-client-id-123456.apps.googleusercontent.com";
const CLIENT_SECRET = "desktop-secret-123456";

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

test("reads only supported Google Desktop client credentials", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-google-oauth-"));
  try {
    const file = path.join(dir, "client.json");
    fs.writeFileSync(file, JSON.stringify({
      installed: {
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        auth_uri: "https://accounts.google.com/o/oauth2/v2/auth",
        token_uri: "https://oauth2.googleapis.com/token",
      },
    }));
    const result = readGoogleDesktopClientCredentials(file);
    assert.equal(result.clientId, CLIENT_ID);
    assert.equal(result.clientSecret, CLIENT_SECRET);

    fs.writeFileSync(file, JSON.stringify({ web: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET } }));
    assert.throws(() => readGoogleDesktopClientCredentials(file), (error) => error.code === "invalid_client_file");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("authorization URL is loopback-only, exact-read-only and PKCE protected", () => {
  const pkce = createPkcePair();
  assert.equal(pkce.verifier.length >= 43, true);
  assert.equal(pkce.challenge.length >= 43, true);
  const url = new URL(buildGoogleCalendarAuthorizationUrl({
    clientId: CLIENT_ID,
    redirectUri: "http://127.0.0.1:48123/oauth2/callback",
    state: "state-value-123456",
    codeChallenge: pkce.challenge,
  }));
  assert.equal(url.origin, "https://accounts.google.com");
  assert.equal(url.searchParams.get("scope"), GOOGLE_CALENDAR_READONLY_SCOPE);
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("prompt"), "consent");
  assert.equal(url.searchParams.has("include_granted_scopes"), false);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("redirect_uri"), "http://127.0.0.1:48123/oauth2/callback");
});

test("authorization-code exchange sends secrets only in POST body", async () => {
  let observed;
  const result = await exchangeGoogleAuthorizationCode({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    code: "authorization-code-123456",
    codeVerifier: "verifier-value-1234567890123456789012345678901234567890123",
    redirectUri: "http://127.0.0.1:48123/oauth2/callback",
    fetchImpl: async (url, options) => {
      observed = { url: String(url), options };
      return jsonResponse({
        access_token: "access-token-123456",
        refresh_token: "refresh-token-123456",
        expires_in: 3600,
        scope: GOOGLE_CALENDAR_READONLY_SCOPE,
        token_type: "Bearer",
      });
    },
  });

  assert.equal(result.refreshToken, "refresh-token-123456");
  assert.equal(result.scope, GOOGLE_CALENDAR_READONLY_SCOPE);
  assert.equal(observed.url, "https://oauth2.googleapis.com/token");
  assert.equal(observed.url.includes(CLIENT_SECRET), false);
  assert.equal(observed.options.method, "POST");
  assert.equal(observed.options.body.get("client_secret"), CLIENT_SECRET);
  assert.equal(observed.options.body.get("grant_type"), "authorization_code");
});

test("bootstrap env stores quoted refresh credentials but never persists access token", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-google-env-"));
  try {
    const file = path.join(dir, "calendar.env");
    writeGoogleCalendarEnvFile({
      filePath: file,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      refreshToken: "refresh-token-123456",
      connectionId: "personal",
    });
    const text = fs.readFileSync(file, "utf8");
    assert.equal(text.includes("GOOGLE_CALENDAR_CONNECTION_ID=personal"), true);
    assert.equal(text.includes(`GOOGLE_OAUTH_CLIENT_ID=${JSON.stringify(CLIENT_ID)}`), true);
    assert.equal(text.includes(`GOOGLE_OAUTH_CLIENT_SECRET=${JSON.stringify(CLIENT_SECRET)}`), true);
    assert.equal(text.includes(`GOOGLE_CALENDAR_REFRESH_TOKEN=${JSON.stringify("refresh-token-123456")}`), true);
    assert.equal(text.includes("GOOGLE_CALENDAR_ACCESS_TOKEN"), false);

    assert.throws(() => writeGoogleCalendarEnvFile({
      filePath: file,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      refreshToken: "refresh-token-123456",
    }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unsupported redirect hosts and missing read-only scope fail closed", async () => {
  assert.throws(() => buildGoogleCalendarAuthorizationUrl({
    clientId: CLIENT_ID,
    redirectUri: "http://localhost:48123/oauth2/callback",
    state: "state-value-123456",
    codeChallenge: "challenge-value-1234567890123456789012345678901234567890123",
  }), (error) => error.code === "invalid_redirect_uri");

  await assert.rejects(exchangeGoogleAuthorizationCode({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    code: "authorization-code-123456",
    codeVerifier: "verifier-value-1234567890123456789012345678901234567890123",
    redirectUri: "http://127.0.0.1:48123/oauth2/callback",
    fetchImpl: async () => jsonResponse({
      access_token: "access-token-123456",
      refresh_token: "refresh-token-123456",
      expires_in: 3600,
      scope: "https://www.googleapis.com/auth/calendar",
    }),
  }), (error) => error.code === "scope_not_granted");
});

test("any scope broader than calendar.readonly fails closed even when readonly is present", async () => {
  await assert.rejects(exchangeGoogleAuthorizationCode({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    code: "authorization-code-123456",
    codeVerifier: "verifier-value-1234567890123456789012345678901234567890123",
    redirectUri: "http://127.0.0.1:48123/oauth2/callback",
    fetchImpl: async () => jsonResponse({
      access_token: "access-token-123456",
      refresh_token: "refresh-token-123456",
      expires_in: 3600,
      token_type: "Bearer",
      scope: `${GOOGLE_CALENDAR_READONLY_SCOPE} https://www.googleapis.com/auth/calendar`,
    }),
  }), (error) => error.code === "scope_not_read_only");
});

test("unsupported token type fails closed", async () => {
  await assert.rejects(exchangeGoogleAuthorizationCode({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    code: "authorization-code-123456",
    codeVerifier: "verifier-value-1234567890123456789012345678901234567890123",
    redirectUri: "http://127.0.0.1:48123/oauth2/callback",
    fetchImpl: async () => jsonResponse({
      access_token: "access-token-123456",
      refresh_token: "refresh-token-123456",
      expires_in: 3600,
      token_type: "MAC",
      scope: GOOGLE_CALENDAR_READONLY_SCOPE,
    }),
  }), (error) => error.code === "invalid_response");
});
