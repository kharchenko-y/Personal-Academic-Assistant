import assert from "node:assert/strict";
import test from "node:test";
import { GoogleCalendarClient, GoogleCalendarClientError } from "../src/connectors/google-calendar-client.js";

const TOKEN = "calendar-secret-token";

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

test("calendar list uses GET authorization header and never puts token in URL", async () => {
  const calls = [];
  const client = new GoogleCalendarClient({
    accessToken: TOKEN,
    maxRetries: 0,
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      return jsonResponse({ items: [{ id: "primary" }] });
    },
  });

  const result = await client.listCalendars();
  assert.deepEqual(result.items.map((item) => item.id), ["primary"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[0].options.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].url.includes(TOKEN), false);
  assert.equal(calls[0].url.startsWith("https://www.googleapis.com/calendar/v3/users/me/calendarList"), true);
});

test("calendar list pagination is bounded and flattened", async () => {
  let calls = 0;
  const client = new GoogleCalendarClient({
    accessToken: TOKEN,
    maxPages: 3,
    maxRetries: 0,
    fetchImpl: async (url) => {
      calls += 1;
      const parsed = new URL(url);
      if (!parsed.searchParams.get("pageToken")) {
        return jsonResponse({ items: [{ id: "a" }], nextPageToken: "next" });
      }
      return jsonResponse({ items: [{ id: "b" }] });
    },
  });

  const result = await client.listCalendars();
  assert.deepEqual(result.items.map((item) => item.id), ["a", "b"]);
  assert.equal(calls, 2);
});

test("occurrence read encodes calendar id and forces expanded deleted-aware window", async () => {
  let observedUrl;
  const client = new GoogleCalendarClient({
    accessToken: TOKEN,
    maxRetries: 0,
    fetchImpl: async (url, options) => {
      observedUrl = String(url);
      assert.equal(options.method, "GET");
      return jsonResponse({ items: [{ id: "event-1" }] });
    },
  });

  const result = await client.listOccurrences({
    calendarId: "student@example.com",
    timeMin: "2026-09-04T00:00:00Z",
    timeMax: "2026-09-18T00:00:00Z",
    singleEvents: true,
    maxResults: 100,
  });

  assert.equal(result.items.length, 1);
  const url = new URL(observedUrl);
  assert.equal(url.pathname.includes("student%40example.com"), true);
  assert.equal(url.searchParams.get("singleEvents"), "true");
  assert.equal(url.searchParams.get("showDeleted"), "true");
  assert.equal(url.searchParams.get("orderBy"), "startTime");
  assert.equal(url.searchParams.get("timeMin"), "2026-09-04T00:00:00Z");
  assert.equal(url.searchParams.get("timeMax"), "2026-09-18T00:00:00Z");
  assert.equal(url.searchParams.get("maxResults"), "100");
});

test("occurrence maxResults fails closed outside provider bounds", async () => {
  let calls = 0;
  const client = new GoogleCalendarClient({
    accessToken: TOKEN,
    fetchImpl: async () => { calls += 1; return jsonResponse({ items: [] }); },
  });

  for (const maxResults of [0, 2501, 1.5]) {
    await assert.rejects(client.listOccurrences({
      calendarId: "primary",
      timeMin: "2026-09-04T00:00:00Z",
      timeMax: "2026-09-05T00:00:00Z",
      maxResults,
    }), (error) => {
      assert.equal(error instanceof GoogleCalendarClientError, true);
      assert.equal(error.code, "invalid_argument");
      return true;
    });
  }
  assert.equal(calls, 0);
});

test("naive occurrence timestamps fail closed before network", async () => {
  let calls = 0;
  const client = new GoogleCalendarClient({
    accessToken: TOKEN,
    fetchImpl: async () => { calls += 1; return jsonResponse({ items: [] }); },
  });

  await assert.rejects(client.listOccurrences({
    calendarId: "primary",
    timeMin: "2026-09-04T10:00:00",
    timeMax: "2026-09-04T11:00:00Z",
  }), (error) => {
    assert.equal(error instanceof GoogleCalendarClientError, true);
    assert.equal(error.code, "invalid_argument");
    return true;
  });
  assert.equal(calls, 0);
});

test("provider authentication error is sanitized", async () => {
  const client = new GoogleCalendarClient({
    accessToken: TOKEN,
    maxRetries: 0,
    fetchImpl: async () => jsonResponse({ error: { message: `bad token ${TOKEN}` } }, 401),
  });

  await assert.rejects(client.listCalendars(), (error) => {
    assert.equal(error.code, "authentication_required");
    assert.equal(error.message.includes(TOKEN), false);
    assert.equal(error.message.includes("[REDACTED]"), true);
    return true;
  });
});

test("transient failures are retried but permission failures are not", async () => {
  let transientCalls = 0;
  const transient = new GoogleCalendarClient({
    accessToken: TOKEN,
    maxRetries: 1,
    retryBaseDelayMs: 0,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      transientCalls += 1;
      return transientCalls === 1 ? jsonResponse({ error: { message: "retry" } }, 503) : jsonResponse({ items: [] });
    },
  });
  await transient.listCalendars();
  assert.equal(transientCalls, 2);

  let forbiddenCalls = 0;
  const forbidden = new GoogleCalendarClient({
    accessToken: TOKEN,
    maxRetries: 2,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      forbiddenCalls += 1;
      return jsonResponse({ error: { message: "forbidden" } }, 403);
    },
  });
  await assert.rejects(forbidden.listCalendars(), (error) => error.code === "permission_denied");
  assert.equal(forbiddenCalls, 1);
});

test("declared oversized response is rejected before JSON parsing", async () => {
  const client = new GoogleCalendarClient({
    accessToken: TOKEN,
    maxRetries: 0,
    fetchImpl: async () => jsonResponse({ items: [] }, 200, { "content-length": String(5 * 1024 * 1024) }),
  });

  await assert.rejects(client.listCalendars(), (error) => {
    assert.equal(error.code, "response_too_large");
    return true;
  });
});

test("token provider is called per request and no write API is exposed", async () => {
  let tokens = 0;
  const client = new GoogleCalendarClient({
    getAccessToken: async () => {
      tokens += 1;
      return `${TOKEN}-${tokens}`;
    },
    maxRetries: 0,
    fetchImpl: async () => jsonResponse({ items: [] }),
  });

  await client.listCalendars();
  await client.listOccurrences({
    calendarId: "primary",
    timeMin: "2026-09-04T00:00:00Z",
    timeMax: "2026-09-05T00:00:00Z",
  });
  assert.equal(tokens, 2);
  assert.equal(typeof client.createEvent, "undefined");
  assert.equal(typeof client.updateEvent, "undefined");
  assert.equal(typeof client.deleteEvent, "undefined");
});

test("ambiguous fixed and dynamic credential sources are rejected before network", () => {
  let calls = 0;
  assert.throws(() => new GoogleCalendarClient({
    accessToken: TOKEN,
    getAccessToken: async () => TOKEN,
    fetchImpl: async () => { calls += 1; return jsonResponse({ items: [] }); },
  }), (error) => {
    assert.equal(error.code, "configuration_error");
    return true;
  });
  assert.equal(calls, 0);
});
