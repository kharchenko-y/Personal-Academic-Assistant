import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readGoogleDesktopClientCredentials } from "../src/connectors/google-oauth-bootstrap.js";

const CLIENT_ID = "desktop-client-id-123456.apps.googleusercontent.com";
const CLIENT_SECRET = "desktop-secret-123456";
const TOKEN_URI = "https://oauth2.googleapis.com/token";

test("accepts Google-downloaded Desktop JSON legacy auth_uri and normalizes to v2", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-google-desktop-json-"));
  try {
    const file = path.join(dir, "client.json");
    fs.writeFileSync(file, JSON.stringify({
      installed: {
        client_id: CLIENT_ID,
        project_id: "jarvis-personal-core-test",
        auth_uri: "https://accounts.google.com/o/oauth2/auth",
        token_uri: TOKEN_URI,
        auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs",
        client_secret: CLIENT_SECRET,
        redirect_uris: ["http://localhost"],
      },
    }));

    const result = readGoogleDesktopClientCredentials(file);
    assert.equal(result.clientId, CLIENT_ID);
    assert.equal(result.clientSecret, CLIENT_SECRET);
    assert.equal(result.authUri, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(result.tokenUri, TOKEN_URI);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Desktop JSON endpoint allowlist remains fail-closed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-google-desktop-json-"));
  try {
    const file = path.join(dir, "client.json");
    fs.writeFileSync(file, JSON.stringify({
      installed: {
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        auth_uri: "https://example.com/oauth2/auth",
        token_uri: TOKEN_URI,
      },
    }));
    assert.throws(
      () => readGoogleDesktopClientCredentials(file),
      (error) => error.code === "invalid_client_file",
    );

    fs.writeFileSync(file, JSON.stringify({
      installed: {
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        auth_uri: "https://accounts.google.com/o/oauth2/auth",
        token_uri: "https://example.com/token",
      },
    }));
    assert.throws(
      () => readGoogleDesktopClientCredentials(file),
      (error) => error.code === "invalid_client_file",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
