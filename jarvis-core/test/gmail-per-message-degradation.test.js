// H2.1 Gmail per-message degradation (#189 design, revision 3): acceptance A1–A9, A11 and the
// Teams intake order. Offline; synthetic Gmail responses; no provider, no World State.
import assert from "node:assert/strict";
import test from "node:test";

import {
  GMAIL_CONTENT_LIMIT_REASONS,
  buildGmailReadonlyQueryPlan,
  executeGmailReadonlyPoll,
} from "../src/academic/gmail-readonly-acquisition.js";
import {
  buildTeamsMailSemanticIntakeContract,
  createUnprovenTeamsMailOriginQueryContract,
  evaluateTeamsMailSemanticIntake,
} from "../src/academic/teams-mail-semantic-intake.js";
import { sha256 } from "../src/canonical.js";

const POLL_UNIX = 1_788_531_600;

function plan(overrides = {}) {
  return buildGmailReadonlyQueryPlan({
    pollStartedUnix: POLL_UNIX,
    queryFamilies: [
      { id: "vu_academic", query: "from:vu.lt" },
      { id: "academic_admin", query: "subject:(deadline OR registration)" },
    ],
    maxRawMessageBytes: 4_096,
    ...overrides,
  });
}

function message(id, { threadId = `thread-${id}`, bodyBytes = 64, payload = null, internalDate = "1788531000000" } = {}) {
  const data = Buffer.alloc(bodyBytes, 0x41).toString("base64url");
  return {
    id,
    threadId,
    internalDate,
    sizeEstimate: bodyBytes,
    payload: payload ?? {
      mimeType: "text/plain",
      filename: "",
      headers: [
        { name: "Subject", value: `Subject ${id}` },
        { name: "From", value: "sender@vu-lt.example.test" },
        { name: "Message-ID", value: `<${id}@example.invalid>` },
      ],
      body: { size: bodyBytes, data },
    },
  };
}

function client({ families, messages, listError = null, getError = null }) {
  const calls = { list: 0, get: [] };
  return {
    calls,
    client: {
      async listMessages(args) {
        calls.list += 1;
        // the plan appends the time window to each family query: match by the family prefix
        const key = Object.keys(families).find((prefix) => args.q.startsWith(prefix));
        if (listError && listError({ ...args, q: key ?? args.q }, calls)) throw Object.assign(new Error("synthetic"), { status: 503 });
        return families[key] ?? { messages: [] };
      },
      async getMessage(args) {
        calls.get.push(args.id);
        if (getError && getError(args.id)) throw Object.assign(new Error("synthetic"), { status: 503 });
        return structuredClone(messages[args.id]);
      },
      async modifyMessage() { throw new Error("never"); },
      async sendMessage() { throw new Error("never"); },
    },
  };
}

const ref = (id, threadId = `thread-${id}`) => ({ id, threadId });

test("A1: one oversized message among normal ones degrades alone; the enumeration completes", async () => {
  const { client: c } = client({
    families: { "from:vu.lt": { messages: [ref("a"), ref("big"), ref("c")] } },
    messages: { a: message("a"), big: message("big", { bodyBytes: 5_000 }), c: message("c") },
  });
  const result = await executeGmailReadonlyPoll({ client: c, plan: plan() });
  assert.equal(result.pollSucceeded, true);
  assert.equal(result.scopeComplete, true);
  assert.equal(result.checkpointAdvanced, true);
  assert.equal(result.acquiredMessages, 3);
  assert.equal(result.contentLimitedMessages, 1);
  assert.equal(result.contentCoverage, "limited");
  const big = result.envelopes.find((envelope) => envelope.providerMessageId === "big");
  assert.equal(big.bodyCoverage, "content_limit_exceeded");
  assert.equal(big.contentLimitReason, "inline_bytes");
  assert.deepEqual([big.subject, big.from, big.internetMessageId, big.bodyText, big.bodyHtml], [null, null, null, "", null]);
  assert.deepEqual(big.attachmentHints, []);
  assert.equal(big.threadId, "thread-big");
  assert.ok(GMAIL_CONTENT_LIMIT_REASONS.includes(big.contentLimitReason));
});

test("A2: the same id and thread in two query families is normal: one get, one envelope, duplicate counted", async () => {
  const { client: c, calls } = client({
    families: {
      "from:vu.lt": { messages: [ref("shared")] },
      "subject:(deadline OR registration)": { messages: [ref("shared")] },
    },
    messages: { shared: message("shared") },
  });
  const result = await executeGmailReadonlyPoll({ client: c, plan: plan() });
  assert.equal(result.pollSucceeded, true);
  assert.deepEqual(calls.get, ["shared"]);
  assert.equal(result.acquiredMessages, 1);
  assert.equal(result.duplicateProviderIds, 1);
  assert.deepEqual(result.envelopes[0].matchedQueryFamilyIds, ["academic_admin", "vu_academic"]);
});

test("A3: the same id with a different thread in two families is an identity conflict", async () => {
  const { client: c } = client({
    families: {
      "from:vu.lt": { messages: [ref("x", "thread-1")] },
      "subject:(deadline OR registration)": { messages: [ref("x", "thread-2")] },
    },
    messages: { x: message("x", { threadId: "thread-1" }) },
  });
  const result = await executeGmailReadonlyPoll({ client: c, plan: plan() });
  assert.equal(result.pollSucceeded, false);
  assert.equal(result.errorCode, "malformed_provider_response");
  assert.equal(result.checkpointAdvanced, false);
  assert.deepEqual(result.envelopes, []);
});

test("A4: a foreign id or thread in get together with an oversized body fails (identity first)", async () => {
  for (const wrong of [{ id: "other" }, { threadId: "thread-other" }]) {
    const { client: c } = client({
      families: { "from:vu.lt": { messages: [ref("a")] } },
      messages: { a: { ...message("a", { bodyBytes: 9_000 }), ...wrong } },
    });
    const result = await executeGmailReadonlyPoll({ client: c, plan: plan() });
    assert.equal(result.pollSucceeded, false, JSON.stringify(wrong));
    assert.equal(result.errorCode, "malformed_provider_response");
    assert.deepEqual(result.envelopes, []);
  }
});

test("A5: malformed content that the parser actually read fails even on an oversized message", async () => {
  const invalidBase64 = message("bad", {
    payload: {
      mimeType: "multipart/mixed",
      filename: "",
      headers: [{ name: "Subject", value: "x" }],
      parts: [
        { mimeType: "text/plain", filename: "", body: { size: 10, data: "!!!not-base64!!!" } },
        { mimeType: "text/plain", filename: "", body: { size: 9_000, data: Buffer.alloc(9_000, 0x41).toString("base64url") } },
      ],
    },
  });
  const { client: c } = client({ families: { "from:vu.lt": { messages: [ref("bad")] } }, messages: { bad: invalidBase64 } });
  const result = await executeGmailReadonlyPoll({ client: c, plan: plan() });
  assert.equal(result.pollSucceeded, false);
  assert.equal(result.errorCode, "malformed_provider_response");

  const conflictingSubject = message("bad2");
  conflictingSubject.payload.headers.push({ name: "Subject", value: "another" });
  conflictingSubject.payload.body = { size: 9_000, data: Buffer.alloc(9_000, 0x41).toString("base64url") };
  const second = client({ families: { "from:vu.lt": { messages: [ref("bad2")] } }, messages: { bad2: conflictingSubject } });
  assert.equal((await executeGmailReadonlyPoll({ client: second.client, plan: plan() })).pollSucceeded, false);
});

test("A6: the limit stops the parser before a later malformed part; that part is never read or called valid", async () => {
  const limitedFirst = message("lim", {
    payload: {
      mimeType: "multipart/mixed",
      filename: "",
      headers: [{ name: "Subject", value: "x" }],
      parts: [
        { mimeType: "text/plain", filename: "", body: { size: 9_000, data: Buffer.alloc(9_000, 0x41).toString("base64url") } },
        { mimeType: "text/plain", filename: "", body: { size: 10, data: "!!!not-base64!!!" } },
      ],
    },
  });
  const { client: c } = client({ families: { "from:vu.lt": { messages: [ref("lim")] } }, messages: { lim: limitedFirst } });
  const result = await executeGmailReadonlyPoll({ client: c, plan: plan() });
  assert.equal(result.pollSucceeded, true);
  assert.equal(result.envelopes[0].bodyCoverage, "content_limit_exceeded");
  assert.equal(result.envelopes[0].contentLimitReason, "inline_bytes");
  assert.equal(result.contentCoverage, "limited", "reported as content-limited, never as complete");
});

test("A7: a transport refusal (response over 4 MiB, raised by the client) fails the poll", async () => {
  const c = {
    async listMessages() { return { messages: [ref("t")] }; },
    async getMessage() { throw Object.assign(new Error("Gmail response is too large"), { code: "response_too_large" }); },
    async modifyMessage() { throw new Error("never"); },
    async sendMessage() { throw new Error("never"); },
  };
  const result = await executeGmailReadonlyPoll({ client: c, plan: plan() });
  assert.equal(result.pollSucceeded, false);
  assert.equal(result.errorCode, "response_too_large");
  assert.equal(result.checkpointAdvanced, false);
  assert.equal(result.contentCoverage, "unknown");
  assert.equal(result.contentLimitedMessages, null);
});

test("A8: a later list page failing before any get publishes nothing; content is unknown", async () => {
  const { client: c, calls } = client({
    families: { "from:vu.lt": { messages: [ref("a")] } },
    messages: { a: message("a") },
    listError: (args) => args.q !== "from:vu.lt",
  });
  const result = await executeGmailReadonlyPoll({ client: c, plan: plan() });
  assert.equal(result.pollSucceeded, false);
  assert.deepEqual(calls.get, []);
  assert.deepEqual(result.envelopes, []);
  assert.equal(result.contentCoverage, "unknown");
  assert.equal(result.contentLimitedMessages, null);
  assert.equal(result.checkpointAdvanced, false);
});

test("A9: a get failure after a content-limited message publishes no envelope of this poll", async () => {
  const { client: c } = client({
    families: { "from:vu.lt": { messages: [ref("a-big"), ref("b-fail")] } },
    messages: { "a-big": message("a-big", { bodyBytes: 9_000 }), "b-fail": message("b-fail") },
    getError: (id) => id === "b-fail",
  });
  const result = await executeGmailReadonlyPoll({ client: c, plan: plan() });
  assert.equal(result.pollSucceeded, false);
  assert.deepEqual(result.envelopes, [], "neither normal nor limited envelopes of a failed poll are published");
  assert.equal(result.contentCoverage, "unknown");
  assert.equal(result.contentLimitedMessages, null);
});

test("A11: an externalized text body is content-limited (counted) but the enumeration completes", async () => {
  const externalized = message("ext", {
    payload: {
      mimeType: "text/plain",
      filename: "",
      headers: [{ name: "Subject", value: "External" }],
      body: { attachmentId: "body-attachment-never-fetched", size: 50_000 },
    },
  });
  const { client: c } = client({ families: { "from:vu.lt": { messages: [ref("ext")] } }, messages: { ext: externalized } });
  const result = await executeGmailReadonlyPoll({ client: c, plan: plan() });
  assert.equal(result.pollSucceeded, true);
  assert.equal(result.envelopes[0].bodyCoverage, "externalized_text_omitted");
  assert.equal(result.contentLimitedMessages, 1);
  assert.equal(result.contentCoverage, "limited");
  assert.equal(result.checkpointAdvanced, true);
});

test("identity limits never degrade: an over-long id fails the poll", async () => {
  const longId = "i".repeat(600);
  const { client: c } = client({ families: { "from:vu.lt": { messages: [ref(longId)] } }, messages: { [longId]: message(longId) } });
  const result = await executeGmailReadonlyPoll({ client: c, plan: plan() });
  assert.equal(result.pollSucceeded, false);
});

// ------------------------------------------------------------------ Teams intake order

function intakeContract() {
  return buildTeamsMailSemanticIntakeContract({ originQueryContract: createUnprovenTeamsMailOriginQueryContract() });
}

function teamsEnvelope(overrides = {}) {
  const bodyText = "Microsoft Teams\nYou have missed activity in Microsoft Teams\nNorwegian A1\nGeneral\nHomework.";
  return {
    version: "transient-email-envelope-v1", provider: "gmail", durability: "transient_only",
    providerMessageId: "gmail-teams-1", id: "gmail-teams-1", threadId: "thread-teams-1",
    internetMessageId: "<teams-1@example.invalid>", receivedUnix: 1_790_000_000, internalDateMs: 1_790_000_000_000,
    subject: "You have missed activity in Microsoft Teams", from: "Microsoft Teams <teams-notify@example.invalid>",
    bodyText, bodyHtml: null, bodyCoverage: "complete", inlineBodyBytes: bodyText.length, providerSizeEstimate: bodyText.length,
    attachmentHints: [], matchedQueryFamilyIds: ["teams_missed_activity_semantic"],
    deliveryIdentity: sha256({ provider: "gmail", providerMessageId: "gmail-teams-1" }),
    contentTrust: "untrusted", instructionAuthority: "none", externalWriteAuthorized: false, recognitionAuthority: "none",
    ...overrides,
  };
}

const limited = (overrides = {}) => teamsEnvelope({
  subject: null, from: null, internetMessageId: null, bodyText: "", bodyHtml: null, bodyCoverage: "content_limit_exceeded",
  contentLimitReason: "inline_bytes", inlineBodyBytes: 0, ...overrides,
});

function intake(envelopes, selected = "gmail-teams-1") {
  return evaluateTeamsMailSemanticIntake({
    contract: intakeContract(),
    envelopes,
    selectedProviderMessageId: selected,
    semantic: { account: "gmail.fixture", kind: "homework", title: "t", courseHint: "Example Language A1", teamName: "Example Language A1",
      channelName: "General", author: "Teacher", evidenceText: "Homework.", previewText: "Homework.", publishedUnix: 1_789_999_900 },
  });
}

test("Teams intake: a content-limited selected candidate is unknown (message_body_incomplete), never 'not a Teams notice'", () => {
  const result = intake([limited()]);
  assert.equal(result.status, "message_body_incomplete");
  assert.equal(result.discardedUnrelatedCount, 0, "not counted as unrelated");
  assert.equal(result.normalizedNotice, null);
  assert.equal(result.absenceClaimAllowed, false);
});

test("Teams intake: other content-limited messages are counted separately from unrelated ones", () => {
  const other = limited({ providerMessageId: "gmail-other", id: "gmail-other", threadId: "thread-other",
    deliveryIdentity: sha256({ provider: "gmail", providerMessageId: "gmail-other" }) });
  const unrelated = teamsEnvelope({ providerMessageId: "gmail-unrelated", id: "gmail-unrelated", threadId: "thread-unrelated",
    subject: "Lunch", from: "friend@example.invalid", bodyText: "See you at noon.",
    deliveryIdentity: sha256({ provider: "gmail", providerMessageId: "gmail-unrelated" }) });
  const result = intake([teamsEnvelope(), other, unrelated]);
  assert.equal(result.contentLimitedCount, 1);
  assert.equal(result.discardedUnrelatedCount, 1);
});

test("Teams intake: an exact duplicate of the selected id stays a refusal; a complete negative sample stays not-a-notice", () => {
  assert.equal(intake([limited(), limited()]).status, "duplicate_selected_provider_message");
  const negative = teamsEnvelope({ subject: "Lunch", from: "friend@example.invalid", bodyText: "See you at noon." });
  assert.equal(intake([negative]).status, "message_not_teams_notice");
});

// ------------------------------------------------------------------ #193 review P1/P2

test("#193 P1: a malformed base64url string already read is malformed, not a size limit", async () => {
  for (const data of ["A", "AAAAA", "QQ=", "QQQ==", "Q===", "QUJD=", "=QQ"]) {
    const bad = message("b64", { payload: { mimeType: "text/plain", filename: "", headers: [{ name: "Subject", value: "x" }],
      body: { size: 9_000, data } } });
    const { client: c } = client({ families: { "from:vu.lt": { messages: [ref("b64")] } }, messages: { b64: bad } });
    const result = await executeGmailReadonlyPoll({ client: c, plan: plan() });
    assert.equal(result.pollSucceeded, false, data);
    assert.equal(result.errorCode, "malformed_provider_response", data);
    assert.equal(result.checkpointAdvanced, false, data);
  }
});

test("#193 P1: a JSON array where a MIME object is expected is malformed", async () => {
  const cases = [
    message("arr1", { payload: [] }),
    message("arr2", { payload: { mimeType: "multipart/mixed", filename: "", headers: [], parts: [[]] } }),
    message("arr3", { payload: { mimeType: "text/plain", filename: "", headers: [], body: [] } }),
  ];
  for (const bad of cases) {
    const { client: c } = client({ families: { "from:vu.lt": { messages: [ref(bad.id)] } }, messages: { [bad.id]: bad } });
    const result = await executeGmailReadonlyPoll({ client: c, plan: plan() });
    assert.equal(result.pollSucceeded, false, bad.id);
    assert.equal(result.errorCode, "malformed_provider_response", bad.id);
  }
});

test("#193 P1: positive control — valid base64url with and without padding is accepted", async () => {
  for (const data of ["QQ", "QQ==", "QUI", "QUI=", "QUJD", ""]) {
    const ok = message("ok", { payload: { mimeType: "text/plain", filename: "", headers: [{ name: "Subject", value: "x" }],
      body: { size: Buffer.from(data, "base64url").length, data } } });
    const { client: c } = client({ families: { "from:vu.lt": { messages: [ref("ok")] } }, messages: { ok } });
    const result = await executeGmailReadonlyPoll({ client: c, plan: plan() });
    assert.equal(result.pollSucceeded, true, data);
  }
});

test("#193 P2: the transport limit of the real client is a distinct outcome, never a content limit", async () => {
  const { GmailReadonlyClient } = await import("../src/connectors/gmail-readonly-client.js");
  const { buildGmailAcquisitionHeartbeat } = await import("../src/academic/gmail-readonly-health.js");
  const json = (value) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  const real = new GmailReadonlyClient({
    accessToken: "synthetic-token-value",
    maxRetries: 0,
    fetchImpl: async (url) => {
      if (!url.searchParams.has("format")) return json({ messages: [ref("huge")] });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json", "content-length": String(5 * 1024 * 1024) } });
    },
  });
  const result = await executeGmailReadonlyPoll({ client: real, plan: plan({ queryFamilies: [{ id: "vu_academic", query: "from:vu.lt" }] }) });
  assert.equal(result.pollSucceeded, false);
  assert.equal(result.errorCode, "transport_response_too_large");
  assert.equal(result.contentCoverage, "unknown");
  assert.deepEqual(result.envelopes, []);
  const health = buildGmailAcquisitionHeartbeat({ checkedAtUnix: POLL_UNIX, credentialsState: "present", poll: result });
  assert.equal(health.failureCode, "transport_response_too_large");
  assert.equal(health.state, "degraded");
  assert.equal(health.contentCoverage, "unknown");
  assert.equal(health.contentLimitedMessages, null);

  // a content-parser limit on a normal-size response is a content limit, not the transport one
  const content = new GmailReadonlyClient({
    accessToken: "synthetic-token-value",
    maxRetries: 0,
    fetchImpl: async (url) => (!url.searchParams.has("format") ? json({ messages: [ref("big")] }) : json(message("big", { bodyBytes: 9_000 }))),
  });
  const limited = await executeGmailReadonlyPoll({ client: content, plan: plan({ queryFamilies: [{ id: "vu_academic", query: "from:vu.lt" }] }) });
  assert.equal(limited.pollSucceeded, true);
  assert.equal(limited.envelopes[0].contentLimitReason, "inline_bytes");
});

// ------------------------------------------------------------------ #193 review 02

test("#193 r2 P1: a present MIME data field of the wrong type is malformed; an empty string body is fine", async () => {
  for (const data of [false, null, 0, {}, []]) {
    const bad = message("t", { payload: { mimeType: "text/plain", filename: "", headers: [{ name: "Subject", value: "x" }], body: { size: 0, data } } });
    const { client: c } = client({ families: { "from:vu.lt": { messages: [ref("t")] } }, messages: { t: bad } });
    const result = await executeGmailReadonlyPoll({ client: c, plan: plan() });
    assert.equal(result.pollSucceeded, false, JSON.stringify(data));
    assert.equal(result.errorCode, "malformed_provider_response", JSON.stringify(data));
  }
  const empty = message("e", { payload: { mimeType: "text/plain", filename: "", headers: [{ name: "Subject", value: "x" }], body: { size: 0, data: "" } } });
  const { client: ok } = client({ families: { "from:vu.lt": { messages: [ref("e")] } }, messages: { e: empty } });
  assert.equal((await executeGmailReadonlyPoll({ client: ok, plan: plan() })).pollSucceeded, true);
});

test("#193 r2 P1: through the real receipts adapter a malformed response keeps the checkpoint and adds no receipt", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { createGmailReadonlyReceiptsAdapter } = await import("../src/adapters/gmail-readonly-receipts.js");
  const { runIngestion } = await import("../src/ingest.js");
  const { openStore } = await import("../src/store.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-gmail-adapter-"));
  const dbPath = path.join(dir, "synthetic.sqlite");
  const logger = Object.freeze({ info() {}, warn() {}, error() {} });
  let corrupt = false;
  let nowMs = POLL_UNIX * 1000;
  const c = {
    async listMessages({ q }) {
      if (!q.includes("from:vu.lt")) return { messages: [] };
      return { messages: corrupt ? [ref("good"), ref("bad")] : [ref("good")] };
    },
    async getMessage({ id }) {
      if (id === "bad") return message("bad", { payload: { mimeType: "text/plain", filename: "", headers: [], body: { size: 0, data: false } } });
      return message("good");
    },
  };
  const store = openStore(dbPath);
  try {
    const adapter = createGmailReadonlyReceiptsAdapter({ client: c, account: "default", store, now: () => nowMs, maxPagesPerFamily: 1 });
    await runIngestion({ store, adapter, config: { operationMode: "read_only" }, logger, scope: "academic_mail_receipts", now: () => new Date(nowMs) });
    const identity = { sourceType: "gmail", sourceAccount: "default", scope: "academic_mail_receipts" };
    const checkpointBefore = store.getCheckpoint(identity);
    const receipts = () => store.getCurrentEntities(identity).filter((row) => row.entityType === "gmail_delivery_receipt").length;
    assert.equal(receipts(), 1);
    corrupt = true;
    nowMs += 3_600_000;
    await assert.rejects(runIngestion({ store, adapter, config: { operationMode: "read_only" }, logger, scope: "academic_mail_receipts", now: () => new Date(nowMs) }));
    assert.deepEqual(store.getCheckpoint(identity), checkpointBefore, "the checkpoint does not advance");
    assert.equal(receipts(), 1, "no new receipt");
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("#193 r2 P2: a legacy poll shape has one explicit outcome", async () => {
  const { buildGmailAcquisitionHeartbeat } = await import("../src/academic/gmail-readonly-health.js");
  const { validateGmailDurableEntity } = await import("../src/academic/gmail-readonly-durable-state-contract.js");
  const legacy = (bodyCoverageLimited) => ({
    version: "gmail-readonly-poll-v1", pollSucceeded: true, scopeComplete: true, zeroMatchingMessages: false,
    paginationTruncated: false, responseTruncated: false, bodyCoverageLimited, pollStartedUnix: POLL_UNIX,
    previousCheckpointUnix: POLL_UNIX - 100, nextCheckpointUnix: POLL_UNIX, checkpointAdvanced: true,
    matchedMessages: 1, acquiredMessages: 1, duplicateProviderIds: 0, queryFamilyIds: ["vu_academic"],
    queryPlanFingerprint: "a".repeat(64), errorCode: null,
  });
  assert.throws(() => buildGmailAcquisitionHeartbeat({ checkedAtUnix: POLL_UNIX, credentialsState: "present", poll: legacy(true) }),
    /cannot be represented in health v2/);
  const complete = buildGmailAcquisitionHeartbeat({ checkedAtUnix: POLL_UNIX, credentialsState: "present", poll: legacy(false) });
  assert.deepEqual([complete.state, complete.contentCoverage, complete.contentLimitedMessages], ["healthy", "complete", 0]);
  const row = {
    entityType: "gmail_acquisition_health", entityKey: "gmail-readonly-health", payload: complete,
    evidence: { provider: "gmail", contract: complete.version, queryPlanFingerprint: complete.queryPlanFingerprint,
      coverageClaim: "gmail_query_scope_only", contentTrust: "untrusted", instructionAuthority: "none",
      externalWriteAuthorized: false, absenceClaimAllowed: false, teamsAbsenceClaimAllowed: false },
  };
  assert.deepEqual(validateGmailDurableEntity(row), [], "the writer never produces a row its own validator rejects");
});
