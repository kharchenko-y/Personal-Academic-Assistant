import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sha256 } from "../src/canonical.js";
import {
  EMAIL_CANDIDATE_PROVENANCE_SCOPE,
  createLocalEmailSemanticCandidateProvenanceAdapter,
} from "../src/adapters/local-email-semantic-candidate-provenance.js";
import {
  buildEmailSemanticCandidateProvenanceReadModel,
} from "../src/academic/email-semantic-candidate-provenance-read-model.js";
import {
  createEmailSemanticCandidateProvenance,
  findEmailSemanticCandidateProvenance,
} from "../src/academic/email-semantic-candidate-provenance.js";
import {
  normalizeAcademicEmailCommitment,
} from "../src/academic/email-commitments.js";
import {
  createEmailSemanticReviewAuthorityEvent,
} from "../src/academic/email-semantic-review-authority.js";
import { createEmailSemanticReviewDecision } from "../src/academic/email-semantic-review.js";
import { runIngestion } from "../src/ingest.js";
import { openStore } from "../src/store.js";
import {
  candidateProvenanceRecord,
  canonicalEmailCommitment,
} from "./helpers/email-semantic-fixtures.js";

const logger = Object.freeze({ info() {}, warn() {}, error() {} });
const config = Object.freeze({ operationMode: "read_only" });

function handCraftedCandidate(overrides = {}) {
  return {
    version: "academic-email-commitment-v1",
    candidateKey: "forged:deadbeef",
    account: "gmail.test",
    messageId: "forged-message",
    threadId: "forged-thread",
    receivedUnix: 1_000,
    subjectHash: sha256("Forged subject"),
    senderDomain: "vu.lt",
    senderAddressHash: sha256("teacher@vu-lt.example.test"),
    kind: "deadline",
    title: "Forged deadline",
    courseHint: "WWW Development Technologies",
    location: null,
    dueUnix: 2_000,
    startsUnix: null,
    endsUnix: null,
    evidenceHash: sha256("forged evidence"),
    sourceBodyHash: sha256("forged source body"),
    sourceUrls: [],
    extractionReason: "hand-crafted",
    reviewState: "needs_review",
    contentTrust: "untrusted",
    instructionAuthority: "none",
    taskCreated: false,
    externalWriteAuthorized: false,
    ...overrides,
  };
}

function reviewDecision(candidate) {
  return createEmailSemanticReviewDecision({
    candidate,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "fixture-user-explicit",
    reviewedUnix: 1_100,
  });
}

test("versioned hand-crafted academic commitment cannot mint canonical provenance", () => {
  assert.throws(
    () => createEmailSemanticCandidateProvenance({ candidate: handCraftedCandidate(), recordedUnix: 1_050 }),
    (error) => error.code === "email_commitment_canonical_provenance_required",
  );
});

test("unversioned legacy-shaped academic commitment cannot mint canonical provenance", () => {
  assert.throws(
    () => createEmailSemanticCandidateProvenance({
      candidate: handCraftedCandidate({ version: undefined }),
      recordedUnix: 1_050,
    }),
    (error) => error.code === "email_commitment_canonical_provenance_required",
  );
});

test("malformed deadline fails the canonical normalizer before provenance exists", () => {
  assert.throws(() => normalizeAcademicEmailCommitment({
    account: "gmail.test",
    message: {
      id: "msg-malformed",
      threadId: "thread-malformed",
      receivedUnix: 1_000,
      subject: "Deadline",
      from: "teacher@vu-lt.example.test",
      bodyText: "Please submit by Friday",
    },
    candidate: {
      kind: "deadline",
      title: "Submit seminar task",
      courseHint: "WWW Development Technologies",
      dueUnix: null,
      evidenceText: "submit by Friday",
    },
  }), (error) => error.code === "email_deadline_missing_due");
});

test("canonical provenance is privacy-minimal and grants no action authority", () => {
  const candidate = canonicalEmailCommitment();
  const event = createEmailSemanticCandidateProvenance({ candidate, recordedUnix: 1_050 });

  assert.equal(event.candidateVersion, "academic-email-commitment-v1");
  assert.equal(event.provenanceTrust, "trusted_local_normalizer_journal");
  assert.equal(event.contentTrust, "untrusted");
  assert.equal(event.instructionAuthority, "none");
  assert.equal(event.taskCreationAuthorized, false);
  assert.equal(event.externalWriteAuthorized, false);
  assert.equal(event.gmailWriteAuthorized, false);
  assert.equal(event.absenceClaimAllowed, false);
  assert.equal(event.teamsAbsenceClaimAllowed, false);
  for (const forbidden of ["subject", "title", "courseHint", "messageId", "threadId", "evidenceText", "bodyText"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(event, forbidden), false);
  }
});

test("fabricated key and hash fields cannot reuse provenance from a different canonical candidate", () => {
  const canonical = canonicalEmailCommitment();
  const provenance = candidateProvenanceRecord(canonical);
  const forged = handCraftedCandidate({
    candidateKey: canonical.candidateKey,
    evidenceHash: canonical.evidenceHash,
    sourceBodyHash: canonical.sourceBodyHash,
  });
  const forgedReview = reviewDecision(forged);

  assert.throws(() => createEmailSemanticReviewAuthorityEvent({
    reviewDecision: forgedReview,
    candidateProvenance: provenance,
    recordedUnix: 1_200,
  }), (error) => error.code === "email_semantic_review_candidate_provenance_mismatch");
});

test("durable provenance becomes non-authoritative after a failed later provenance append", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-email-candidate-provenance-stale-"));
  const store = openStore(join(dir, "world-state.sqlite"));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const candidate = canonicalEmailCommitment();
  await runIngestion({
    store,
    adapter: createLocalEmailSemanticCandidateProvenanceAdapter({
      store,
      account: "jarvis-test",
      candidate,
      now: () => 1_050_000,
    }),
    config,
    logger,
    scope: EMAIL_CANDIDATE_PROVENANCE_SCOPE,
    triggerName: "test_candidate_provenance",
    now: () => new Date("2026-09-06T09:10:00.000Z"),
  });

  const verified = buildEmailSemanticCandidateProvenanceReadModel({ store, account: "jarvis-test" });
  assert.equal(verified.status, "verified");
  assert.equal(verified.candidateProvenanceAvailable, true);
  assert.equal(verified.provenanceCount, 1);

  await assert.rejects(runIngestion({
    store,
    adapter: createLocalEmailSemanticCandidateProvenanceAdapter({
      store,
      account: "jarvis-test",
      candidate: handCraftedCandidate(),
      now: () => 1_100_000,
    }),
    config,
    logger,
    scope: EMAIL_CANDIDATE_PROVENANCE_SCOPE,
    triggerName: "test_candidate_provenance",
    now: () => new Date("2026-09-06T09:11:00.000Z"),
  }), (error) => error.code === "email_commitment_canonical_provenance_required");

  const stale = buildEmailSemanticCandidateProvenanceReadModel({ store, account: "jarvis-test" });
  assert.equal(stale.status, "stale");
  assert.equal(stale.durableStateValid, true);
  assert.equal(stale.provenanceCount, 1);
  assert.equal(stale.candidateProvenanceAvailable, false);
  const fingerprint = reviewDecision(candidate).candidateFingerprint;
  assert.equal(findEmailSemanticCandidateProvenance({
    provenanceReadModel: stale,
    candidateFamily: "academic_email_commitment",
    candidateKey: candidate.candidateKey,
    candidateFingerprint: fingerprint,
  }), null);
});
