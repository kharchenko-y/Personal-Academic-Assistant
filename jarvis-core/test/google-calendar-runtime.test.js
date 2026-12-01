import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertGoogleCalendarCredentialSet,
  googleCalendarSecretValues,
  hasGoogleCalendarCredentialSet,
  loadGoogleCalendarEnvFile,
  resolveGoogleCalendarConnectionId,
} from "../src/connectors/google-calendar-runtime.js";

test("calendar connection id defaults to a privacy-preserving local alias", () => {
  assert.equal(resolveGoogleCalendarConnectionId({}), "default");
});

test("calendar connection id accepts explicit local alias and rejects unsafe values", () => {
  assert.equal(resolveGoogleCalendarConnectionId({ GOOGLE_CALENDAR_CONNECTION_ID: "personal-1" }), "personal-1");
  assert.throws(() => resolveGoogleCalendarConnectionId({ GOOGLE_CALENDAR_CONNECTION_ID: "user@example.com" }), (error) => {
    assert.equal(error.code, "configuration_error");
    return true;
  });
});

test("calendar credential preflight accepts either fixed token or complete refresh credentials", () => {
  assert.equal(hasGoogleCalendarCredentialSet({ GOOGLE_CALENDAR_ACCESS_TOKEN: "access-token-123" }), true);
  assert.equal(hasGoogleCalendarCredentialSet({
    GOOGLE_OAUTH_CLIENT_ID: "client-id-123",
    GOOGLE_OAUTH_CLIENT_SECRET: "client-secret-123",
    GOOGLE_CALENDAR_REFRESH_TOKEN: "refresh-token-123",
  }), true);
  assert.equal(hasGoogleCalendarCredentialSet({
    GOOGLE_OAUTH_CLIENT_ID: "client-id-123",
    GOOGLE_OAUTH_CLIENT_SECRET: "client-secret-123",
  }), false);
});

test("calendar credential preflight fails before provider execution when credentials are incomplete", () => {
  assert.throws(() => assertGoogleCalendarCredentialSet({
    GOOGLE_OAUTH_CLIENT_ID: "client-id-123",
    GOOGLE_OAUTH_CLIENT_SECRET: "client-secret-123",
  }), (error) => {
    assert.equal(error.code, "configuration_error");
    assert.equal(error.message.includes("credentials are not configured"), true);
    return true;
  });
});

test("calendar logger secret list contains credentials but not public client id", () => {
  const secrets = googleCalendarSecretValues({
    GOOGLE_CALENDAR_ACCESS_TOKEN: "access-secret",
    GOOGLE_OAUTH_CLIENT_ID: "public-client-id",
    GOOGLE_OAUTH_CLIENT_SECRET: "client-secret",
    GOOGLE_CALENDAR_REFRESH_TOKEN: "refresh-secret",
  });
  assert.deepEqual(secrets, ["access-secret", "client-secret", "refresh-secret"]);
});

test("calendar credential env loader accepts only the bootstrap-owned bounded key set", () => {
  withCredentialFile([
    "GOOGLE_CALENDAR_CONNECTION_ID=study-calendar",
    'GOOGLE_OAUTH_CLIENT_ID="client-id-123"',
    'GOOGLE_OAUTH_CLIENT_SECRET="client-secret-123"',
    'GOOGLE_CALENDAR_REFRESH_TOKEN="refresh-token-123"',
    "",
  ].join("\n"), (filePath) => {
    const loaded = loadGoogleCalendarEnvFile(filePath);
    assert.deepEqual(loaded, {
      GOOGLE_CALENDAR_CONNECTION_ID: "study-calendar",
      GOOGLE_OAUTH_CLIENT_ID: "client-id-123",
      GOOGLE_OAUTH_CLIENT_SECRET: "client-secret-123",
      GOOGLE_CALENDAR_REFRESH_TOKEN: "refresh-token-123",
    });
    assert.equal(Object.isFrozen(loaded), true);
  });
});

test("calendar credential env loader rejects unknown and duplicate keys", () => {
  withCredentialFile([
    "GOOGLE_CALENDAR_CONNECTION_ID=default",
    "GOOGLE_OAUTH_CLIENT_ID=client-id-123",
    "GOOGLE_OAUTH_CLIENT_SECRET=client-secret-123",
    "GOOGLE_CALENDAR_REFRESH_TOKEN=refresh-token-123",
    "UNEXPECTED_SECRET=should-not-load",
  ].join("\n"), (filePath) => {
    assert.throws(() => loadGoogleCalendarEnvFile(filePath), (error) => {
      assert.equal(error.code, "configuration_error");
      assert.equal(error.message.includes("Unsupported key"), true);
      return true;
    });
  });

  withCredentialFile([
    "GOOGLE_CALENDAR_CONNECTION_ID=default",
    "GOOGLE_CALENDAR_CONNECTION_ID=other",
    "GOOGLE_OAUTH_CLIENT_ID=client-id-123",
    "GOOGLE_OAUTH_CLIENT_SECRET=client-secret-123",
    "GOOGLE_CALENDAR_REFRESH_TOKEN=refresh-token-123",
  ].join("\n"), (filePath) => {
    assert.throws(() => loadGoogleCalendarEnvFile(filePath), (error) => {
      assert.equal(error.code, "configuration_error");
      assert.equal(error.message.includes("Duplicate key"), true);
      return true;
    });
  });
});

test("calendar credential env loader rejects incomplete or unsafe credential values", () => {
  withCredentialFile([
    "GOOGLE_CALENDAR_CONNECTION_ID=default",
    "GOOGLE_OAUTH_CLIENT_ID=client-id-123",
    "GOOGLE_OAUTH_CLIENT_SECRET=client-secret-123",
  ].join("\n"), (filePath) => {
    assert.throws(() => loadGoogleCalendarEnvFile(filePath), (error) => {
      assert.equal(error.code, "configuration_error");
      assert.equal(error.message.includes("missing required keys"), true);
      return true;
    });
  });

  withCredentialFile([
    "GOOGLE_CALENDAR_CONNECTION_ID=default",
    "GOOGLE_OAUTH_CLIENT_ID=client-id-123",
    "GOOGLE_OAUTH_CLIENT_SECRET=client secret with spaces",
    "GOOGLE_CALENDAR_REFRESH_TOKEN=refresh-token-123",
  ].join("\n"), (filePath) => {
    assert.throws(() => loadGoogleCalendarEnvFile(filePath), (error) => {
      assert.equal(error.code, "configuration_error");
      assert.equal(error.message.includes("contains whitespace"), true);
      return true;
    });
  });
});

function withCredentialFile(content, callback) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-calendar-runtime-"));
  const filePath = path.join(directory, "google-calendar.env");
  try {
    fs.writeFileSync(filePath, content, "utf8");
    return callback(filePath);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
