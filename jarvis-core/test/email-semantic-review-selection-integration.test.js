import assert from "node:assert/strict";
import test from "node:test";
import { sha256 } from "../src/canonical.js";
import { createCourseExternalRefs } from "../src/academic/context-correlation.js";
import {
  createEmailSemanticReviewDecision,
  selectEmailSemanticCandidatesForAcademicCorrelation,
} from "../src/academic/email-semantic-review.js";

function candidate() {
  return {
    version: "academic-email-commitment-v1",
    candidateKey: "selector-integration-1",
    account: "gmail.test",
    receivedUnix: 1_000,
    subjectHash: sha256("Deadline changed"),
    senderDomain: "vu.lt",
    senderAddressHash: sha256("teacher@vu-lt.example.test"),
    kind: "deadline",
    title: "Submit seminar task",
    courseHint: "WWW Development Technologies",
    location: null,
    dueUnix: 2_000,
    startsUnix: null,
    endsUnix: null,
    evidenceHash: sha256("submit by Friday"),
    sourceBodyHash: sha256("body"),
    sourceUrls: [],
    extractionReason: "explicit deadline",
    reviewState: "needs_review",
    contentTrust: "untrusted",
    instructionAuthority: "none",
    taskCreated: false,
    externalWriteAuthorized: false,
  };
}

test("transient semantic selection preserves review evidence but cannot bypass trusted authority at correlation sink", () => {
  const item = candidate();
  const decision = createEmailSemanticReviewDecision({
    candidate: item,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "fixture-user-explicit",
    reviewedUnix: 1_100,
  });
  const selected = selectEmailSemanticCandidatesForAcademicCorrelation({
    candidates: [item],
    reviewDecisions: [decision],
  });
  assert.equal(selected.summary.authorized, 1);
  assert.equal(selected.authorized[0].reviewDecision.reviewDecisionKey, decision.reviewDecisionKey);
  assert.equal(selected.authorized[0].review.state, "approved_for_correlation");

  assert.throws(() => createCourseExternalRefs({
    emailCommitments: selected.authorized,
  }), (error) => error.code === "email_semantic_review_authority_required");
});
