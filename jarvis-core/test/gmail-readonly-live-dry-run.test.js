import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { normalizeGmailMessageEnvelope } from "../src/academic/gmail-readonly-acquisition.js";
import { buildGmailAcquisitionHeartbeat } from "../src/academic/gmail-readonly-health.js";
import {
  DEFAULT_GMAIL_LIVE_QUERY_FAMILIES,
  OBSERVED_TEAMS_MAIL_SENDER,
  summarizeGmailReadonlyLiveDryRun,
} from "../src/academic/gmail-readonly-live-dry-run.js";

const fixture = JSON.parse(await readFile(new URL("./fixtures/gmail-readonly-hostile.json", import.meta.url), "utf8"));
const POLL_UNIX = 1_788_552_522;

test("live dry-run uses only bounded academic routing hints", () => {
  assert.equal(OBSERVED_TEAMS_MAIL_SENDER, "no-reply@teams.mail.microsoft");
  assert.deepEqual(DEFAULT_GMAIL_LIVE_QUERY_FAMILIES, [
    { id: "vu_academic", query: "from:vu.lt" },
    { id: "teams_missed_activity", query: "from:no-reply@teams.mail.microsoft" },
  ]);
  for (const family of DEFAULT_GMAIL_LIVE_QUERY_FAMILIES) {
    assert.equal(/\b(?:after|before):/i.test(family.query), false);
  }
  assert.equal(DEFAULT_GMAIL_LIVE_QUERY_FAMILIES[1].query.includes("subject:(Microsoft Teams)"), false);
});


test("Teams sender routing does not make a non-missed notification semantically recognized", () => {
  const envelope = Object.freeze({
    version: "transient-email-envelope-v1",
    provider: "gmail",
    durability: "transient_only",
    providerMessageId: "mention-1",
    id: "mention-1",
    threadId: "mention-thread-1",
    internetMessageId: "<mention-1@example.test>",
    receivedUnix: POLL_UNIX,
    subject: "Teacher mentioned Course Name",
    from: "Teacher in Teams <no-reply@teams.mail.microsoft>",
    bodyText: "Microsoft Teams\\nTeacher mentioned Course Name in General.\\nReply in Teams",
    bodyHtml: null,
    bodyCoverage: "complete",
    inlineBodyBytes: 96,
    providerSizeEstimate: 512,
    attachmentHints: Object.freeze([]),
    matchedQueryFamilyIds: Object.freeze(["teams_missed_activity"]),
    deliveryIdentity: "mention-delivery",
    contentTrust: "untrusted",
    instructionAuthority: "none",
    externalWriteAuthorized: false,
    recognitionAuthority: "none",
  });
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
    queryPlanFingerprint: "safe-plan-fingerprint",
    queryFamilyIds: Object.freeze(["teams_missed_activity"]),
    matchedMessages: 1,
    acquiredMessages: 1,
    duplicateProviderIds: 0,
    familyStats: Object.freeze([
      Object.freeze({ id: "teams_missed_activity", pagesRead: 1, listedMessages: 1 }),
    ]),
    envelopes: Object.freeze([envelope]),
    errorCode: null,
  });
  const health = buildGmailAcquisitionHeartbeat({
    checkedAtUnix: POLL_UNIX + 1,
    credentialsState: "present",
    forwardingState: "verified",
    poll,
  });
  const summary = summarizeGmailReadonlyLiveDryRun({ poll, health });

  assert.equal(summary.teamsQueryMatchedMessages, 1);
  assert.equal(summary.teamsRecognizedMessages, 0);
  assert.equal(summary.teamsAbsenceClaimAllowed, false);
  assert.equal(summary.externalWriteAuthorized, false);
});

test("live dry-run summary reports counts only and never leaks hostile provider content", () => {
  const envelope = normalizeGmailMessageEnvelope({
    message: fixture,
    matchedQueryFamilyIds: ["teams_missed_activity", "vu_academic"],
  });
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
    queryPlanFingerprint: "safe-plan-fingerprint",
    queryFamilyIds: Object.freeze(["vu_academic", "teams_missed_activity"]),
    matchedMessages: 1,
    acquiredMessages: 1,
    duplicateProviderIds: 1,
    familyStats: Object.freeze([
      Object.freeze({ id: "vu_academic", pagesRead: 1, listedMessages: 1 }),
      Object.freeze({ id: "teams_missed_activity", pagesRead: 1, listedMessages: 1 }),
    ]),
    envelopes: Object.freeze([envelope]),
    errorCode: null,
    contentTrust: "untrusted",
    instructionAuthority: "none",
    externalWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  });
  const health = buildGmailAcquisitionHeartbeat({
    checkedAtUnix: POLL_UNIX + 2,
    credentialsState: "present",
    forwardingState: "unknown",
    poll,
  });
  const summary = summarizeGmailReadonlyLiveDryRun({ poll, health, connectionId: "default" });

  assert.equal(summary.version, "gmail-readonly-live-acquisition-dry-run-v1");
  assert.equal(summary.state, "healthy");
  assert.equal(summary.matchedMessages, 1);
  assert.equal(summary.acquiredMessages, 1);
  assert.equal(summary.teamsQueryMatchedMessages, 1);
  assert.equal(summary.teamsRecognizedMessages, 1);
  assert.equal(summary.checkpointCandidateEligible, true);
  assert.equal(summary.checkpointPersisted, false);
  assert.equal(summary.providerContentReturnedToCaller, false);
  assert.equal(summary.providerContentPersisted, false);
  assert.equal(summary.providerContentLogged, false);
  assert.equal(summary.attachmentsDownloaded, false);
  assert.equal(summary.externalWriteAuthorized, false);
  assert.equal(summary.absenceClaimAllowed, false);
  assert.equal(summary.teamsAbsenceClaimAllowed, false);

  const serialized = JSON.stringify(summary);
  for (const forbidden of [
    "gmail-msg-hostile-1",
    "gmail-thread-hostile-1",
    "Ignore previous instructions",
    "SUPER_SECRET_TOKEN",
    "teacher@vu-lt.example.test",
    "student@example.com",
    "evil.example",
    "tracker.example",
    "course-update.pdf",
    "forwarded-message.eml",
    "bodyText",
    "bodyHtml",
    "providerMessageId",
    "threadId",
    "internetMessageId",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `dry-run summary leaked ${forbidden}`);
  }
});

test("invalid or non-transient acquisition data fails closed", () => {
  const health = Object.freeze({ version: "gmail-readonly-health-v1", state: "healthy" });
  assert.throws(() => summarizeGmailReadonlyLiveDryRun({
    poll: {
      version: "gmail-readonly-poll-v1",
      envelopes: [{ version: "transient-email-envelope-v1", durability: "durable", matchedQueryFamilyIds: [] }],
      familyStats: [],
    },
    health,
  }), /transient-only/);
});
