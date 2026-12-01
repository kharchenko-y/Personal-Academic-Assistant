import assert from "node:assert/strict";
import test from "node:test";

import {
  combineProviderHttpTelemetry,
  createProviderHttpTelemetry,
} from "../src/academic/provider-operation-telemetry.js";

test("provider telemetry counts HTTP attempts without recording request material", async () => {
  const calls = [];
  const telemetry = createProviderHttpTelemetry({
    provider: "gmail",
    maxAttempts: 10,
    fetchImpl: async (input, init) => {
      calls.push({ input, init });
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  await telemetry.fetchImpl("https://provider.invalid/private?token=SECRET");
  await telemetry.fetchImpl("https://provider.invalid/private", {
    method: "POST",
    headers: { authorization: "Bearer SECRET" },
    body: "SECRET_BODY",
  });
  await telemetry.fetchImpl(new Request("https://provider.invalid/private", { method: "DELETE" }));

  const snapshot = telemetry.snapshot();
  assert.equal(snapshot.httpAttempts, 3);
  assert.deepEqual(snapshot.methods, { GET: 1, POST: 1, OTHER: 1 });
  assert.equal(snapshot.urlsRecorded, false);
  assert.equal(snapshot.headersRecorded, false);
  assert.equal(snapshot.bodiesRecorded, false);
  assert.equal(snapshot.credentialsRecorded, false);
  assert.equal(snapshot.providerContentRecorded, false);

  const serialized = JSON.stringify(snapshot);
  for (const forbidden of ["provider.invalid", "SECRET", "Bearer", "SECRET_BODY"]) {
    assert.equal(serialized.includes(forbidden), false);
  }
  assert.equal(calls.length, 3);
});

test("provider telemetry enforces its attempt ceiling before another provider request", async () => {
  let underlyingCalls = 0;
  const telemetry = createProviderHttpTelemetry({
    provider: "moodle",
    maxAttempts: 2,
    fetchImpl: async () => {
      underlyingCalls += 1;
      return new Response("{}", { status: 200 });
    },
  });

  await telemetry.fetchImpl("https://example.invalid/one");
  await telemetry.fetchImpl("https://example.invalid/two");
  await assert.rejects(
    telemetry.fetchImpl("https://example.invalid/three"),
    { code: "provider_http_attempt_limit_reached" },
  );
  assert.equal(underlyingCalls, 2);
  assert.equal(telemetry.snapshot().httpAttempts, 2);
  assert.equal(telemetry.snapshot().limitReached, true);
});

test("combined telemetry exposes bounded provider and OAuth attempt totals only", async () => {
  const provider = createProviderHttpTelemetry({
    provider: "calendar",
    fetchImpl: async () => new Response("{}", { status: 200 }),
  });
  const oauth = createProviderHttpTelemetry({
    provider: "calendar_oauth",
    fetchImpl: async () => new Response("{}", { status: 200 }),
  });

  await provider.fetchImpl("https://calendar.invalid/a");
  await provider.fetchImpl("https://calendar.invalid/b");
  await oauth.fetchImpl("https://oauth.invalid/token", { method: "POST" });

  const combined = combineProviderHttpTelemetry({
    provider: "calendar",
    providerHttp: provider,
    oauthHttp: oauth,
  });
  assert.deepEqual(combined, {
    version: "provider-operation-telemetry-v1",
    provider: "calendar",
    providerHttpAttempts: 2,
    oauthHttpAttempts: 1,
    totalHttpAttempts: 3,
    providerHttpLimitReached: false,
    oauthHttpLimitReached: false,
    urlsRecorded: false,
    headersRecorded: false,
    bodiesRecorded: false,
    credentialsRecorded: false,
    providerContentRecorded: false,
  });
});


test("combiner rejects provider relabeling and mismatched OAuth provenance", () => {
  const calendar = createProviderHttpTelemetry({
    provider: "calendar",
    fetchImpl: async () => new Response("{}", { status: 200 }),
  });
  const gmailOauth = createProviderHttpTelemetry({
    provider: "gmail_oauth",
    fetchImpl: async () => new Response("{}", { status: 200 }),
  });

  assert.throws(
    () => combineProviderHttpTelemetry({
      provider: "moodle",
      providerHttp: calendar,
    }),
    { code: "invalid_provider_telemetry_snapshot" },
  );
  assert.throws(
    () => combineProviderHttpTelemetry({
      provider: "calendar",
      providerHttp: calendar,
      oauthHttp: gmailOauth,
    }),
    { code: "invalid_provider_telemetry_snapshot" },
  );
});

test("combiner rejects forged structural telemetry even when numeric fields look plausible", () => {
  const forged = Object.freeze({
    version: "provider-operation-telemetry-v1",
    provider: "moodle",
    httpAttempts: 1,
    methods: Object.freeze({ GET: 1, POST: 0, OTHER: 0 }),
    maxAttempts: 1,
    limitReached: true,
    urlsRecorded: false,
    headersRecorded: false,
    bodiesRecorded: false,
    credentialsRecorded: false,
    providerContentRecorded: false,
  });

  assert.throws(
    () => combineProviderHttpTelemetry({
      provider: "moodle",
      providerHttp: forged,
    }),
    { code: "invalid_provider_telemetry_instance" },
  );
});

test("telemetry snapshot invariants remain internally consistent at the exact ceiling", async () => {
  const telemetry = createProviderHttpTelemetry({
    provider: "moodle",
    maxAttempts: 1,
    fetchImpl: async () => new Response("{}", { status: 200 }),
  });
  assert.equal(telemetry.snapshot().limitReached, false);
  await telemetry.fetchImpl("https://example.invalid/one");
  const snapshot = telemetry.snapshot();
  assert.equal(snapshot.httpAttempts, 1);
  assert.equal(snapshot.maxAttempts, 1);
  assert.equal(snapshot.limitReached, true);
  assert.equal(snapshot.httpAttempts <= snapshot.maxAttempts, true);
});
