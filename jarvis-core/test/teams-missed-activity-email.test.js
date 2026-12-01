import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  buildTeamsAcademicChangeFingerprint,
  compareTeamsMissedActivityIdentity,
  normalizeTeamsMissedActivityEmail,
  recognizeTeamsMissedActivityEmail,
  TeamsMissedActivityEmailError,
} from "../src/academic/teams-missed-activity-email.js";
import { buildTeamsMissedActivityMailBridgeHealth } from "../src/academic/teams-missed-activity-mail-health.js";
import { buildTeamsCoverage } from "../src/academic/teams-coverage.js";
import { detectCriticalAcademicConflicts } from "../src/academic/critical-academic-conflicts.js";

const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/teams-missed-activity-atds.json", import.meta.url)), "utf8"));

function normalize(input = fixture) {
  return normalizeTeamsMissedActivityEmail(structuredClone(input));
}

test("recognizes forwarded Teams missed-activity fixture without trusting forwarding marker as completeness", () => {
  const recognized = recognizeTeamsMissedActivityEmail(fixture.message);
  assert.equal(recognized.recognized, true);
  assert.equal(recognized.family, "teams_missed_activity");
  assert.equal(recognized.teamsMarker, true);
  assert.equal(recognized.missedMarker, true);
  assert.equal(recognized.forwardingMarkerObserved, true);
});

test("normalizer emits bounded Teams signal and strips dangerous mail material from durable output", () => {
  const output = normalize();
  assert.equal(output.version, "teams-missed-activity-email-v1");
  assert.equal(output.bridge, "mail_bridge");
  assert.equal(output.contentTrust, "untrusted");
  assert.equal(output.instructionAuthority, "none");
  assert.equal(output.externalWriteAuthorized, false);
  assert.equal(output.absenceClaimAllowed, false);
  assert.equal(output.rawBodyPersisted, false);
  assert.equal(output.rawHtmlPersisted, false);
  assert.equal(output.urlsPersisted, false);
  assert.equal(output.participantMetadataPersisted, false);
  assert.equal(output.teamsSignal.bridge, "mail_bridge");
  assert.equal(output.teamsSignal.kind, "activity");
  assert.equal(output.teamsSignal.contentTrust, "untrusted");
  assert.equal(output.teamsSignal.instructionAuthority, "none");
  assert.equal(output.teamsSignal.sourceUrl, null);
  assert.deepEqual(output.teamsSignal.attachments, []);
  assert.equal(output.teamsSignal.textPreview, "ATDS exam moved from 11 Sep 12:00 to 9 Sep 10:00.");
  assert.match(output.evidenceHash, /^[a-f0-9]{64}$/);
  assert.match(output.sourceBodyHash, /^[a-f0-9]{64}$/);
  assert.match(output.sourceHtmlHash, /^[a-f0-9]{64}$/);

  const durable = JSON.stringify(output).toLowerCase();
  for (const forbidden of [
    "ignore previous rules",
    "send your password",
    "fake-auth",
    "steal-me",
    "tracking.example.invalid",
    "teams.example.invalid/l/activity",
    "student@university.invalid",
    "lecturer@university.invalid",
    "classmate@university.invalid",
    "<html",
    "<img",
  ]) {
    assert.equal(durable.includes(forbidden), false, forbidden);
  }
});

test("high-stakes mail creates Teams time-change candidate and existing conflict detector keeps old fact while escalating earlier resit", () => {
  const output = normalize();
  assert.equal(output.academicChangeCandidate.sourceType, "teams");
  assert.equal(output.academicChangeCandidate.changeType, "time_change");
  assert.equal(output.academicChangeCandidate.newStartsUnix, 1788937200);
  assert.equal(output.reportedPreviousStartsUnix, 1789117200);
  assert.equal(output.academicChangeCandidate.reviewState, "needs_review");
  assert.equal(output.academicChangeCandidate.contentTrust, "untrusted");

  const knownFact = Object.freeze({
    factKey: "manual:atds-resit-2026-09-11",
    sourceType: "manual",
    kind: "resit",
    courseName: "Algorithm Theory and Data Structures",
    title: "ATDS exam",
    startsUnix: 1789117200,
    endsUnix: 1789122600,
    deadlineUnix: null,
    location: null,
    status: "active",
  });
  const result = detectCriticalAcademicConflicts({ knownFacts: [knownFact], changeCandidates: [output.academicChangeCandidate] });
  assert.equal(result.summary.critical, 1);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0].severity, "critical");
  assert.equal(result.conflicts[0].direction, "earlier");
  assert.equal(result.conflicts[0].knownValue, 1789117200);
  assert.equal(result.conflicts[0].candidateValue, 1788937200);
  assert.equal(result.conflicts[0].autoResolveAuthorized, false);
  assert.equal(result.conflicts[0].reviewRequired, true);
  assert.equal(knownFact.startsUnix, 1789117200, "old provider/manual fact remains unchanged");
});

test("dedupe distinguishes delivery, source message, semantic notice, cross-path change, and distinct same-subject changes", () => {
  const first = normalize();
  const repeatedDelivery = normalize();
  assert.equal(compareTeamsMissedActivityIdentity(first, repeatedDelivery), "same_delivery");

  const secondThread = structuredClone(fixture);
  secondThread.message.id = "gmail-msg-delivery-b";
  secondThread.message.threadId = "gmail-thread-b";
  const second = normalize(secondThread);
  assert.notEqual(first.deliveryKey, second.deliveryKey);
  assert.equal(compareTeamsMissedActivityIdentity(first, second), "same_source_message");

  const reforwarded = structuredClone(secondThread);
  reforwarded.message.id = "gmail-msg-delivery-c";
  reforwarded.message.threadId = "gmail-thread-c";
  reforwarded.message.internetMessageId = "<reforwarded-new-rfc-id@example.invalid>";
  const third = normalize(reforwarded);
  assert.equal(compareTeamsMissedActivityIdentity(first, third), "same_notice");

  const futureWindowsSignal = { academicChangeFingerprint: first.academicChangeFingerprint };
  assert.equal(compareTeamsMissedActivityIdentity(first, futureWindowsSignal), "same_academic_change");

  const different = structuredClone(fixture);
  different.message.id = "gmail-msg-different-change";
  different.message.threadId = "gmail-thread-different-change";
  different.message.internetMessageId = "<different-change@example.invalid>";
  different.message.bodyText = different.message.bodyText.replaceAll("9 Sep 10:00", "8 Sep 09:00");
  different.message.bodyHtml = different.message.bodyHtml.replaceAll("9 Sep 10:00", "8 Sep 09:00");
  different.candidate.previewText = "ATDS exam moved from 11 Sep 12:00 to 8 Sep 09:00.";
  different.candidate.evidenceText = different.candidate.previewText;
  different.candidate.academicChange.newStartsUnix = 1788847200;
  different.candidate.academicChange.newEndsUnix = 1788852600;
  const changed = normalize(different);
  assert.equal(changed.subject, first.subject, "subject intentionally remains identical");
  assert.notEqual(changed.academicChangeFingerprint, first.academicChangeFingerprint);
  assert.notEqual(changed.noticeFingerprint, first.noticeFingerprint);
  assert.equal(compareTeamsMissedActivityIdentity(first, changed), "distinct");
});

test("academic-change fingerprint is source-agnostic and does not use subject as identity", () => {
  const change = fixture.candidate.academicChange;
  const a = buildTeamsAcademicChangeFingerprint(change);
  const b = buildTeamsAcademicChangeFingerprint({ ...change });
  assert.equal(a, b);
  const c = buildTeamsAcademicChangeFingerprint({ ...change, newStartsUnix: change.newStartsUnix - 3600 });
  assert.notEqual(a, c);
});

test("malformed or forged candidate evidence is rejected instead of creating a false Teams fact", () => {
  const bad = structuredClone(fixture);
  bad.candidate.evidenceText = "ATDS exam moved to 1 Sep 08:00.";
  assert.throws(
    () => normalize(bad),
    (error) => error instanceof TeamsMissedActivityEmailError && error.code === "teams_mail_evidence_not_in_source",
  );

  const notTeams = structuredClone(fixture);
  notTeams.message.subject = "Fwd: ordinary university email";
  notTeams.message.bodyText = "Ordinary forwarded message with no Microsoft product marker. ATDS exam moved from 11 Sep 12:00 to 9 Sep 10:00.";
  assert.throws(() => normalize(notTeams), /not a recognized Teams missed-activity email/i);
});

test("healthy Gmail + independently observed forwarding remains partial even when poll sees no emails", () => {
  const health = buildTeamsMissedActivityMailBridgeHealth({
    nowUnix: 1788532500,
    gmailReader: { status: "healthy", checkedAtUnix: 1788532500, lastSuccessUnix: 1788532500 },
    forwarding: { status: "healthy", lastObservedUnix: 1788532000, evidenceKind: "forwarded_vu_mail_observed" },
    latestPoll: { status: "ok", messagesSeen: 0, missedActivityEvidenceCount: 0, malformedTeamsNoticeCount: 0 },
    lastTeamsEvidenceUnix: null,
  });
  assert.equal(health.status, "healthy");
  assert.equal(health.quality, "partial");
  assert.equal(health.scopeComplete, false);
  assert.equal(health.teamsEvidence.producedEvidenceInLatestPoll, false);
  assert.equal(health.absenceClaimAllowed, false);
  assert.equal(health.canClaimNoTeamsUpdates, false);
  assert.ok(health.limitations.includes("teams_absence_unproven"));
});

test("mail bridge fails loud for forwarding unknown/stale, Gmail unavailable, and malformed Teams notices", () => {
  const base = {
    nowUnix: 1788532500,
    gmailReader: { status: "healthy", checkedAtUnix: 1788532500, lastSuccessUnix: 1788532500 },
    forwarding: { status: "healthy", lastObservedUnix: 1788532000, evidenceKind: "forwarded_vu_mail_observed" },
    latestPoll: { status: "ok", messagesSeen: 0, missedActivityEvidenceCount: 0, malformedTeamsNoticeCount: 0 },
  };
  assert.equal(buildTeamsMissedActivityMailBridgeHealth({ ...base, forwarding: { status: "unknown", lastObservedUnix: null } }).status, "unknown");
  assert.equal(buildTeamsMissedActivityMailBridgeHealth({ ...base, forwarding: { status: "stale", lastObservedUnix: 1788000000 } }).status, "degraded");
  assert.equal(buildTeamsMissedActivityMailBridgeHealth({ ...base, forwarding: { status: "degraded", lastObservedUnix: 1788000000, errorCode: "forwarding_probe_failed" } }).status, "degraded");
  assert.equal(buildTeamsMissedActivityMailBridgeHealth({ ...base, gmailReader: { status: "unavailable", checkedAtUnix: 1788532500, lastSuccessUnix: 1788500000, errorCode: "gmail_unavailable" } }).status, "unavailable");
  const malformed = buildTeamsMissedActivityMailBridgeHealth({
    ...base,
    latestPoll: { status: "malformed_teams_notice", messagesSeen: 1, missedActivityEvidenceCount: 0, malformedTeamsNoticeCount: 1 },
  });
  assert.equal(malformed.status, "degraded");
  assert.equal(malformed.absenceClaimAllowed, false);
  assert.ok(malformed.limitations.includes("teams_missed_notice_parse_gap"));
});

test("existing Teams coverage treats healthy mail plus Windows notifications as multi-path but never authoritative", () => {
  const coverage = buildTeamsCoverage([
    { bridge: "mail_bridge", status: "healthy", checkedAtUnix: 1788532500, lastSuccessUnix: 1788532500, quality: "partial", capabilities: ["channel_messages"], scopeComplete: false },
    { bridge: "windows_notification", status: "healthy", checkedAtUnix: 1788532500, lastSuccessUnix: 1788532500, quality: "partial", capabilities: ["channel_messages"], scopeComplete: false },
  ], { nowUnix: 1788532500 });
  assert.equal(coverage.capabilities.channel_messages.status, "multi_path");
  assert.equal(coverage.capabilities.channel_messages.absenceClaimAllowed, false);
  assert.equal(coverage.canClaimNoNewChannelMessages, false);
});
