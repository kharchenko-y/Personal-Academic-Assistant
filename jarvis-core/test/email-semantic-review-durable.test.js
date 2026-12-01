import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sha256 } from "../src/canonical.js";
import {
  EMAIL_CANDIDATE_PROVENANCE_SCOPE,
  createLocalEmailSemanticCandidateProvenanceAdapter,
} from "../src/adapters/local-email-semantic-candidate-provenance.js";
import {
  EMAIL_REVIEW_AUTHORITY_MODE,
  EMAIL_REVIEW_ENTITY_TYPE,
  EMAIL_REVIEW_SCOPE,
  EMAIL_REVIEW_SOURCE,
  createLocalEmailSemanticReviewsAdapter,
} from "../src/adapters/local-email-semantic-reviews.js";
import {
  EMAIL_REVIEW_AUTHORITY_SCOPE,
  createLocalEmailSemanticReviewAuthorityAdapter,
} from "../src/adapters/local-email-semantic-review-authority.js";
import {
  buildEmailSemanticCandidateProvenanceReadModel,
} from "../src/academic/email-semantic-candidate-provenance-read-model.js";
import {
  findEmailSemanticCandidateProvenance,
} from "../src/academic/email-semantic-candidate-provenance.js";
import { buildEmailSemanticReviewAuthorityReadModel } from "../src/academic/email-semantic-review-authority-read-model.js";
import {
  buildEmailSemanticReviewReadModel,
  selectDurablyReviewedEmailCandidatesForAcademicCorrelation,
} from "../src/academic/email-semantic-review-read-model.js";
import { createEmailSemanticReviewDecision } from "../src/academic/email-semantic-review.js";
import { createCourseExternalRefs } from "../src/academic/context-correlation.js";
import { runIngestion } from "../src/ingest.js";
import { openStore } from "../src/store.js";
import { canonicalEmailCommitment } from "./helpers/email-semantic-fixtures.js";

const logger = Object.freeze({ info() {}, warn() {}, error() {} });
const config = Object.freeze({ operationMode: "read_only" });

function candidate(overrides = {}) {
  return {
    version: "academic-email-commitment-v1",
    candidateKey: "email-deadline-1",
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
    sourceBodyHash: sha256("source body"),
    sourceUrls: [],
    extractionReason: "explicit deadline",
    reviewState: "needs_review",
    contentTrust: "untrusted",
    instructionAuthority: "none",
    taskCreated: false,
    externalWriteAuthorized: false,
    ...overrides,
  };
}

function reviewDecision(item = candidate(), reviewedUnix = 1_100) {
  return createEmailSemanticReviewDecision({
    candidate: item,
    decision: "approve",
    scope: "academic_correlation",
    reviewedBy: "fixture-user-explicit",
    reviewedUnix,
    reason: "Verified against source evidence",
  });
}

function writeReviewDocument(filePath, decisions) {
  writeFileSync(filePath, JSON.stringify({
    version: 1,
    authorityMode: EMAIL_REVIEW_AUTHORITY_MODE,
    decisions,
  }, null, 2));
}

async function ingestReviewDocument({ store, filePath, account = "jarvis-test", now = () => 1_200_000 } = {}) {
  return runIngestion({
    store,
    adapter: createLocalEmailSemanticReviewsAdapter({ filePath, account, now }),
    config,
    logger,
    scope: EMAIL_REVIEW_SCOPE,
    triggerName: "test_email_semantic_reviews",
    now: () => new Date("2026-09-06T06:00:00.000Z"),
  });
}

async function ingestCandidateProvenance({ store, candidate: item, account = "jarvis-test" } = {}) {
  await runIngestion({
    store,
    adapter: createLocalEmailSemanticCandidateProvenanceAdapter({
      store,
      account,
      candidate: item,
      now: () => 1_225_000,
    }),
    config,
    logger,
    scope: EMAIL_CANDIDATE_PROVENANCE_SCOPE,
    triggerName: "test_email_semantic_candidate_provenance",
    now: () => new Date("2026-09-06T06:00:30.000Z"),
  });
  const model = buildEmailSemanticCandidateProvenanceReadModel({ store, account });
  const fingerprint = reviewDecision(item).candidateFingerprint;
  const record = findEmailSemanticCandidateProvenance({
    provenanceReadModel: model,
    candidateFamily: "academic_email_commitment",
    candidateKey: item.candidateKey,
    candidateFingerprint: fingerprint,
  });
  assert.ok(record);
  return Object.freeze({ model, record });
}

async function ingestReviewAuthority({ store, decision, candidateProvenance, account = "jarvis-test" } = {}) {
  return runIngestion({
    store,
    adapter: createLocalEmailSemanticReviewAuthorityAdapter({
      store,
      account,
      reviewDecision: decision,
      candidateProvenance,
      now: () => 1_250_000,
    }),
    config,
    logger,
    scope: EMAIL_REVIEW_AUTHORITY_SCOPE,
    triggerName: "test_email_semantic_review_authority",
    now: () => new Date("2026-09-06T06:01:00.000Z"),
  });
}

test("durable review decisions are integrity evidence only until canonical provenance and separate trusted authority are verified", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-email-review-"));
  let store = null;
  t.after(() => {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const filePath = join(dir, "reviews.json");
  const dbPath = join(dir, "world-state.sqlite");
  const reviewedCandidate = canonicalEmailCommitment();
  const decision = reviewDecision(reviewedCandidate);
  writeReviewDocument(filePath, [decision]);

  store = openStore(dbPath);
  const result = await ingestReviewDocument({ store, filePath });
  assert.equal(result.status, "verified");

  const model = buildEmailSemanticReviewReadModel({ store, account: "jarvis-test" });
  assert.equal(model.status, "verified");
  assert.equal(model.durableStateValid, true);
  assert.equal(model.decisionCount, 1);
  assert.equal(model.decisionIntegrityAvailable, true);
  assert.equal(model.correlationAuthorityAvailable, false);
  assert.equal(model.authorityMode, EMAIL_REVIEW_AUTHORITY_MODE);
  assert.deepEqual(model.contractFailureCodes, []);
  assert.equal(model.limitations.some((item) => item.code === "trusted_review_authority_required"), true);

  const pendingCandidate = candidate({
    candidateKey: "email-deadline-2",
    title: "Other deadline",
    evidenceHash: sha256("other evidence"),
  });
  const blockedWithoutAuthority = selectDurablyReviewedEmailCandidatesForAcademicCorrelation({
    candidates: [reviewedCandidate, pendingCandidate],
    reviewReadModel: model,
  });
  assert.equal(blockedWithoutAuthority.summary.authorized, 0);
  assert.equal(blockedWithoutAuthority.summary.blocked, 2);
  assert.deepEqual(blockedWithoutAuthority.blocked[0].limitationCodes, ["trusted_review_authority_not_verified"]);

  const provenance = await ingestCandidateProvenance({ store, candidate: reviewedCandidate });
  await ingestReviewAuthority({ store, decision, candidateProvenance: provenance.record });
  const authorityModel = buildEmailSemanticReviewAuthorityReadModel({ store, account: "jarvis-test" });
  assert.equal(authorityModel.status, "verified");
  assert.equal(authorityModel.correlationAuthorityAvailable, true);
  assert.equal(authorityModel.orderingAuthority, "authority_sequence");

  const selected = selectDurablyReviewedEmailCandidatesForAcademicCorrelation({
    candidates: [reviewedCandidate, pendingCandidate],
    reviewReadModel: model,
    authorityReadModel: authorityModel,
    candidateProvenanceReadModel: provenance.model,
  });
  assert.equal(selected.summary.authorized, 1);
  assert.equal(selected.summary.blocked, 1);
  assert.equal(selected.authorized[0].reviewDecision.reviewDecisionKey, decision.reviewDecisionKey);
  assert.equal(selected.authorized[0].candidateProvenance.provenanceEventKey, provenance.record.provenanceEventKey);
  assert.equal(selected.authorized[0].reviewAuthority.reviewDecisionKey, decision.reviewDecisionKey);
  assert.equal(selected.authorized[0].review.state, "approved_for_correlation");
  assert.equal(selected.trustedReviewAuthorityRequired, true);
  assert.equal(selected.canonicalCandidateProvenanceRequired, true);
  assert.equal(selected.externalWriteAuthorized, false);

  const refs = createCourseExternalRefs({
    emailCommitments: selected.authorized,
    emailReviewAuthority: authorityModel,
    emailCandidateProvenance: provenance.model,
  });
  assert.equal(refs.length, 1);
  assert.equal(refs[0].refKey, `email:${reviewedCandidate.candidateKey}`);
  assert.equal(refs[0].courseName, "WWW Development Technologies");
});

test("a failed later local review read makes retained decisions unavailable even if old data remains durable", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-email-review-stale-"));
  let store = null;
  t.after(() => {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const filePath = join(dir, "reviews.json");
  const dbPath = join(dir, "world-state.sqlite");
  const reviewedCandidate = candidate();
  writeReviewDocument(filePath, [reviewDecision(reviewedCandidate)]);

  store = openStore(dbPath);
  await ingestReviewDocument({ store, filePath });
  writeFileSync(filePath, "{not-json", "utf8");
  await assert.rejects(
    ingestReviewDocument({ store, filePath, now: () => 1_300_000 }),
    (error) => error.code === "invalid_email_semantic_review_document",
  );

  const model = buildEmailSemanticReviewReadModel({ store, account: "jarvis-test" });
  assert.equal(model.status, "stale");
  assert.equal(model.durableStateValid, true);
  assert.equal(model.decisionCount, 1);
  assert.equal(model.decisionIntegrityAvailable, false);
  assert.equal(model.correlationAuthorityAvailable, false);
  assert.equal(model.limitations.some((item) => item.code === "email_semantic_reviews_stale"), true);

  const selected = selectDurablyReviewedEmailCandidatesForAcademicCorrelation({
    candidates: [reviewedCandidate],
    reviewReadModel: model,
  });
  assert.equal(selected.summary.authorized, 0);
  assert.equal(selected.blocked[0].state, "review_source_unavailable");
  assert.deepEqual(selected.blocked[0].limitationCodes, ["review_source_not_verified"]);
});

test("durable read model fails closed on content hash or evidence tampering", () => {
  const item = candidate();
  const decision = reviewDecision(item);
  const identity = {
    sourceType: EMAIL_REVIEW_SOURCE,
    sourceAccount: "jarvis-test",
    scope: EMAIL_REVIEW_SCOPE,
  };
  const fakeStore = {
    getProjectionScope: () => ({
      status: "verified",
      lastCompleteRunId: "run-1",
      updatedAt: "2026-09-06T06:00:00.000Z",
    }),
    getCheckpoint: () => ({
      cursor: {
        document_version: 1,
        observed_unix: 1_200,
        decision_count: 1,
        authority_mode: EMAIL_REVIEW_AUTHORITY_MODE,
      },
      lastCompleteRunId: "run-1",
      updatedAt: "2026-09-06T06:00:00.000Z",
    }),
    getCurrentEntities: () => [{
      ...identity,
      entityType: EMAIL_REVIEW_ENTITY_TYPE,
      entityKey: decision.reviewDecisionKey,
      contentHash: sha256("tampered"),
      payload: decision,
      evidence: {
        source: "local_email_semantic_reviews",
        documentVersion: 1,
        authorityMode: EMAIL_REVIEW_AUTHORITY_MODE,
        reviewDecisionKey: decision.reviewDecisionKey,
        candidateFamily: decision.candidateFamily,
        candidateKeyHash: sha256(decision.candidateKey),
        reviewedUnix: decision.reviewedUnix,
        reviewedByHash: sha256(decision.reviewedBy),
      },
      lastRunId: "run-1",
      verificationStatus: "verified",
    }],
  };

  const model = buildEmailSemanticReviewReadModel({ store: fakeStore, account: "jarvis-test" });
  assert.equal(model.status, "incomplete");
  assert.equal(model.durableStateValid, false);
  assert.equal(model.decisionCount, null);
  assert.equal(model.decisionIntegrityAvailable, false);
  assert.equal(model.correlationAuthorityAvailable, false);
  assert.equal(model.contractFailureCodes.includes("review_entity_contract_invalid"), true);
});

test("duplicate or tampered decisions are rejected before durable ingestion", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-email-review-invalid-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = join(dir, "reviews.json");
  const decision = reviewDecision();

  writeReviewDocument(filePath, [decision, decision]);
  const duplicateAdapter = createLocalEmailSemanticReviewsAdapter({ filePath, account: "jarvis-test" });
  await assert.rejects(duplicateAdapter.read(), (error) => error.code === "duplicate_email_semantic_review_decision");

  writeReviewDocument(filePath, [{ ...decision, reviewedBy: "forged-reviewer" }]);
  const tamperedAdapter = createLocalEmailSemanticReviewsAdapter({ filePath, account: "jarvis-test" });
  await assert.rejects(tamperedAdapter.read(), (error) => error.code === "email_semantic_review_integrity_mismatch");
});

test("an uninitialized review source is not an empty-authority claim", () => {
  const fakeStore = {
    getProjectionScope: () => ({ status: "uninitialized", lastCompleteRunId: null, updatedAt: null }),
    getCheckpoint: () => null,
    getCurrentEntities: () => [],
  };
  const model = buildEmailSemanticReviewReadModel({ store: fakeStore, account: "jarvis-test" });
  assert.equal(model.status, "uninitialized");
  assert.equal(model.durableStateValid, true);
  assert.equal(model.decisionCount, 0);
  assert.equal(model.decisionIntegrityAvailable, false);
  assert.equal(model.correlationAuthorityAvailable, false);
  assert.equal(model.limitations.some((item) => item.code === "email_semantic_reviews_uninitialized"), true);
});
