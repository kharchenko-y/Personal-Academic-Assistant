import assert from "node:assert/strict";
import test from "node:test";
import { sha256 } from "../src/canonical.js";
import {
  EmailSemanticReviewError,
  createEmailSemanticReviewDecision,
  fingerprintEmailSemanticCandidate,
  normalizeEmailSemanticReviewDecision,
  resolveEmailSemanticReview,
  selectEmailSemanticCandidatesForAcademicCorrelation,
} from "../src/academic/email-semantic-review.js";

function commitment(overrides = {}) {
  return {
    version: "academic-email-commitment-v1",
    candidateKey: "msg-1:abc",
    account: "gmail.test",
    receivedUnix: 1000,
    subjectHash: sha256("Deadline changed"),
    senderDomain: "vu.lt",
    senderAddressHash: sha256("teacher@vu-lt.example.test"),
    kind: "deadline",
    title: "Submit seminar task",
    courseHint: "WWW Development Technologies",
    location: null,
    dueUnix: 2000,
    startsUnix: null,
    endsUnix: null,
    evidenceHash: sha256("submit by Friday"),
    sourceBodyHash: sha256("body"),
    sourceUrls: ["https://example.edu/task"],
    extractionReason: "explicit deadline",
    reviewState: "needs_review",
    contentTrust: "untrusted",
    instructionAuthority: "none",
    taskCreated: false,
    externalWriteAuthorized: false,
    ...overrides,
  };
}

function notice(overrides = {}) {
  return {
    version: "email-notice-v1",
    noticeKey: "msg-2:def",
    account: "gmail.test",
    receivedUnix: 1000,
    subjectHash: sha256("Security notice"),
    senderDomain: "vu.lt",
    senderAddressHash: sha256("noreply@vu-lt.example.test"),
    noticeClass: "account_security",
    attentionClass: "security_review",
    title: "Password expires",
    dueUnix: null,
    startsUnix: null,
    endsUnix: null,
    happenedUnix: 900,
    pointInTime: false,
    evidenceHash: sha256("password notice"),
    sourceBodyHash: sha256("notice body"),
    sourceUrls: [],
    obligation: "unknown",
    reviewState: "needs_review",
    contentTrust: "untrusted",
    instructionAuthority: "none",
    taskCreated: false,
    externalWriteAuthorized: false,
    ...overrides,
  };
}

function teamsMail(overrides = {}) {
  const change = {
    version: "academic-change-candidate-v1",
    candidateKey: "teams-change:123",
    sourceType: "teams",
    changeType: "time_change",
    courseName: "WWW Development Technologies",
    title: "Seminar",
    observedUnix: 1000,
    newStartsUnix: 3000,
    newEndsUnix: 3600,
    newDeadlineUnix: null,
    newLocation: null,
    evidenceRef: "teams-mail-evidence:abc",
    reviewState: "needs_review",
    contentTrust: "untrusted",
    externalWriteAuthorized: false,
  };
  return {
    version: "teams-missed-activity-email-v1",
    deliveryKey: "gmail-delivery:abc",
    noticeFingerprint: sha256("notice"),
    academicChangeFingerprint: sha256("change"),
    receivedUnix: 1000,
    subjectHash: sha256("Missed activity"),
    senderDomain: "email.teams.microsoft.com",
    senderAddressHash: sha256("teams@example.com"),
    forwardingMarkerObserved: true,
    teamsSignal: { signalKey: "mail_bridge:abc", contentFingerprint: sha256("signal") },
    academicChangeCandidate: change,
    evidenceHash: sha256("evidence"),
    sourceBodyHash: sha256("body"),
    sourceHtmlHash: null,
    reviewState: "needs_review",
    contentTrust: "untrusted",
    instructionAuthority: "none",
    taskCreated: false,
    externalWriteAuthorized: false,
    ...overrides,
  };
}

test("explicit approval binds academic correlation to the exact candidate fingerprint", () => {
  const candidate = commitment();
  const fingerprint = fingerprintEmailSemanticCandidate(candidate);
  const decision = createEmailSemanticReviewDecision({
    candidate,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "user-explicit",
    reviewedUnix: 1100,
    reason: "Verified against the email evidence",
  });
  assert.equal(decision.candidateFingerprint, fingerprint);
  assert.equal(decision.academicCorrelationAuthorized, true);
  assert.equal(decision.externalWriteAuthorized, false);
  const outcome = resolveEmailSemanticReview({ candidate, reviewDecisions: [decision] });
  assert.equal(outcome.state, "approved_for_correlation");
  assert.equal(outcome.academicCorrelationAuthorized, true);
  assert.equal(outcome.semanticReferenceAuthorized, true);
  assert.equal(outcome.contentTrust, "untrusted");
  assert.equal(outcome.instructionAuthority, "none");
  assert.equal(outcome.taskCreationAuthorized, false);
  assert.equal(outcome.gmailWriteAuthorized, false);
  assert.equal(outcome.absenceClaimAllowed, false);
});

test("mutating semantic content after approval invalidates the old review", () => {
  const original = commitment();
  const decision = createEmailSemanticReviewDecision({
    candidate: original,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "user-explicit",
    reviewedUnix: 1100,
  });
  const changed = commitment({ dueUnix: 1500 });
  const outcome = resolveEmailSemanticReview({ candidate: changed, reviewDecisions: [decision] });
  assert.equal(outcome.state, "stale_review");
  assert.deepEqual(outcome.limitationCodes, ["candidate_changed_since_review"]);
  assert.equal(outcome.academicCorrelationAuthorized, false);
});

test("a later rejection overrides an earlier approval", () => {
  const candidate = commitment();
  const approved = createEmailSemanticReviewDecision({
    candidate,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "user-explicit",
    reviewedUnix: 1100,
  });
  const rejected = createEmailSemanticReviewDecision({
    candidate,
    decision: "reject",
    reviewedBy: "user-explicit",
    reviewedUnix: 1200,
    reason: "Wrong course",
  });
  const outcome = resolveEmailSemanticReview({ candidate, reviewDecisions: [approved, rejected] });
  assert.equal(outcome.state, "rejected");
  assert.equal(outcome.academicCorrelationAuthorized, false);
});

test("same-time multiple review decisions fail closed as ambiguous", () => {
  const candidate = commitment();
  const approved = createEmailSemanticReviewDecision({
    candidate,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "reviewer-a",
    reviewedUnix: 1100,
  });
  const rejected = createEmailSemanticReviewDecision({
    candidate,
    decision: "reject",
    reviewedBy: "reviewer-b",
    reviewedUnix: 1100,
  });
  const outcome = resolveEmailSemanticReview({ candidate, reviewDecisions: [approved, rejected] });
  assert.equal(outcome.state, "ambiguous_review");
  assert.equal(outcome.academicCorrelationAuthorized, false);
});

test("notices can be approved only for semantic reference, not academic correlation", () => {
  const candidate = notice();
  assert.throws(() => createEmailSemanticReviewDecision({
    candidate,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "user-explicit",
    reviewedUnix: 1100,
  }), (error) => error.code === "email_semantic_review_scope_exceeded");

  const decision = createEmailSemanticReviewDecision({
    candidate,
    decision: "approve",
    scope: "semantic_reference",
    reviewedBy: "user-explicit",
    reviewedUnix: 1100,
  });
  const outcome = resolveEmailSemanticReview({ candidate, reviewDecisions: [decision] });
  assert.equal(outcome.state, "approved_for_reference");
  assert.equal(outcome.semanticReferenceAuthorized, true);
  assert.equal(outcome.academicCorrelationAuthorized, false);
});

test("Teams missed-activity academic changes can be reviewed for correlation without gaining write authority", () => {
  const candidate = teamsMail();
  const decision = createEmailSemanticReviewDecision({
    candidate,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "user-explicit",
    reviewedUnix: 1100,
  });
  const outcome = resolveEmailSemanticReview({ candidate, reviewDecisions: [decision] });
  assert.equal(outcome.state, "approved_for_correlation");
  assert.equal(outcome.academicCorrelationAuthorized, true);
  assert.equal(outcome.externalWriteAuthorized, false);
  assert.equal(outcome.teamsAbsenceClaimAllowed, false);
});

test("authority-bearing candidates fail closed before review", () => {
  assert.throws(() => fingerprintEmailSemanticCandidate(commitment({ externalWriteAuthorized: true })), (error) => {
    assert.equal(error instanceof EmailSemanticReviewError, true);
    assert.equal(error.code, "email_semantic_authority_escalation");
    return true;
  });
});

test("tampered durable review decisions fail integrity validation", () => {
  const candidate = commitment();
  const decision = createEmailSemanticReviewDecision({
    candidate,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "user-explicit",
    reviewedUnix: 1100,
  });
  const tampered = { ...decision, decision: "reject", scope: "none" };
  assert.throws(() => normalizeEmailSemanticReviewDecision(tampered), (error) => error.code === "email_semantic_review_integrity_mismatch");
});

test("correlation selection includes only explicitly approved exact snapshots", () => {
  const approvedCandidate = commitment();
  const pendingCandidate = commitment({ candidateKey: "msg-2:xyz", title: "Another deadline", evidenceHash: sha256("another") });
  const decision = createEmailSemanticReviewDecision({
    candidate: approvedCandidate,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "user-explicit",
    reviewedUnix: 1100,
  });
  const selected = selectEmailSemanticCandidatesForAcademicCorrelation({
    candidates: [approvedCandidate, pendingCandidate],
    reviewDecisions: [decision],
  });
  assert.equal(selected.summary.candidates, 2);
  assert.equal(selected.summary.authorized, 1);
  assert.equal(selected.summary.blocked, 1);
  assert.equal(selected.authorized[0].candidate.candidateKey, approvedCandidate.candidateKey);
  assert.equal(selected.blocked[0].state, "pending_review");
  assert.equal(selected.externalWriteAuthorized, false);
});
