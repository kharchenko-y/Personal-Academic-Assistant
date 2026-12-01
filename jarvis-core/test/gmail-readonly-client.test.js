import assert from "node:assert/strict";
import test from "node:test";
import { GmailReadonlyClient, GmailReadonlyClientError } from "../src/connectors/gmail-readonly-client.js";

const TOKEN = "fixture-access-token-never-log";

function jsonResponse(payload, status = 200, headers = {}) {
  const text = JSON.stringify(payload);
  return new Response(text, {
    status,
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(text)),
      ...headers,
    },
  });
}

test("list/get transport uses only GET, bearer header, bounded query, and never puts token in URL", async () => {
  const calls = [];
  const client = new GmailReadonlyClient({
    accessToken: TOKEN,
    maxRetries: 0,
    fetchImpl: async (url, options) => {
      calls.push({ url: url.toString(), options });
      if (url.searchParams.has("format")) {
        return jsonResponse({
          id: "msg-1",
          threadId: "thread-1",
          internalDate: "1788531000000",
          payload: { mimeType: "text/plain", headers: [], body: { size: 0 } },
        });
      }
      return jsonResponse({ messages: [{ id: "msg-1", threadId: "thread-1" }] });
    },
  });

  const listed = await client.listMessages({
    userId: "me",
    q: "from:vu.lt after:1788000000 before:1788531601",
    maxResults: 50,
    includeSpamTrash: false,
  });
  const message = await client.getMessage({ userId: "me", id: "msg-1", format: "full" });

  assert.equal(listed.messages.length, 1);
  assert.equal(message.id, "msg-1");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    const url = new URL(call.url);
    assert.equal(url.origin, "https://gmail.googleapis.com");
    assert.equal(url.search.includes(TOKEN), false);
    assert.equal(call.options.method, "GET");
    assert.equal(call.options.body, undefined);
    assert.equal(call.options.redirect, "error");
    assert.equal(call.options.headers.authorization, `Bearer ${TOKEN}`);
  }
  assert.match(calls[0].url, /\/gmail\/v1\/users\/me\/messages\?/);
  assert.match(calls[0].url, /includeSpamTrash=false/);
  assert.match(calls[1].url, /\/gmail\/v1\/users\/me\/messages\/msg-1\?format=full/);

  assert.equal(typeof client.modifyMessage, "undefined");
  assert.equal(typeof client.sendMessage, "undefined");
  assert.equal(typeof client.trashMessage, "undefined");
  assert.equal(typeof client.getAttachment, "undefined");
});

test("transport rejects broader user, format, spam/trash, and malformed bounded arguments before fetch", async () => {
  let fetchCalls = 0;
  const client = new GmailReadonlyClient({
    accessToken: TOKEN,
    fetchImpl: async () => {
      fetchCalls += 1;
      return jsonResponse({});
    },
  });

  await assert.rejects(() => client.listMessages({ userId: "other@example.com", q: "from:vu.lt" }), (error) => error.code === "read_contract_violation");
  await assert.rejects(() => client.listMessages({ userId: "me", q: "from:vu.lt", includeSpamTrash: true }), (error) => error.code === "read_contract_violation");
  await assert.rejects(() => client.listMessages({ userId: "me", q: "" }), (error) => error.code === "configuration_error");
  await assert.rejects(() => client.getMessage({ userId: "me", id: "msg-1", format: "raw" }), (error) => error.code === "read_contract_violation");
  assert.equal(fetchCalls, 0);
});

test("rate limits and transient provider failures retry within a bounded read-only budget", async () => {
  let attempts = 0;
  const delays = [];
  const client = new GmailReadonlyClient({
    accessToken: TOKEN,
    maxRetries: 2,
    retryBaseDelayMs: 10,
    sleepImpl: async (delay) => delays.push(delay),
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) {
        return jsonResponse({ error: { errors: [{ reason: "userRateLimitExceeded" }], message: `secret ${TOKEN}` } }, 403);
      }
      if (attempts === 2) return jsonResponse({ error: { errors: [{ reason: "backendError" }] } }, 503);
      return jsonResponse({ messages: [] });
    },
  });

  const result = await client.listMessages({ userId: "me", q: "from:vu.lt", includeSpamTrash: false });
  assert.deepEqual(result, { messages: [] });
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [10, 20]);
});

test("authentication and permission failures are not retried and provider secrets never enter errors", async () => {
  for (const scenario of [
    { status: 401, reason: "authError", code: "authentication_required" },
    { status: 403, reason: "domainPolicy", code: "permission_denied" },
  ]) {
    let attempts = 0;
    const client = new GmailReadonlyClient({
      accessToken: TOKEN,
      maxRetries: 2,
      sleepImpl: async () => {},
      fetchImpl: async () => {
        attempts += 1;
        return jsonResponse({
          error: {
            errors: [{ reason: scenario.reason }],
            message: `provider leaked ${TOKEN} https://evil.example/?token=SECRET`,
          },
        }, scenario.status);
      },
    });

    await assert.rejects(() => client.listMessages({ userId: "me", q: "from:vu.lt" }), (error) => {
      assert.equal(error instanceof GmailReadonlyClientError, true);
      assert.equal(error.code, scenario.code);
      assert.equal(error.message.includes(TOKEN), false);
      assert.equal(error.message.includes("evil.example"), false);
      return true;
    });
    assert.equal(attempts, 1);
  }
});

test("oversized or malformed responses fail closed and are not retried as successful knowledge", async () => {
  let oversizedAttempts = 0;
  const oversizedClient = new GmailReadonlyClient({
    accessToken: TOKEN,
    maxRetries: 2,
    fetchImpl: async () => {
      oversizedAttempts += 1;
      return new Response("{}", {
        status: 200,
        headers: { "content-length": String((4 * 1024 * 1024) + 1) },
      });
    },
  });
  await assert.rejects(() => oversizedClient.listMessages({ userId: "me", q: "from:vu.lt" }), (error) => error.code === "response_too_large");
  assert.equal(oversizedAttempts, 1);

  const malformedClient = new GmailReadonlyClient({
    accessToken: TOKEN,
    maxRetries: 0,
    fetchImpl: async () => new Response("not-json", { status: 200 }),
  });
  await assert.rejects(() => malformedClient.listMessages({ userId: "me", q: "from:vu.lt" }), (error) => error.code === "malformed_provider_response");
});
