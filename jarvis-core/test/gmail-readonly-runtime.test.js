import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  hasGmailReadonlyCredentialSet,
  loadGmailReadonlyEnvFile,
  resolveGmailReadonlyConnectionId,
} from "../src/connectors/gmail-readonly-runtime.js";

test("Gmail runtime recognizes isolated refresh-token credentials", () => {
  const env = {
    GMAIL_READONLY_CONNECTION_ID: "primary",
    GMAIL_OAUTH_CLIENT_ID: "client-id-123456",
    GMAIL_OAUTH_CLIENT_SECRET: "client-secret-123456",
    GMAIL_READONLY_REFRESH_TOKEN: "refresh-token-123456",
  };
  assert.equal(hasGmailReadonlyCredentialSet(env), true);
  assert.equal(resolveGmailReadonlyConnectionId(env), "primary");
  assert.equal(hasGmailReadonlyCredentialSet({ GMAIL_OAUTH_CLIENT_ID: env.GMAIL_OAUTH_CLIENT_ID }), false);
});

test("Gmail runtime accepts a short-lived access token without refresh credentials", () => {
  assert.equal(hasGmailReadonlyCredentialSet({ GMAIL_READONLY_ACCESS_TOKEN: "access-token-123456" }), true);
});

test("Gmail credential env loader accepts exactly the bootstrap key set", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-gmail-env-"));
  const filePath = path.join(directory, "gmail.env");
  try {
    fs.writeFileSync(filePath, [
      "GMAIL_READONLY_CONNECTION_ID=primary",
      'GMAIL_OAUTH_CLIENT_ID="client-id-123456"',
      'GMAIL_OAUTH_CLIENT_SECRET="client-secret-123456"',
      'GMAIL_READONLY_REFRESH_TOKEN="refresh-token-123456"',
      "",
    ].join("\n"));
    const loaded = loadGmailReadonlyEnvFile(filePath);
    assert.deepEqual(Object.keys(loaded).sort(), [
      "GMAIL_OAUTH_CLIENT_ID",
      "GMAIL_OAUTH_CLIENT_SECRET",
      "GMAIL_READONLY_CONNECTION_ID",
      "GMAIL_READONLY_REFRESH_TOKEN",
    ]);
    assert.equal(loaded.GMAIL_READONLY_CONNECTION_ID, "primary");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Gmail credential env loader rejects unexpected keys and duplicates", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-gmail-env-reject-"));
  try {
    const unknown = path.join(directory, "unknown.env");
    fs.writeFileSync(unknown, [
      "GMAIL_READONLY_CONNECTION_ID=primary",
      "GMAIL_OAUTH_CLIENT_ID=client-id-123456",
      "GMAIL_OAUTH_CLIENT_SECRET=client-secret-123456",
      "GMAIL_READONLY_REFRESH_TOKEN=refresh-token-123456",
      "GMAIL_MODIFY_TOKEN=forbidden-token-123456",
    ].join("\n"));
    assert.throws(() => loadGmailReadonlyEnvFile(unknown), /Unsupported key/);

    const duplicate = path.join(directory, "duplicate.env");
    fs.writeFileSync(duplicate, [
      "GMAIL_READONLY_CONNECTION_ID=primary",
      "GMAIL_READONLY_CONNECTION_ID=secondary",
      "GMAIL_OAUTH_CLIENT_ID=client-id-123456",
      "GMAIL_OAUTH_CLIENT_SECRET=client-secret-123456",
      "GMAIL_READONLY_REFRESH_TOKEN=refresh-token-123456",
    ].join("\n"));
    assert.throws(() => loadGmailReadonlyEnvFile(duplicate), /Duplicate key/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
