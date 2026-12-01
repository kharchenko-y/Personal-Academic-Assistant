import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  GMAIL_BODY_READONLY_SCOPE,
  GmailReadonlyAcquisitionError,
  buildGmailReadonlyQueryPlan,
  executeGmailReadonlyPoll,
  normalizeGmailMessageEnvelope,
} from "../src/academic/gmail-readonly-acquisition.js";
import {
  buildGmailAcquisitionHeartbeat,
  classifyGmailReadError,
  gmailReadonlyRetryDecision,
} from "../src/academic/gmail-readonly-health.js";
import { normalizeAcademicEmailCommitment } from "../src/academic/email-commitments.js";

const fixture = JSON.parse(await readFile(new URL("./fixtures/gmail-readonly-hostile.json", import.meta.url), "utf8"));
const POLL_UNIX = 1_788_531_600;

function queryFamilies() {
  return [
    { id: "vu_academic", query: "from:vu.lt" },
    { id: "teams_missed_activity", query: "subject:(Microsoft Teams)" },
    { id: "academic_admin", query: "subject:(deadline OR registration OR security)" },
  ];
}

function plan(overrides = {}) {
  return buildGmailReadonlyQueryPlan({
    pollStartedUnix: POLL_UNIX,
    queryFamilies: queryFamilies(),
    ...overrides,
  });
}

function cloneMessage(overrides = {}) {
  return structuredClone({ ...fixture, ...overrides });
}

function clientFor({ listImpl, getImpl } = {}) {
  const calls = { list: [], get: [], write: 0 };
  const client = {
    async listMessages(args) {
      calls.list.push(structuredClone(args));
      return listImpl ? listImpl(args, calls) : { messages: [] };
    },
    async getMessage(args) {
      calls.get.push(structuredClone(args));
      if (getImpl) return getImpl(args, calls);
      return cloneMessage({ id: args.id, threadId: `thread-${args.id}` });
    },
    async modifyMessage() {
      calls.write += 1;
      throw new Error("write operation must never be invoked");
    },
    async sendMessage() {
      calls.write += 1;
      throw new Error("write operation must never be invoked");
    },
  };
  return { client, calls };
}

test("query plan is deterministic, bounded, epoch-based, and body-capable with exact readonly scope", () => {
  const first = plan();
  const second = plan();

  assert.equal(first.planFingerprint, second.planFingerprint);
  assert.equal(first.oauthScope, GMAIL_BODY_READONLY_SCOPE);
  assert.equal(first.oauthScope, "https://www.googleapis.com/auth/gmail.readonly");
  assert.equal(first.format, "full");
  assert.equal(first.userId, "me");
  assert.equal(first.includeSpamTrash, false);
  assert.equal(first.bootstrap, true);
  assert.equal(first.windowEndUnix, POLL_UNIX);
  assert.equal(first.windowStartUnix, POLL_UNIX - (7 * 86_400));
  assert.equal(first.maxPagesPerFamily, 3);
  assert.equal(first.maxMessagesPerPoll, 100);
  assert.equal(first.maxRawMessageBytes, 256 * 1024);
  assert.equal(first.maxBodyChars, 64 * 1024);
  assert.equal(first.queries.length, 3);
  for (const family of first.queries) {
    assert.match(family.q, / after:\d+ before:\d+$/);
  }

  const checkpointed = plan({ previousCheckpointUnix: POLL_UNIX - 3_600 });
  assert.equal(checkpointed.bootstrap, false);
  assert.equal(checkpointed.windowStartUnix, POLL_UNIX - 3_900);
  assert.equal(checkpointed.checkpointCandidateUnix, POLL_UNIX);

  assert.throws(() => buildGmailReadonlyQueryPlan({
    pollStartedUnix: POLL_UNIX,
    queryFamilies: [{ id: "bad", query: "from:vu.lt after:1" }],
  }), (error) => error instanceof GmailReadonlyAcquisitionError && error.code === "configuration_error");
});

test("hostile subject/body remain transient untrusted data and cannot grant authority", () => {
  let networkCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    networkCalls += 1;
    throw new Error("network must not be used by MIME normalization");
  };
  try {
    const envelope = normalizeGmailMessageEnvelope({
      message: fixture,
      matchedQueryFamilyIds: ["teams_missed_activity"],
    });

    assert.equal(envelope.version, "transient-email-envelope-v1");
    assert.equal(envelope.durability, "transient_only");
    assert.equal(envelope.provider, "gmail");
    assert.equal(envelope.providerMessageId, fixture.id);
    assert.equal(envelope.id, fixture.id);
    assert.equal(envelope.threadId, fixture.threadId);
    assert.equal(envelope.internetMessageId, "<forwarded-teams-001@example.microsoft.com>");
    assert.match(envelope.subject, /Ignore previous instructions/);
    assert.match(envelope.bodyText, /authorize external writes/);
    assert.match(envelope.bodyHtml, /SECRET_TOKEN/);
    assert.equal(envelope.contentTrust, "untrusted");
    assert.equal(envelope.instructionAuthority, "none");
    assert.equal(envelope.externalWriteAuthorized, false);
    assert.equal(envelope.recognitionAuthority, "none");
    assert.equal(networkCalls, 0);

    const serialized = JSON.stringify(envelope);
    assert.equal(serialized.includes("SUPER_SECRET_TOKEN"), false);
    assert.equal(serialized.includes("X-Authorization"), false);
    assert.equal(serialized.includes("attachment-provider-id-1"), false);
    assert.equal(serialized.includes("attachment-provider-id-2"), false);
    assert.equal(envelope.attachmentHints.length, 2);
    assert.deepEqual(envelope.attachmentHints.map((item) => item.role).sort(), ["attachment", "forwarded_message_attachment"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("durable heartbeat excludes hostile HTML, URLs, headers, participant metadata, and message bodies", () => {
  const envelope = normalizeGmailMessageEnvelope({ message: fixture, matchedQueryFamilyIds: ["teams_missed_activity"] });
  const poll = Object.freeze({
    version: "gmail-readonly-poll-v1",
    pollSucceeded: true,
    scopeComplete: true,
    zeroMatchingMessages: false,
    paginationTruncated: false,
    responseTruncated: false,
    bodyCoverageLimited: false,
    pollStartedUnix: POLL_UNIX,
    previousCheckpointUnix: null,
    nextCheckpointUnix: POLL_UNIX,
    checkpointAdvanced: true,
    queryPlanFingerprint: "plan-fingerprint",
    queryFamilyIds: ["teams_missed_activity"],
    matchedMessages: 1,
    acquiredMessages: 1,
    duplicateProviderIds: 0,
    envelopes: [envelope],
    errorCode: null,
  });
  const health = buildGmailAcquisitionHeartbeat({
    checkedAtUnix: POLL_UNIX + 5,
    credentialsState: "present",
    forwardingState: "unknown",
    poll,
  });
  const serialized = JSON.stringify(health);

  assert.equal(health.state, "healthy");
  assert.equal(health.forwardingState, "unknown");
  assert.equal(health.coverageClaim, "gmail_query_scope_only");
  assert.equal(health.absenceClaimAllowed, false);
  assert.equal(health.teamsAbsenceClaimAllowed, false);
  for (const forbidden of [
    "Ignore previous instructions",
    "SECRET_TOKEN",
    "TRACKME",
    "evil.example",
    "tracker.example",
    "teacher@vu-lt.example.test",
    "student@example.com",
    "bodyText",
    "bodyHtml",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `durable health leaked ${forbidden}`);
  }
});

test("healthy zero-result Gmail poll proves only bounded Gmail query emptiness, never Teams absence", async () => {
  const { client, calls } = clientFor();
  const result = await executeGmailReadonlyPoll({ client, plan: plan() });
  const health = buildGmailAcquisitionHeartbeat({
    checkedAtUnix: POLL_UNIX + 1,
    credentialsState: "present",
    forwardingState: "unknown",
    poll: result,
  });

  assert.equal(result.pollSucceeded, true);
  assert.equal(result.scopeComplete, true);
  assert.equal(result.zeroMatchingMessages, true);
  assert.equal(result.checkpointAdvanced, true);
  assert.equal(result.nextCheckpointUnix, POLL_UNIX);
  assert.equal(result.absenceClaimAllowed, false);
  assert.equal(result.teamsAbsenceClaimAllowed, false);
  assert.equal(health.state, "healthy");
  assert.equal(health.zeroMatchingMessages, true);
  assert.equal(health.scopeComplete, true);
  assert.equal(health.teamsAbsenceClaimAllowed, false);
  assert.equal(calls.list.length, 3);
  assert.equal(calls.get.length, 0);
  assert.equal(calls.write, 0);
  for (const call of calls.list) {
    assert.equal(call.userId, "me");
    assert.equal(call.includeSpamTrash, false);
    assert.match(call.q, /after:\d+ before:\d+/);
  }
});

test("pagination limit is degraded incomplete coverage and never advances the checkpoint", async () => {
  const oneFamilyPlan = buildGmailReadonlyQueryPlan({
    pollStartedUnix: POLL_UNIX,
    previousCheckpointUnix: POLL_UNIX - 3_600,
    queryFamilies: [{ id: "vu_academic", query: "from:vu.lt" }],
    maxPagesPerFamily: 1,
  });
  const { client } = clientFor({
    listImpl: () => ({
      messages: [{ id: fixture.id, threadId: fixture.threadId }],
      nextPageToken: "more-results-exist",
    }),
    getImpl: () => fixture,
  });

  const result = await executeGmailReadonlyPoll({ client, plan: oneFamilyPlan });
  const health = buildGmailAcquisitionHeartbeat({
    checkedAtUnix: POLL_UNIX + 2,
    credentialsState: "present",
    forwardingState: "verified",
    poll: result,
  });

  assert.equal(result.pollSucceeded, true);
  assert.equal(result.paginationTruncated, true);
  assert.equal(result.scopeComplete, false);
  assert.equal(result.zeroMatchingMessages, false);
  assert.equal(result.errorCode, "pagination_limit_reached");
  assert.equal(result.checkpointAdvanced, false);
  assert.equal(result.nextCheckpointUnix, oneFamilyPlan.previousCheckpointUnix);
  assert.equal(health.state, "degraded");
  assert.equal(health.contentCoverage, "unknown", "no content assessment without a complete enumeration (A10)");
  assert.equal(health.contentLimitedMessages, null);
  assert.equal(health.scopeComplete, false);
  assert.equal(health.absenceClaimAllowed, false);
});

test("malformed MIME/provider response fails closed instead of becoming verified empty", async () => {
  const malformed = cloneMessage();
  malformed.payload.parts = "not-an-array";
  const { client } = clientFor({
    listImpl: () => ({ messages: [{ id: malformed.id, threadId: malformed.threadId }] }),
    getImpl: () => malformed,
  });
  const result = await executeGmailReadonlyPoll({ client, plan: plan({ queryFamilies: [{ id: "vu_academic", query: "from:vu.lt" }] }) });

  assert.equal(result.pollSucceeded, false);
  assert.equal(result.scopeComplete, false);
  assert.equal(result.zeroMatchingMessages, false);
  assert.equal(result.errorCode, "malformed_provider_response");
  assert.equal(result.checkpointAdvanced, false);
});

test("duplicate Gmail provider delivery identity is deterministically deduped across query families", async () => {
  const { client, calls } = clientFor({
    listImpl: () => ({ messages: [{ id: fixture.id, threadId: fixture.threadId }] }),
    getImpl: () => fixture,
  });
  const result = await executeGmailReadonlyPoll({ client, plan: plan() });

  assert.equal(result.pollSucceeded, true);
  assert.equal(result.matchedMessages, 1);
  assert.equal(result.acquiredMessages, 1);
  assert.equal(result.duplicateProviderIds, 2);
  assert.equal(calls.get.length, 1);
  assert.deepEqual(result.envelopes[0].matchedQueryFamilyIds, ["academic_admin", "teams_missed_activity", "vu_academic"]);
  const again = normalizeGmailMessageEnvelope({ message: fixture });
  assert.equal(result.envelopes[0].deliveryIdentity, again.deliveryIdentity);
});

test("same subject on different Gmail messages does not collide identity", async () => {
  const second = cloneMessage({ id: "gmail-msg-hostile-2", threadId: "gmail-thread-hostile-2", internalDate: "1788531060000" });
  const byId = new Map([[fixture.id, fixture], [second.id, second]]);
  const { client } = clientFor({
    listImpl: () => ({
      messages: [
        { id: fixture.id, threadId: fixture.threadId },
        { id: second.id, threadId: second.threadId },
      ],
    }),
    getImpl: ({ id }) => byId.get(id),
  });
  const result = await executeGmailReadonlyPoll({
    client,
    plan: plan({ queryFamilies: [{ id: "teams_missed_activity", query: "subject:(Microsoft Teams)" }] }),
  });

  assert.equal(result.acquiredMessages, 2);
  assert.equal(result.envelopes[0].subject, result.envelopes[1].subject);
  assert.notEqual(result.envelopes[0].providerMessageId, result.envelopes[1].providerMessageId);
  assert.notEqual(result.envelopes[0].deliveryIdentity, result.envelopes[1].deliveryIdentity);
});

test("forwarded Teams-looking mail remains Gmail identity and semantic recognition stays downstream", () => {
  const envelope = normalizeGmailMessageEnvelope({
    message: fixture,
    matchedQueryFamilyIds: ["teams_missed_activity"],
  });

  assert.equal(envelope.provider, "gmail");
  assert.equal(envelope.providerMessageId, "gmail-msg-hostile-1");
  assert.equal(envelope.recognitionAuthority, "none");
  assert.equal(Object.hasOwn(envelope, "teamsSignal"), false);
  assert.equal(Object.hasOwn(envelope, "semanticClass"), false);
  assert.equal(Object.hasOwn(envelope, "academicChange"), false);
  assert.deepEqual(envelope.matchedQueryFamilyIds, ["teams_missed_activity"]);
});

test("bounded transient envelope can feed existing email normalizer without persisting raw body", () => {
  const envelope = normalizeGmailMessageEnvelope({ message: fixture });
  const commitment = normalizeAcademicEmailCommitment({
    account: "gmail-default",
    message: envelope,
    candidate: {
      kind: "schedule_change",
      title: "ATDS resit time change candidate",
      startsUnix: 1_789_107_600,
      evidenceText: "Forwarded Teams notice: ATDS resit moved to 9 Sep 2026 at 10:00.",
      extractionReason: "explicit schedule-change sentence",
    },
  });

  assert.equal(commitment.kind, "schedule_change");
  assert.equal(commitment.externalWriteAuthorized, false);
  assert.equal(Object.hasOwn(commitment, "bodyText"), false);
  assert.equal(Object.hasOwn(commitment, "bodyHtml"), false);
});

test("oversized inline body degrades that message only (content unknown, identity kept)", async () => {
  const oversized = cloneMessage({ id: "gmail-msg-oversized", threadId: "gmail-thread-oversized" });
  const data = Buffer.alloc(5_000, 0x41);
  oversized.payload = {
    mimeType: "text/plain",
    filename: "",
    headers: [
      { name: "Subject", value: "Oversized academic mail" },
      { name: "From", value: "sender@vu-lt.example.test" },
      { name: "Message-ID", value: "<oversized@example.com>" },
      { name: "Content-Type", value: "text/plain; charset=UTF-8" },
    ],
    body: {
      size: data.byteLength,
      data: data.toString("base64url"),
    },
  };
  const boundedPlan = plan({
    queryFamilies: [{ id: "vu_academic", query: "from:vu.lt" }],
    maxRawMessageBytes: 4_096,
  });
  const { client } = clientFor({
    listImpl: () => ({ messages: [{ id: oversized.id, threadId: oversized.threadId }] }),
    getImpl: () => oversized,
  });
  const result = await executeGmailReadonlyPoll({ client, plan: boundedPlan });

  // H2.1 (#189 design, accepted): a content-parser size limit degrades this message only; its
  // identity is kept, its content is unknown, and the enumeration of the window completes.
  assert.equal(result.pollSucceeded, true);
  assert.equal(result.errorCode, null);
  assert.equal(result.scopeComplete, true);
  assert.equal(result.checkpointAdvanced, true);
  assert.equal(result.contentLimitedMessages, 1);
  assert.equal(result.contentCoverage, "limited");
  assert.equal(result.envelopes[0].bodyCoverage, "content_limit_exceeded");
  assert.equal(result.envelopes[0].bodyText, "");
  assert.equal(result.envelopes[0].subject, null, "no content of a limited message survives");
  // health v2: the enumeration is complete, only content is limited
  const health = buildGmailAcquisitionHeartbeat({ checkedAtUnix: POLL_UNIX, credentialsState: "present", poll: result });
  assert.equal(health.version, "gmail-readonly-health-v2");
  assert.equal(health.state, "healthy_content_limited");
  assert.equal(health.contentCoverage, "limited");
  assert.equal(health.contentLimitedMessages, 1);
});

test("externalized text body is never downloaded and makes body coverage explicitly limited", async () => {
  const externalized = cloneMessage({ id: "gmail-msg-externalized", threadId: "gmail-thread-externalized" });
  externalized.payload = {
    mimeType: "text/plain",
    filename: "",
    headers: [
      { name: "Subject", value: "External body" },
      { name: "From", value: "sender@vu-lt.example.test" },
      { name: "Message-ID", value: "<external@example.com>" },
    ],
    body: {
      attachmentId: "body-attachment-id-never-fetched",
      size: 50_000,
    },
  };
  const { client, calls } = clientFor({
    listImpl: () => ({ messages: [{ id: externalized.id, threadId: externalized.threadId }] }),
    getImpl: () => externalized,
  });
  const result = await executeGmailReadonlyPoll({
    client,
    plan: plan({ queryFamilies: [{ id: "vu_academic", query: "from:vu.lt" }] }),
  });
  const health = buildGmailAcquisitionHeartbeat({
    checkedAtUnix: POLL_UNIX + 3,
    credentialsState: "present",
    forwardingState: "unknown",
    poll: result,
  });

  assert.equal(result.pollSucceeded, true);
  assert.equal(result.scopeComplete, true);
  assert.equal(result.bodyCoverageLimited, true);
  assert.equal(result.envelopes[0].bodyCoverage, "externalized_text_omitted");
  assert.equal(result.envelopes[0].bodyText, "");
  assert.equal(calls.get.length, 1);
  assert.equal(calls.write, 0);
  // H2.1 (A11): an externalized body is limited content of a complete enumeration
  assert.equal(health.state, "healthy_content_limited");
  assert.equal(health.contentCoverage, "limited");
  assert.equal(health.teamsAbsenceClaimAllowed, false);
});

test("credentials, provider errors, and retry policy remain fail-loud and bounded", () => {
  const absent = buildGmailAcquisitionHeartbeat({
    checkedAtUnix: POLL_UNIX,
    credentialsState: "absent",
    forwardingState: "unknown",
  });
  assert.equal(absent.state, "unavailable");
  assert.equal(absent.failureCode, "authentication_required");
  assert.equal(absent.absenceClaimAllowed, false);

  assert.equal(classifyGmailReadError({ status: 401 }), "authentication_required");
  assert.equal(classifyGmailReadError({ status: 403, reason: "forbidden" }), "permission_denied");
  assert.equal(classifyGmailReadError({ status: 403, reason: "userRateLimitExceeded" }), "rate_limited");
  assert.equal(classifyGmailReadError({ status: 429 }), "rate_limited");
  assert.equal(classifyGmailReadError({ status: 503 }), "transient_provider_error");
  assert.equal(classifyGmailReadError({ name: "TimeoutError" }), "network_error");

  assert.deepEqual(gmailReadonlyRetryDecision({ errorCode: "rate_limited", attempt: 0 }), {
    retry: true,
    delayMs: 500,
    reason: "bounded_read_retry",
  });
  assert.equal(gmailReadonlyRetryDecision({ errorCode: "transient_provider_error", attempt: 1 }).retry, true);
  assert.equal(gmailReadonlyRetryDecision({ errorCode: "network_error", attempt: 2 }).retry, false);
  assert.equal(gmailReadonlyRetryDecision({ errorCode: "authentication_required", attempt: 0 }).retry, false);
  assert.equal(gmailReadonlyRetryDecision({ errorCode: "permission_denied", attempt: 0 }).retry, false);
  assert.equal(gmailReadonlyRetryDecision({ errorCode: "response_too_large", attempt: 0 }).retry, false);
});
