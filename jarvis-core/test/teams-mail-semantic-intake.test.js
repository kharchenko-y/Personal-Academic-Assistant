import assert from "node:assert/strict";
import test from "node:test";
import { sha256 } from "../src/canonical.js";
import {
  buildTeamsMailSemanticIntakeContract,
  createUnprovenTeamsMailOriginQueryContract,
  evaluateTeamsMailSemanticIntake,
  isCanonicalTeamsMailSemanticCandidate,
  normalizeTeamsMailOriginQueryContract,
  TEAMS_MAIL_SEMANTIC_INTAKE_BOUNDS,
  TEAMS_MAIL_UPSTREAM_ACQUISITION_REQUIREMENTS,
} from "../src/academic/teams-mail-semantic-intake.js";
import {
  createTeamsMailSemanticCandidateProvenance,
  normalizeTeamsMailSemanticCandidateProvenance,
  normalizeTeamsMailSemanticCandidateProvenanceRecord,
} from "../src/academic/teams-mail-semantic-candidate-provenance.js";
import {
  compareTeamsMissedActivityIdentity,
} from "../src/academic/teams-missed-activity-email.js";
import {
  createEmailSemanticReviewDecision,
  fingerprintEmailSemanticCandidate,
  resolveEmailSemanticReview,
} from "../src/academic/email-semantic-review.js";
import {
  createEmailSemanticReviewAuthorityEvent,
  normalizeEmailSemanticReviewAuthorityEvent,
  resolveTrustedEmailSemanticReview,
} from "../src/academic/email-semantic-review-authority.js";
import { normalizeAcademicEmailCommitment } from "../src/academic/email-commitments.js";

const NOW = 1_790_000_000;

function contract() {
  return buildTeamsMailSemanticIntakeContract({
    originQueryContract: createUnprovenTeamsMailOriginQueryContract(),
  });
}

function envelope(overrides = {}) {
  const bodyText = overrides.bodyText ?? [
    "Microsoft Teams",
    "You have missed activity in Microsoft Teams",
    "Example Language A1",
    "General",
    "Homework: complete exercises 4 and 5 before Monday.",
  ].join("\n");
  return {
    version: "transient-email-envelope-v1",
    provider: "gmail",
    durability: "transient_only",
    providerMessageId: "gmail-teams-1",
    id: "gmail-teams-1",
    threadId: "thread-teams-1",
    internetMessageId: "<teams-1@example.invalid>",
    receivedUnix: NOW,
    internalDateMs: NOW * 1000,
    subject: "You have missed activity in Microsoft Teams",
    from: "Microsoft Teams <teams-notify@example.invalid>",
    bodyText,
    bodyHtml: null,
    bodyCoverage: "complete",
    inlineBodyBytes: Buffer.byteLength(bodyText),
    providerSizeEstimate: Buffer.byteLength(bodyText),
    attachmentHints: [],
    matchedQueryFamilyIds: ["teams_missed_activity_semantic"],
    deliveryIdentity: sha256({ provider: "gmail", providerMessageId: "gmail-teams-1" }),
    contentTrust: "untrusted",
    instructionAuthority: "none",
    externalWriteAuthorized: false,
    recognitionAuthority: "none",
    ...overrides,
  };
}

function semantic(overrides = {}) {
  return {
    account: "gmail.fixture",
    kind: "homework",
    title: "Example Language homework",
    courseHint: "Example Language A1",
    teamName: "Example Language A1",
    channelName: "General",
    author: "Teacher",
    evidenceText: "Homework: complete exercises 4 and 5 before Monday.",
    previewText: "Homework: complete exercises 4 and 5 before Monday.",
    publishedUnix: NOW - 60,
    ...overrides,
  };
}

function run({ envelopes = [envelope()], selectedProviderMessageId = "gmail-teams-1", candidate = semantic() } = {}) {
  return evaluateTeamsMailSemanticIntake({
    contract: contract(),
    envelopes,
    selectedProviderMessageId,
    semantic: candidate,
  });
}

test("fixture 1: valid missed-activity template normalizes offline but origin remains unproven", () => {
  const result = run();
  assert.equal(result.status, "origin_unproven");
  assert.equal(result.canonicalProvenanceEligible, true);
  assert.equal(result.trustedReviewAuthorityEligible, false);
  assert.equal(result.normalizedNotice.version, "teams-missed-activity-email-v1");
  assert.equal(result.normalizedNotice.teamsSignal.version, "teams-signal-v1");
  assert.equal(result.reviewCandidate.version, "teams-mail-semantic-candidate-v1");
  assert.equal(result.reviewCandidate.kind, "homework");
  assert.equal(result.reviewCandidate.originState, "unproven");
  assert.equal(isCanonicalTeamsMailSemanticCandidate(result.reviewCandidate), true);
});

test("fixture 2: forwarded VU/Outlook-style wrapper is recognized only as a delivery marker", () => {
  const message = envelope({
    subject: "Fwd: You have missed activity in Microsoft Teams",
    bodyText: [
      "---------- Forwarded message ----------",
      "From: Microsoft Teams <teams-notify@example.invalid>",
      "Subject: You have missed activity in Microsoft Teams",
      "",
      "Example Language A1",
      "Homework: complete exercises 4 and 5 before Monday.",
    ].join("\n"),
  });
  message.inlineBodyBytes = Buffer.byteLength(message.bodyText);
  const result = run({ envelopes: [message] });
  assert.equal(result.status, "origin_unproven");
  assert.equal(result.normalizedNotice.forwardingMarkerObserved, true);
  assert.equal(result.originState, "unproven");
});

test("fixture 3: Microsoft Teams text without missed-activity marker is rejected", () => {
  const bodyText = "Microsoft Teams\nNorwegian A1\nHomework: complete exercises 4 and 5 before Monday.";
  const result = run({ envelopes: [envelope({ bodyText, inlineBodyBytes: Buffer.byteLength(bodyText), subject: "Microsoft Teams update" })] });
  assert.equal(result.status, "message_not_teams_notice");
  assert.equal(result.reviewCandidate, null);
});

test("fixture 4: missed-activity wording without Microsoft Teams marker is rejected", () => {
  const bodyText = "You have missed activity\nNorwegian A1\nHomework: complete exercises 4 and 5 before Monday.";
  const result = run({ envelopes: [envelope({ bodyText, inlineBodyBytes: Buffer.byteLength(bodyText), subject: "You have missed activity" })] });
  assert.equal(result.status, "message_not_teams_notice");
});

test("fixture 5: spoofed sender/text cannot promote synthetic origin", () => {
  const result = run({ envelopes: [envelope({ from: "Microsoft Teams <attacker@example.invalid>" })] });
  assert.equal(result.status, "origin_unproven");
  assert.equal(result.reviewCandidate.originState, "unproven");
  assert.equal(result.trustedReviewAuthorityEligible, false);
});

test("fixture 6: body evidence mismatch fails closed", () => {
  const result = run({ candidate: semantic({ evidenceText: "Professor cancelled every class.", previewText: "Professor cancelled every class." }) });
  assert.equal(result.status, "evidence_binding_failed");
  assert.equal(result.reviewCandidate, null);
});

test("fixture 7: preview must itself be contained in the transient source", () => {
  const result = run({ candidate: semantic({ previewText: "Homework: complete exercises 4 and 5 before Monday. Room ZZZ." }) });
  assert.equal(result.status, "evidence_binding_failed");
});

test("fixture 8: oversized selected body is rejected before semantic normalization", () => {
  const bodyText = "Microsoft Teams missed activity\n" + "x".repeat(TEAMS_MAIL_SEMANTIC_INTAKE_BOUNDS.maxNormalizedBodyChars + 1);
  const result = run({ envelopes: [envelope({ bodyText, inlineBodyBytes: Buffer.byteLength(bodyText) })] });
  assert.equal(result.status, "message_bounds_exceeded");
});

test("fixture 9: attachment hints are forbidden for the selected semantic intake", () => {
  const result = run({
    envelopes: [envelope({ attachmentHints: [{ role: "attachment", filename: "private.pdf", externalized: true }] })],
  });
  assert.equal(result.status, "message_bounds_exceeded");
});

test("fixture 10: unrelated messages in the bounded candidate set are discarded, not semantically ingested", () => {
  const unrelatedBody = "Ordinary university newsletter with no Teams activity marker.";
  const unrelated = envelope({
    providerMessageId: "gmail-unrelated",
    id: "gmail-unrelated",
    threadId: "thread-unrelated",
    internetMessageId: "<unrelated@example.invalid>",
    subject: "University newsletter",
    bodyText: unrelatedBody,
    inlineBodyBytes: Buffer.byteLength(unrelatedBody),
  });
  const result = run({ envelopes: [unrelated, envelope()] });
  assert.equal(result.status, "origin_unproven");
  assert.equal(result.candidateMessages, 2);
  assert.equal(result.selectedMessages, 1);
  assert.equal(result.discardedUnrelatedCount, 1);
});

test("fixture 11: same semantic notice in different deliveries is one notice identity", () => {
  const first = run();
  const secondMessage = envelope({
    providerMessageId: "gmail-teams-2",
    id: "gmail-teams-2",
    threadId: "thread-teams-2",
    internetMessageId: "<teams-2@example.invalid>",
    deliveryIdentity: sha256({ provider: "gmail", providerMessageId: "gmail-teams-2" }),
  });
  const second = run({ envelopes: [secondMessage], selectedProviderMessageId: "gmail-teams-2" });
  assert.notEqual(first.normalizedNotice.deliveryKey, second.normalizedNotice.deliveryKey);
  assert.equal(compareTeamsMissedActivityIdentity(first.normalizedNotice, second.normalizedNotice), "same_notice");
});

test("fixture 12: different delivery wrappers can preserve one underlying academic change", () => {
  const sourceBody = [
    "Microsoft Teams",
    "You have missed activity in Microsoft Teams",
    "German B1",
    "Class moved to 14:00.",
  ].join("\n");
  const baseSemantic = semantic({
    kind: "time_change",
    title: "German class",
    courseHint: "German B1",
    teamName: "German B1",
    evidenceText: "Class moved to 14:00.",
    previewText: "Class moved to 14:00.",
    startsUnix: NOW + 3600,
    endsUnix: NOW + 7200,
  });
  const first = run({ envelopes: [envelope({ bodyText: sourceBody, inlineBodyBytes: Buffer.byteLength(sourceBody) })], candidate: baseSemantic });
  const changedWrapper = envelope({
    providerMessageId: "gmail-wrapper-2",
    id: "gmail-wrapper-2",
    threadId: "thread-wrapper-2",
    internetMessageId: "<wrapper-2@example.invalid>",
    bodyText: sourceBody.replace("German B1", "German B1 / Gruppe 1"),
    inlineBodyBytes: Buffer.byteLength(sourceBody.replace("German B1", "German B1 / Gruppe 1")),
  });
  const second = run({
    envelopes: [changedWrapper],
    selectedProviderMessageId: "gmail-wrapper-2",
    candidate: { ...baseSemantic, teamName: "German B1 / Gruppe 1" },
  });
  assert.notEqual(first.normalizedNotice.noticeFingerprint, second.normalizedNotice.noticeFingerprint);
  assert.equal(compareTeamsMissedActivityIdentity(first.normalizedNotice, second.normalizedNotice), "same_academic_change");
  assert.equal(first.reviewCandidate.crossPathOriginIdentityStatus, "unproven");
  assert.equal(first.reviewCandidate.pathIndependentOriginFingerprint, null);
  assert.equal(first.reviewCandidate.independentOriginCorroborationAuthorized, false);
  assert.match(first.reviewCandidate.semanticObservationFingerprint, /^[a-f0-9]{64}$/);
});

test("fixture 13: changed semantic candidate cannot inherit the old review fingerprint", () => {
  const result = run();
  const decision = createEmailSemanticReviewDecision({
    candidate: result.reviewCandidate,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "fixture-user",
    reviewedUnix: NOW + 10,
  });
  const changed = Object.freeze({ ...result.reviewCandidate, location: "Room 404" });
  const resolution = resolveEmailSemanticReview({ candidate: changed, reviewDecisions: [decision] });
  assert.equal(resolution.state, "stale_review");
  assert.equal(resolution.academicCorrelationAuthorized, false);
});

test("fixture 14: homework becomes a review-only semantic candidate", () => {
  const result = run();
  assert.equal(result.reviewCandidate.kind, "homework");
  assert.equal(result.reviewCandidate.reviewState, "needs_review");
  assert.equal(result.reviewCandidate.taskCreationAuthorized, false);
});

test("fixture 15: explicit deadline is represented without automatic task authority", () => {
  const dueUnix = NOW + 86_400;
  const result = run({ candidate: semantic({ kind: "deadline", title: "Example Language reflection deadline", dueUnix }) });
  assert.equal(result.reviewCandidate.kind, "deadline");
  assert.equal(result.reviewCandidate.dueUnix, dueUnix);
  assert.equal(result.reviewCandidate.taskCreated, false);
});

test("fixture 16: cancellation uses the existing academic-change normalizer and remains review-only", () => {
  const bodyText = "Microsoft Teams\nYou have missed activity in Microsoft Teams\nGerman B1\nTomorrow's class is cancelled.";
  const result = run({
    envelopes: [envelope({ bodyText, inlineBodyBytes: Buffer.byteLength(bodyText) })],
    candidate: semantic({
      kind: "cancellation",
      title: "German class",
      courseHint: "German B1",
      teamName: "German B1",
      evidenceText: "Tomorrow's class is cancelled.",
      previewText: "Tomorrow's class is cancelled.",
    }),
  });
  assert.equal(result.normalizedNotice.academicChangeCandidate.changeType, "cancellation");
  assert.equal(result.reviewCandidate.kind, "cancellation");
});

test("fixture 17: time and location changes remain separate bounded review candidates", () => {
  const timeBody = "Microsoft Teams\nYou have missed activity in Microsoft Teams\nGerman B1\nClass starts at 15:00.";
  const time = run({
    envelopes: [envelope({ bodyText: timeBody, inlineBodyBytes: Buffer.byteLength(timeBody) })],
    candidate: semantic({
      kind: "time_change",
      title: "German class",
      courseHint: "German B1",
      evidenceText: "Class starts at 15:00.",
      previewText: "Class starts at 15:00.",
      startsUnix: NOW + 10_800,
    }),
  });
  assert.equal(time.normalizedNotice.academicChangeCandidate.changeType, "time_change");

  const locationBody = "Microsoft Teams\nYou have missed activity in Microsoft Teams\nGerman B1\nClass moved to room 301.";
  const location = run({
    envelopes: [envelope({ bodyText: locationBody, inlineBodyBytes: Buffer.byteLength(locationBody) })],
    candidate: semantic({
      kind: "location_change",
      title: "German class",
      courseHint: "German B1",
      evidenceText: "Class moved to room 301.",
      previewText: "Class moved to room 301.",
      location: "room 301",
    }),
  });
  assert.equal(location.normalizedNotice.academicChangeCandidate.changeType, "location_change");
});

test("fixture 18: webinar and optional event remain explicit semantic kinds", () => {
  for (const [kind, title] of [["required_webinar", "Required webinar"], ["optional_event", "Language café"]]) {
    const text = `Microsoft Teams\nYou have missed activity in Microsoft Teams\nNorwegian A1\n${title} next week.`;
    const result = run({
      envelopes: [envelope({ bodyText: text, inlineBodyBytes: Buffer.byteLength(text) })],
      candidate: semantic({ kind, title, evidenceText: `${title} next week.`, previewText: `${title} next week.`, optional: kind === "optional_event" }),
    });
    assert.equal(result.reviewCandidate.kind, kind);
    assert.equal(result.reviewCandidate.optional, kind === "optional_event");
  }
});

test("fixture 19: material/reference is review-only and stores no provider URL", () => {
  const bodyText = "Microsoft Teams\nYou have missed activity in Microsoft Teams\nNorwegian A1\nNew grammar worksheet uploaded.";
  const result = run({
    envelopes: [envelope({ bodyText, inlineBodyBytes: Buffer.byteLength(bodyText) })],
    candidate: semantic({
      kind: "material_reference",
      title: "Grammar worksheet",
      evidenceText: "New grammar worksheet uploaded.",
      previewText: "New grammar worksheet uploaded.",
    }),
  });
  assert.equal(result.reviewCandidate.kind, "material_reference");
  assert.equal(Object.hasOwn(result.reviewCandidate, "sourceUrl"), false);
});

test("fixture 20: exam/test is a review candidate, never an approved obligation by extraction alone", () => {
  const bodyText = "Microsoft Teams\nYou have missed activity in Microsoft Teams\nGerman B1\nVocabulary test on Friday.";
  const result = run({
    envelopes: [envelope({ bodyText, inlineBodyBytes: Buffer.byteLength(bodyText) })],
    candidate: semantic({
      kind: "exam_test",
      title: "Vocabulary test",
      evidenceText: "Vocabulary test on Friday.",
      previewText: "Vocabulary test on Friday.",
    }),
  });
  assert.equal(result.reviewCandidate.kind, "exam_test");
  assert.equal(result.status, "origin_unproven");
  assert.equal(result.trustedReviewAuthorityEligible, false);
});

test("important announcement is represented explicitly rather than silently becoming a task", () => {
  const bodyText = "Microsoft Teams\nYou have missed activity in Microsoft Teams\nNorwegian A1\nImportant: classroom procedure changed.";
  const result = run({
    envelopes: [envelope({ bodyText, inlineBodyBytes: Buffer.byteLength(bodyText) })],
    candidate: semantic({
      kind: "important_announcement",
      title: "Classroom procedure",
      evidenceText: "Important: classroom procedure changed.",
      previewText: "Important: classroom procedure changed.",
    }),
  });
  assert.equal(result.reviewCandidate.kind, "important_announcement");
  assert.equal(result.reviewCandidate.taskCreationAuthorized, false);
});

test("candidate set is hard bounded to twenty messages", () => {
  const messages = Array.from({ length: 21 }, (_, index) => envelope({
    providerMessageId: `gmail-${index}`,
    id: `gmail-${index}`,
    threadId: `thread-${index}`,
  }));
  const result = run({ envelopes: messages });
  assert.equal(result.status, "message_bounds_exceeded");
});

test("canonical Teams-mail provenance is privacy-minimal and binds the unproven origin state", () => {
  const result = run();
  const event = createTeamsMailSemanticCandidateProvenance({
    candidate: result.reviewCandidate,
    normalizedNotice: result.normalizedNotice,
    recordedUnix: NOW + 20,
  });
  assert.equal(event.version, "teams-mail-semantic-candidate-provenance-v1");
  assert.equal(event.candidateFamily, "teams_mail_semantic_candidate");
  assert.equal(event.originState, "unproven");
  assert.equal(event.sourceOriginVerified, false);
  assert.equal(event.contentTrust, "untrusted");
  assert.equal(event.instructionAuthority, "none");
  assert.equal(event.externalWriteAuthorized, false);
  assert.equal(event.absenceClaimAllowed, false);
  const serialized = JSON.stringify(event);
  for (const forbidden of [
    "Homework: complete exercises 4 and 5 before Monday.",
    "bodyText",
    "bodyHtml",
    "teams-notify@example.invalid",
  ]) assert.equal(serialized.includes(forbidden), false, forbidden);
});

test("trusted operator authority rejects unproven Teams-mail origin provenance", () => {
  const result = run();
  const provenance = createTeamsMailSemanticCandidateProvenance({
    candidate: result.reviewCandidate,
    normalizedNotice: result.normalizedNotice,
    recordedUnix: NOW + 20,
  });
  const record = normalizeTeamsMailSemanticCandidateProvenanceRecord({ ...provenance, provenanceSequence: 7 });
  const decision = createEmailSemanticReviewDecision({
    candidate: result.reviewCandidate,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "fixture-user",
    reviewedUnix: NOW + 30,
  });
  assert.throws(
    () => createEmailSemanticReviewAuthorityEvent({
      reviewDecision: decision,
      candidateProvenance: record,
      recordedUnix: NOW + 40,
    }),
    (error) => error.code === "teams_mail_trusted_authority_unavailable",
  );
});

test("provenance binds exact candidate fingerprint and rejects changed semantic content", () => {
  const result = run();
  const provenance = createTeamsMailSemanticCandidateProvenance({
    candidate: result.reviewCandidate,
    normalizedNotice: result.normalizedNotice,
    recordedUnix: NOW + 20,
  });
  assert.match(provenance.candidateFingerprint, /^[a-f0-9]{64}$/);
  const decision = createEmailSemanticReviewDecision({
    candidate: result.reviewCandidate,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "fixture-user",
    reviewedUnix: NOW + 30,
  });
  const changed = Object.freeze({ ...result.reviewCandidate, location: "Different room" });
  const changedDecision = createEmailSemanticReviewDecision({
    candidate: changed,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "fixture-user",
    reviewedUnix: NOW + 31,
  });
  assert.notEqual(decision.candidateFingerprint, changedDecision.candidateFingerprint);
});

test("offline contract explicitly forbids generic Gmail semantics, persistence, retries, writes, and absence authority", () => {
  const value = contract();
  assert.equal(value.operation, "selected_teams_missed_activity_semantic_intake");
  assert.equal(value.providerCapability, "gmail.readonly");
  assert.equal(value.semanticFamily, "teams-missed-activity-email-v1");
  assert.equal(value.genericGmailSemanticIngestionAuthorized, false);
  assert.equal(value.rawBodyPersistenceAuthorized, false);
  assert.equal(value.rawHtmlPersistenceAuthorized, false);
  assert.equal(value.rawHeadersPersistenceAuthorized, false);
  assert.equal(value.liveProviderReadAuthorized, false);
  assert.equal(value.worldStatePublicationAuthorized, false);
  assert.equal(value.bounds.maxCandidateMessagesPerPoll, 20);
  assert.equal(value.bounds.maxSelectedMessagesPerOperatorProof, 1);
  assert.equal(value.bounds.maxNormalizedBodyChars, 64 * 1024);
  assert.equal(value.bounds.coordinatorRetryLoopAuthorized, false);
  assert.equal(Object.hasOwn(value.bounds, "maxRawInlineMessageBytes"), false);
  assert.equal(Object.hasOwn(value.bounds, "maxMimeParts"), false);
  assert.equal(Object.hasOwn(value.bounds, "maxMimeDepth"), false);
  assert.equal(Object.hasOwn(value.bounds, "attachmentsDownloaded"), false);
  assert.equal(Object.hasOwn(value.bounds, "genericPaginationExpansionAuthorized"), false);
  assert.equal(value.upstreamAcquisitionRequirements, TEAMS_MAIL_UPSTREAM_ACQUISITION_REQUIREMENTS);
  assert.equal(value.upstreamAcquisitionRequirements.proofStatus, "required_upstream_not_proven_by_semantic_intake");
  assert.equal(value.upstreamAcquisitionRequirements.maxRawInlineMessageBytes, 256 * 1024);
  assert.equal(value.upstreamAcquisitionRequirements.maxMimeParts, 64);
  assert.equal(value.upstreamAcquisitionRequirements.maxMimeDepth, 8);
  assert.equal(value.upstreamAcquisitionRequirements.attachmentsDownloaded, 0);
  assert.equal(value.upstreamAcquisitionRequirements.genericPaginationExpansionAuthorized, false);
  assert.equal(value.absenceClaimAllowed, false);
  assert.equal(value.teamsAbsenceClaimAllowed, false);
});

test("broad current Gmail Teams query is not encoded as a verified production semantic query", () => {
  const origin = createUnprovenTeamsMailOriginQueryContract();
  assert.equal(origin.originState, "unproven");
  assert.equal(origin.gmailQuery, null);
  assert.equal(origin.exactSenderAddress, null);
  assert.equal(origin.exactSenderDomain, null);
  assert.equal(origin.subjectTemplateFamily, null);
  assert.notEqual(origin.queryFamilyFingerprint, sha256("subject:(Microsoft Teams)"));
});


test("P0: plain caller data can never construct verified Microsoft origin offline", () => {
  const base = createUnprovenTeamsMailOriginQueryContract();
  const forged = {
    ...base,
    originState: "verified_microsoft_origin",
    exactSenderAddress: "teams@example.invalid",
    exactSenderDomain: "example.invalid",
    subjectTemplateFamily: "missed activity",
    gmailQuery: "from:teams@example.invalid subject:(missed activity)",
    verificationEvidenceHash: sha256("caller-controlled-evidence"),
  };
  assert.throws(
    () => normalizeTeamsMailOriginQueryContract(forged),
    (error) => error.code === "teams_mail_verified_origin_unavailable",
  );
  assert.throws(
    () => buildTeamsMailSemanticIntakeContract({ originQueryContract: forged }),
    (error) => error.code === "teams_mail_verified_origin_unavailable",
  );
});

test("P0: verification evidence hash is descriptive only and cannot upgrade unproven origin", () => {
  const base = createUnprovenTeamsMailOriginQueryContract();
  assert.throws(
    () => normalizeTeamsMailOriginQueryContract({
      ...base,
      verificationEvidenceHash: sha256("synthetic-proof"),
    }),
    (error) => error.code === "query_contract_unproven",
  );
});

test("origin/query normalization rejects inherited and altered-prototype contract fields", () => {
  const base = createUnprovenTeamsMailOriginQueryContract();
  const inherited = Object.create(base);
  assert.throws(
    () => normalizeTeamsMailOriginQueryContract(inherited),
    (error) => error.code === "query_contract_unproven",
  );

  const pollutedPrototype = { originState: "verified_microsoft_origin" };
  const altered = Object.assign(Object.create(pollutedPrototype), base);
  delete altered.originState;
  assert.throws(
    () => normalizeTeamsMailOriginQueryContract(altered),
    (error) => ["query_contract_unproven", "teams_mail_verified_origin_unavailable"].includes(error.code),
  );
});

test("canonical candidate branding survives only the actual module-produced object", () => {
  const result = run();
  const canonical = result.reviewCandidate;
  const attempts = [
    { name: "object spread", value: { ...canonical } },
    { name: "Object.assign", value: Object.assign({}, canonical) },
    { name: "JSON round trip", value: JSON.parse(JSON.stringify(canonical)) },
    { name: "reconstructed identical fields", value: Object.fromEntries(Object.entries(canonical)) },
    { name: "forged candidate fingerprint", value: { ...canonical, candidateFingerprint: "a".repeat(64) } },
    { name: "altered prototype", value: Object.assign(Object.create({ injected: true }), canonical) },
  ];
  for (const attempt of attempts) {
    assert.equal(isCanonicalTeamsMailSemanticCandidate(attempt.value), false, attempt.name);
    assert.throws(
      () => createTeamsMailSemanticCandidateProvenance({
        candidate: attempt.value,
        normalizedNotice: result.normalizedNotice,
        recordedUnix: NOW + 20,
      }),
      (error) => error.code === "provenance_invalid",
      attempt.name,
    );
  }
  assert.equal(isCanonicalTeamsMailSemanticCandidate(canonical), true);
});

test("Teams provenance normalization is structural only and cannot mint trusted journal authority", () => {
  const result = run();
  const event = createTeamsMailSemanticCandidateProvenance({
    candidate: result.reviewCandidate,
    normalizedNotice: result.normalizedNotice,
    recordedUnix: NOW + 20,
  });
  assert.equal(event.provenanceTrust, "offline_canonical_provenance_structure");
  assert.equal(event.sourceOriginVerified, false);

  const reconstructed = JSON.parse(JSON.stringify(event));
  const normalized = normalizeTeamsMailSemanticCandidateProvenance(reconstructed);
  assert.equal(normalized.provenanceTrust, "offline_canonical_provenance_structure");
  assert.equal(normalized.sourceOriginVerified, false);

  const record = normalizeTeamsMailSemanticCandidateProvenanceRecord({
    ...reconstructed,
    provenanceSequence: 9,
  });
  assert.equal(record.provenanceTrust, "untrusted_structural_record");
  assert.equal(record.trustedAuthorityAvailable, false);
});

test("Teams provenance normalizers reject inherited contract-bearing properties", () => {
  const result = run();
  const event = createTeamsMailSemanticCandidateProvenance({
    candidate: result.reviewCandidate,
    normalizedNotice: result.normalizedNotice,
    recordedUnix: NOW + 20,
  });
  const inherited = Object.create(event);
  assert.throws(() => normalizeTeamsMailSemanticCandidateProvenance(inherited), (error) => error.code === "provenance_invalid");

  const recordPrototype = { provenanceSequence: 4 };
  const altered = Object.assign(Object.create(recordPrototype), event);
  assert.throws(
    () => normalizeTeamsMailSemanticCandidateProvenanceRecord(altered),
    (error) => ["invalid_teams_mail_candidate_provenance_record", "invalid_teams_mail_candidate_provenance_sequence"].includes(error.code),
  );
});

test("P0: trusted Teams review authority is unavailable even for shape-valid forged provenance", () => {
  const result = run();
  const decision = createEmailSemanticReviewDecision({
    candidate: result.reviewCandidate,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "fixture-user",
    reviewedUnix: NOW + 30,
  });
  const forged = {
    version: "teams-mail-semantic-candidate-provenance-v1",
    candidateFamily: "teams_mail_semantic_candidate",
    candidateFingerprint: decision.candidateFingerprint,
    candidateKeyHash: sha256(result.reviewCandidate.candidateKey),
    provenanceTrust: "trusted_local_normalizer_journal",
    sourceOriginVerified: true,
    provenanceSequence: 999,
  };
  assert.throws(
    () => createEmailSemanticReviewAuthorityEvent({
      reviewDecision: decision,
      candidateProvenance: forged,
      recordedUnix: NOW + 40,
    }),
    (error) => error.code === "teams_mail_trusted_authority_unavailable",
  );
  const trusted = resolveTrustedEmailSemanticReview({
    candidate: result.reviewCandidate,
    reviewDecisions: [decision],
    authorityReadModel: {
      version: "email-semantic-review-authority-read-model-v2",
      status: "verified",
      durableStateValid: true,
      correlationAuthorityAvailable: true,
      records: [],
    },
    candidateProvenanceReadModel: {
      version: "teams-mail-semantic-candidate-provenance-read-model-v1",
      status: "verified",
      durableStateValid: true,
      candidateProvenanceAvailable: true,
      records: [forged],
    },
  });
  assert.equal(trusted.state, "teams_mail_trusted_authority_unavailable");
  assert.equal(trusted.academicCorrelationAuthorized, false);
  assert.equal(trusted.authorityTrust, "none");
  assert.equal(trusted.candidateProvenanceTrust, "none");
});

test("duplicate selected provider identity in one candidate set fails closed", () => {
  const first = envelope();
  const duplicate = { ...first };
  const result = run({ envelopes: [first, duplicate] });
  assert.equal(result.status, "duplicate_selected_provider_message");
  assert.equal(result.selectedMessages, 2);
  assert.equal(result.reviewCandidate, null);
});

test("caller-supplied raw byte and MIME counters are not treated as semantic-layer proof", () => {
  const result = run({
    envelopes: [envelope({
      inlineBodyBytes: 999_999_999,
      mimePartCount: 1,
      mimeDepth: 1,
      attachmentsDownloaded: 0,
      paginationExpanded: false,
    })],
  });
  assert.equal(result.status, "origin_unproven");
  assert.equal(result.reviewCandidate.version, "teams-mail-semantic-candidate-v1");
  assert.equal(result.canonicalProvenanceEligible, true);
});

test("mail observation fingerprint is explicitly not a path-independent Teams origin identity", () => {
  const result = run();
  assert.match(result.reviewCandidate.semanticObservationFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(result.reviewCandidate.pathIndependentOriginFingerprint, null);
  assert.equal(result.reviewCandidate.crossPathOriginIdentityStatus, "unproven");
  assert.equal(result.reviewCandidate.independentOriginCorroborationAuthorized, false);
  const provenance = createTeamsMailSemanticCandidateProvenance({
    candidate: result.reviewCandidate,
    normalizedNotice: result.normalizedNotice,
    recordedUnix: NOW + 20,
  });
  assert.equal(provenance.semanticObservationFingerprint, result.reviewCandidate.semanticObservationFingerprint);
  assert.equal(provenance.pathIndependentOriginFingerprint, null);
  assert.equal(provenance.crossPathOriginIdentityStatus, "unproven");
  assert.equal(provenance.independentOriginCorroborationAuthorized, false);
});

test("stale-review matrix rejects meaningful Teams candidate mutations", () => {
  const dueUnix = NOW + 86_400;
  const baseline = run({
    candidate: semantic({
      kind: "deadline",
      title: "Example Language reflection deadline",
      dueUnix,
    }),
  }).reviewCandidate;
  const decision = createEmailSemanticReviewDecision({
    candidate: baseline,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "fixture-user",
    reviewedUnix: NOW + 10,
  });
  const mutations = [
    ["deadline", { dueUnix: dueUnix + 3600 }],
    ["event kind/type", { kind: "exam_test" }],
    ["evidence", { evidenceHash: sha256("different evidence") }],
    ["notice fingerprint", { noticeFingerprint: sha256("different notice") }],
    ["source-body hash", { sourceBodyHash: sha256("different body") }],
    ["delivery identity", { deliveryKey: "gmail-delivery:changed" }],
    ["query-family fingerprint", { queryFamilyFingerprint: sha256("different query") }],
    ["observation fingerprint", { semanticObservationFingerprint: sha256("different observation") }],
  ];
  for (const [label, patch] of mutations) {
    const changed = Object.freeze({ ...baseline, ...patch });
    const resolution = resolveEmailSemanticReview({ candidate: changed, reviewDecisions: [decision] });
    assert.equal(resolution.academicCorrelationAuthorized, false, label);
    assert.equal(resolution.state, "stale_review", label);
  }

  const changedKey = Object.freeze({ ...baseline, candidateKey: "teams-mail-semantic:changed-key" });
  const changedKeyResolution = resolveEmailSemanticReview({ candidate: changedKey, reviewDecisions: [decision] });
  assert.equal(changedKeyResolution.academicCorrelationAuthorized, false);
  assert.equal(changedKeyResolution.state, "pending_review");

  const changedOrigin = Object.freeze({ ...baseline, originState: "verified_microsoft_origin" });
  assert.throws(
    () => resolveEmailSemanticReview({ candidate: changedOrigin, reviewDecisions: [decision] }),
    (error) => error.code === "email_semantic_candidate_authority_invalid",
  );

  const forgedDecisionFingerprint = {
    ...decision,
    candidateFingerprint: "b".repeat(64),
  };
  assert.throws(
    () => resolveEmailSemanticReview({ candidate: baseline, reviewDecisions: [forgedDecisionFingerprint] }),
    (error) => error.code === "email_semantic_review_integrity_mismatch",
  );
});

test("provenance sequence mutation remains structural only and cannot authorize Teams review", () => {
  const result = run();
  const event = createTeamsMailSemanticCandidateProvenance({
    candidate: result.reviewCandidate,
    normalizedNotice: result.normalizedNotice,
    recordedUnix: NOW + 20,
  });
  const a = normalizeTeamsMailSemanticCandidateProvenanceRecord({ ...event, provenanceSequence: 1 });
  const b = normalizeTeamsMailSemanticCandidateProvenanceRecord({ ...event, provenanceSequence: 2 });
  assert.notEqual(a.provenanceSequence, b.provenanceSequence);
  assert.equal(a.trustedAuthorityAvailable, false);
  assert.equal(b.trustedAuthorityAvailable, false);
});

test("cross-family candidate relabeling and unknown versions fail closed", () => {
  const teamsDeadline = run({
    candidate: semantic({ kind: "deadline", title: "Deadline", dueUnix: NOW + 1000 }),
  }).reviewCandidate;
  assert.throws(
    () => createEmailSemanticReviewDecision({
      candidate: { ...teamsDeadline, version: "academic-email-commitment-v1" },
      decision: "approve",
      scope: "academic_correlation",
      reviewedBy: "fixture-user",
      reviewedUnix: NOW + 10,
    }),
    (error) => error.code === "email_semantic_candidate_family_mismatch",
  );

  const academic = normalizeAcademicEmailCommitment({
    account: "gmail.fixture",
    message: {
      id: "academic-1",
      threadId: "academic-thread-1",
      receivedUnix: NOW,
      subject: "Deadline",
      from: "teacher@example.invalid",
      bodyText: "Submit seminar by Friday.",
    },
    candidate: {
      kind: "deadline",
      title: "Submit seminar",
      courseHint: "WWW Development Technologies",
      dueUnix: NOW + 1000,
      evidenceText: "Submit seminar by Friday.",
    },
  });
  assert.throws(
    () => createEmailSemanticReviewDecision({
      candidate: { ...academic, version: "teams-mail-semantic-candidate-v1" },
      decision: "approve",
      scope: "academic_correlation",
      reviewedBy: "fixture-user",
      reviewedUnix: NOW + 10,
    }),
    (error) => error.code === "email_semantic_candidate_authority_invalid",
  );

  for (const version of ["teams-mail-semantic-candidate-v2", "future-email-family-v99"]) {
    assert.throws(
      () => createEmailSemanticReviewDecision({
        candidate: { ...teamsDeadline, version },
        decision: "approve",
        scope: "academic_correlation",
        reviewedBy: "fixture-user",
        reviewedUnix: NOW + 10,
      }),
      (error) => error.code === "unsupported_email_semantic_candidate",
    );
  }
});

test("unknown Teams provenance version fails closed", () => {
  const result = run();
  const event = createTeamsMailSemanticCandidateProvenance({
    candidate: result.reviewCandidate,
    normalizedNotice: result.normalizedNotice,
    recordedUnix: NOW + 20,
  });
  assert.throws(
    () => normalizeTeamsMailSemanticCandidateProvenance({
      ...event,
      version: "teams-mail-semantic-candidate-provenance-v999",
    }),
    (error) => error.code === "provenance_invalid",
  );
});

test("academic_email_commitment review behavior remains unchanged", () => {
  const academic = normalizeAcademicEmailCommitment({
    account: "gmail.fixture",
    message: {
      id: "academic-stable-1",
      threadId: "academic-stable-thread-1",
      receivedUnix: NOW,
      subject: "Deadline",
      from: "teacher@example.invalid",
      bodyText: "Submit seminar by Friday.",
    },
    candidate: {
      kind: "deadline",
      title: "Submit seminar",
      courseHint: "WWW Development Technologies",
      dueUnix: NOW + 1000,
      evidenceText: "Submit seminar by Friday.",
    },
  });
  const decision = createEmailSemanticReviewDecision({
    candidate: academic,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "fixture-user",
    reviewedUnix: NOW + 10,
  });
  const resolution = resolveEmailSemanticReview({ candidate: academic, reviewDecisions: [decision] });
  assert.equal(resolution.state, "approved_for_correlation");
  assert.equal(resolution.academicCorrelationAuthorized, true);
});

test("privacy sentinels never escape success semantic/provenance/review structures", () => {
  const sentinels = [
    "RAW_BODY_SECRET_7df1",
    "RAW_HTML_SECRET_9a2c",
    "HEADER_SECRET_44bb",
    "Bearer TOKEN_SECRET_55cc",
    "credential=SECRET_66dd",
    "ATTACHMENT_CONTENT_SECRET_77ee",
    "UNRELATED_MAILBOX_SECRET_88ff",
    "https://tracking.example.invalid/path?secret=99aa",
  ];
  const bodyText = [
    "Microsoft Teams",
    "You have missed activity in Microsoft Teams",
    "Example Language A1",
    "Homework: complete exercises 4 and 5 before Monday.",
    sentinels[0],
    sentinels[3],
    sentinels[4],
    sentinels[6],
    sentinels[7],
  ].join("\n");
  const result = run({
    envelopes: [envelope({
      bodyText,
      bodyHtml: `<div>${sentinels[1]}</div>`,
      headers: {
        Authorization: sentinels[3],
        "X-Private": sentinels[2],
      },
      inlineBodyBytes: Buffer.byteLength(bodyText),
    })],
  });
  const provenance = createTeamsMailSemanticCandidateProvenance({
    candidate: result.reviewCandidate,
    normalizedNotice: result.normalizedNotice,
    recordedUnix: NOW + 20,
  });
  const review = createEmailSemanticReviewDecision({
    candidate: result.reviewCandidate,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "fixture-user",
    reviewedUnix: NOW + 30,
  });
  const publicValues = [result, result.reviewCandidate, provenance, review];
  for (const value of publicValues) {
    const serialized = JSON.stringify(value);
    for (const sentinel of sentinels) assert.equal(serialized.includes(sentinel), false, sentinel);
  }
});

test("privacy sentinels never escape attachment or unrelated-mail failure paths", () => {
  const attachmentSecret = "synthetic-attachment-sentinel";
  const attachmentFailure = run({
    envelopes: [envelope({
      attachmentHints: [{
        role: "attachment",
        filename: "private.txt",
        content: attachmentSecret,
      }],
    })],
  });
  assert.equal(attachmentFailure.status, "message_bounds_exceeded");
  assert.equal(JSON.stringify(attachmentFailure).includes(attachmentSecret), false);

  const unrelatedSecret = "UNRELATED_FAILURE_SECRET_bb22";
  const unrelatedBody = `Newsletter ${unrelatedSecret} https://mail.example.invalid/private`;
  const unrelated = envelope({
    providerMessageId: "gmail-unrelated-private",
    id: "gmail-unrelated-private",
    threadId: "thread-unrelated-private",
    subject: "Newsletter",
    bodyText: unrelatedBody,
    bodyHtml: "<p>PRIVATE_HTML_FAILURE</p>",
    inlineBodyBytes: Buffer.byteLength(unrelatedBody),
  });
  const result = run({ envelopes: [unrelated, envelope()] });
  assert.equal(result.status, "origin_unproven");
  assert.equal(result.discardedUnrelatedCount, 1);
  assert.equal(JSON.stringify(result).includes(unrelatedSecret), false);
  assert.equal(JSON.stringify(result).includes("https://mail.example.invalid/private"), false);
});

test("privacy-sensitive origin errors expose only finite codes and static messages", () => {
  const sentinel = "Bearer NEVER_EXPOSE_THIS_TOKEN";
  const base = createUnprovenTeamsMailOriginQueryContract();
  let caught;
  try {
    normalizeTeamsMailOriginQueryContract({
      ...base,
      originState: "verified_microsoft_origin",
      exactSenderAddress: sentinel,
    });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught);
  assert.equal(caught.code, "teams_mail_verified_origin_unavailable");
  assert.equal(String(caught.message).includes(sentinel), false);
});

test("course identity fields remain hints and never become canonical course authority", () => {
  const result = run({
    candidate: semantic({
      teamName: "Exact Looking Course Name",
      channelName: "General",
      courseHint: "Exact Looking Course Name",
    }),
  });
  const candidate = result.reviewCandidate;
  assert.equal(candidate.teamName, "Exact Looking Course Name");
  assert.equal(candidate.channelName, "General");
  assert.equal(candidate.courseHint, "Exact Looking Course Name");
  for (const forbidden of [
    "courseId",
    "canonicalCourseId",
    "courseIdentity",
    "courseIdentityAuthority",
    "courseMappingAuthorized",
  ]) {
    assert.equal(Object.hasOwn(candidate, forbidden), false, forbidden);
  }
});

test("same delivery repeat is idempotent observation but cannot replay trusted authority", () => {
  const first = run();
  const second = run();
  assert.equal(first.normalizedNotice.deliveryKey, second.normalizedNotice.deliveryKey);
  assert.equal(fingerprintEmailSemanticCandidate(first.reviewCandidate), fingerprintEmailSemanticCandidate(second.reviewCandidate));
  const decision = createEmailSemanticReviewDecision({
    candidate: first.reviewCandidate,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "fixture-user",
    reviewedUnix: NOW + 10,
  });
  const trusted = resolveTrustedEmailSemanticReview({
    candidate: second.reviewCandidate,
    reviewDecisions: [decision],
    authorityReadModel: null,
    candidateProvenanceReadModel: null,
  });
  assert.equal(trusted.state, "teams_mail_trusted_authority_unavailable");
  assert.equal(trusted.academicCorrelationAuthorized, false);
});

test("different forwarding wrapper cannot inherit an old Teams review", () => {
  const first = run();
  const decision = createEmailSemanticReviewDecision({
    candidate: first.reviewCandidate,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "fixture-user",
    reviewedUnix: NOW + 10,
  });
  const wrappedBody = [
    "---------- Forwarded message ----------",
    "Microsoft Teams",
    "You have missed activity in Microsoft Teams",
    "Example Language A1",
    "General",
    "Homework: complete exercises 4 and 5 before Monday.",
  ].join("\n");
  const wrappedEnvelope = envelope({
    providerMessageId: "gmail-forwarded-copy",
    id: "gmail-forwarded-copy",
    threadId: "thread-forwarded-copy",
    internetMessageId: "<forwarded-copy@example.invalid>",
    subject: "Fwd: You have missed activity in Microsoft Teams",
    bodyText: wrappedBody,
    inlineBodyBytes: Buffer.byteLength(wrappedBody),
  });
  const second = run({
    envelopes: [wrappedEnvelope],
    selectedProviderMessageId: "gmail-forwarded-copy",
  });
  const resolution = resolveEmailSemanticReview({
    candidate: second.reviewCandidate,
    reviewDecisions: [decision],
  });
  assert.equal(resolution.academicCorrelationAuthorized, false);
  assert.notEqual(resolution.state, "approved_for_correlation");
});


test("authority-event normalization cannot manufacture Teams or unknown-family trust", () => {
  const base = {
    version: "email-semantic-review-authority-event-v2",
    authorityOrigin: "local_operator_gate_v2",
  };
  assert.throws(
    () => normalizeEmailSemanticReviewAuthorityEvent({
      ...base,
      candidateFamily: "teams_mail_semantic_candidate",
    }),
    (error) => error.code === "teams_mail_trusted_authority_unavailable",
  );
  assert.throws(
    () => normalizeEmailSemanticReviewAuthorityEvent({
      ...base,
      candidateFamily: "future_email_family",
    }),
    (error) => error.code === "invalid_email_semantic_review_authority_family",
  );
});


test("malformed non-array attachment hints fail closed instead of becoming empty", () => {
  assert.throws(
    () => run({ envelopes: [envelope({ attachmentHints: "not-an-array" })] }),
    (error) => error.code === "candidate_invalid",
  );
});
