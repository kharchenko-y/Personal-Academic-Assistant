import assert from "node:assert/strict";
import test from "node:test";
import { runGmailReadonlyConnectivityProbe } from "../src/academic/gmail-readonly-probe.js";

const CHECKED_AT = 1_800_000_000;

test("Gmail connectivity probe proves bounded list+full-get without returning provider content", async () => {
  const calls = [];
  const client = {
    async listMessages(args) {
      calls.push({ method: "list", args });
      return {
        messages: [{ id: "provider-message-id-secret", threadId: "provider-thread-id-secret" }],
        nextPageToken: "more-exists",
      };
    },
    async getMessage(args) {
      calls.push({ method: "get", args });
      return {
        id: "provider-message-id-secret",
        threadId: "provider-thread-id-secret",
        payload: {
          headers: [
            { name: "Subject", value: "private subject" },
            { name: "From", value: "private@example.com" },
          ],
          body: { size: 12, data: "cHJpdmF0ZSBib2R5" },
        },
      };
    },
  };

  const result = await runGmailReadonlyConnectivityProbe({
    client,
    checkedAtUnix: CHECKED_AT,
    lookbackSeconds: 86_400,
  });

  assert.equal(result.state, "verified_body_read");
  assert.equal(result.listReadProven, true);
  assert.equal(result.messageGetProven, true);
  assert.equal(result.providerContentReturnedToCaller, false);
  assert.equal(result.providerContentPersisted, false);
  assert.equal(result.providerContentLogged, false);
  assert.equal(result.externalWriteAuthorized, false);
  assert.equal(result.absenceClaimAllowed, false);
  assert.equal(result.teamsAbsenceClaimAllowed, false);
  assert.equal(result.providerReturnedNextPageToken, true);
  assert.deepEqual(calls.map((call) => call.method), ["list", "get"]);
  assert.equal(calls[0].args.userId, "me");
  assert.equal(calls[0].args.maxResults, 1);
  assert.equal(calls[0].args.includeSpamTrash, false);
  assert.match(calls[0].args.q, /after:/);
  assert.match(calls[0].args.q, /before:/);
  assert.equal(calls[1].args.format, "full");

  const serialized = JSON.stringify(result);
  for (const forbidden of [
    "provider-message-id-secret",
    "provider-thread-id-secret",
    "private subject",
    "private@example.com",
    "private body",
  ]) {
    assert.equal(serialized.includes(forbidden), false);
  }
});

test("Gmail connectivity probe reports list-only proof when the bounded window is empty", async () => {
  let getCalled = false;
  const result = await runGmailReadonlyConnectivityProbe({
    client: {
      async listMessages() { return { messages: [] }; },
      async getMessage() { getCalled = true; throw new Error("must not run"); },
    },
    checkedAtUnix: CHECKED_AT,
  });

  assert.equal(result.state, "verified_list_only");
  assert.equal(result.listReadProven, true);
  assert.equal(result.messageGetProven, false);
  assert.equal(result.zeroMessagesInProbeWindow, true);
  assert.equal(result.absenceClaimAllowed, false);
  assert.equal(getCalled, false);
});

test("Gmail connectivity probe converts auth failure into privacy-minimal unavailable evidence", async () => {
  const error = Object.assign(new Error("token-is-secret"), { status: 401 });
  const result = await runGmailReadonlyConnectivityProbe({
    client: {
      async listMessages() { throw error; },
      async getMessage() { throw new Error("must not run"); },
    },
    checkedAtUnix: CHECKED_AT,
  });

  assert.equal(result.state, "unavailable");
  assert.equal(result.errorCode, "authentication_required");
  assert.equal(result.listReadProven, false);
  assert.equal(result.messageGetProven, false);
  assert.equal(JSON.stringify(result).includes("token-is-secret"), false);
});

test("Gmail connectivity probe rejects provider list overflow beyond maxResults=1", async () => {
  const result = await runGmailReadonlyConnectivityProbe({
    client: {
      async listMessages() {
        return { messages: [{ id: "one" }, { id: "two" }] };
      },
      async getMessage() { throw new Error("must not run"); },
    },
    checkedAtUnix: CHECKED_AT,
  });
  assert.equal(result.state, "degraded");
  assert.equal(result.errorCode, "malformed_provider_response");
});
