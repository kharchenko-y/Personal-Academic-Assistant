import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  EMAIL_CANDIDATE_PROVENANCE_SCOPE,
  createLocalEmailSemanticCandidateProvenanceAdapter,
} from "../src/adapters/local-email-semantic-candidate-provenance.js";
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
import {
  buildEmailSemanticReviewAuthorityReadModel,
} from "../src/academic/email-semantic-review-authority-read-model.js";
import {
  createEmailSemanticReviewAuthorityEvent,
  resolveTrustedEmailSemanticReview,
} from "../src/academic/email-semantic-review-authority.js";
import { createEmailSemanticReviewDecision } from "../src/academic/email-semantic-review.js";
import { createCourseExternalRefs } from "../src/academic/context-correlation.js";
import { runIngestion } from "../src/ingest.js";
import { openStore } from "../src/store.js";
import {
  candidateProvenanceRecord,
  canonicalEmailCommitment,
  verifiedCandidateProvenanceModel,
} from "./helpers/email-semantic-fixtures.js";

const logger = Object.freeze({ info() {}, warn() {}, error() {} });
const config = Object.freeze({ operationMode: "read_only" });
const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, "..", "src");

function decision(item, {
  kind = "approve",
  scope = kind === "approve" ? "academic_correlation" : undefined,
  reviewedBy = "fixture-user-explicit",
  reviewedUnix = 1_100,
  reason = null,
} = {}) {
  return createEmailSemanticReviewDecision({
    candidate: item,
    decision: kind,
    ...(scope ? { scope } : {}),
    reviewedBy,
    reviewedUnix,
    ...(reason ? { reason } : {}),
  });
}

async function ingestProvenance({
  store,
  candidate,
  account = "jarvis-test",
  provenanceNowMs = 1_050_000,
  ingestionIso = "2026-09-06T08:00:00.000Z",
} = {}) {
  await runIngestion({
    store,
    adapter: createLocalEmailSemanticCandidateProvenanceAdapter({
      store,
      account,
      candidate,
      now: () => provenanceNowMs,
    }),
    config,
    logger,
    scope: EMAIL_CANDIDATE_PROVENANCE_SCOPE,
    triggerName: "test_email_semantic_candidate_provenance",
    now: () => new Date(ingestionIso),
  });
  const model = buildEmailSemanticCandidateProvenanceReadModel({ store, account });
  const fingerprint = decision(candidate, { kind: "reject", reviewedUnix: 0 }).candidateFingerprint;
  const record = findEmailSemanticCandidateProvenance({
    provenanceReadModel: model,
    candidateFamily: "academic_email_commitment",
    candidateKey: candidate.candidateKey,
    candidateFingerprint: fingerprint,
  });
  assert.ok(record);
  return Object.freeze({ model, record });
}

async function ingestAuthority({
  store,
  reviewDecision,
  candidateProvenance,
  account = "jarvis-test",
  authorityNowMs = 1_200_000,
  ingestionIso = "2026-09-06T08:10:00.000Z",
} = {}) {
  return runIngestion({
    store,
    adapter: createLocalEmailSemanticReviewAuthorityAdapter({
      store,
      account,
      reviewDecision,
      candidateProvenance,
      now: () => authorityNowMs,
    }),
    config,
    logger,
    scope: EMAIL_REVIEW_AUTHORITY_SCOPE,
    triggerName: "test_email_semantic_review_authority",
    now: () => new Date(ingestionIso),
  });
}

function withTempStore(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const store = openStore(join(dir, "world-state.sqlite"));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

test("canonical provenance alone cannot turn fabricated user-explicit review into trusted operator authority", async (t) => {
  const store = withTempStore(t, "jarvis-email-authority-none-");
  const item = canonicalEmailCommitment();
  const fabricated = decision(item, { reviewedBy: "user-explicit" });
  const provenance = await ingestProvenance({ store, candidate: item });
  const authorityModel = buildEmailSemanticReviewAuthorityReadModel({ store, account: "jarvis-test" });

  assert.equal(provenance.model.status, "verified");
  assert.equal(authorityModel.status, "uninitialized");
  assert.equal(authorityModel.correlationAuthorityAvailable, false);
  const outcome = resolveTrustedEmailSemanticReview({
    candidate: item,
    reviewDecisions: [fabricated],
    authorityReadModel: authorityModel,
    candidateProvenanceReadModel: provenance.model,
  });
  assert.equal(outcome.state, "review_authority_unavailable");
  assert.equal(outcome.academicCorrelationAuthorized, false);

  assert.throws(() => createCourseExternalRefs({
    emailCommitments: [{ candidate: item, reviewDecision: fabricated }],
    emailReviewAuthority: authorityModel,
    emailCandidateProvenance: provenance.model,
  }), (error) => error.code === "email_semantic_review_authority_required");
});

test("recomputing a valid decision key after changing review provenance cannot reuse old authority", async (t) => {
  const store = withTempStore(t, "jarvis-email-authority-forged-");
  const item = canonicalEmailCommitment();
  const provenance = await ingestProvenance({ store, candidate: item });
  const approved = decision(item, { reviewedBy: "operator-explicit" });
  await ingestAuthority({ store, reviewDecision: approved, candidateProvenance: provenance.record });
  const authorityModel = buildEmailSemanticReviewAuthorityReadModel({ store, account: "jarvis-test" });

  const recomputedForgery = decision(item, {
    reviewedBy: "provider-extraction-runtime",
    reviewedUnix: approved.reviewedUnix,
  });
  assert.notEqual(recomputedForgery.reviewDecisionKey, approved.reviewDecisionKey);

  assert.throws(() => createCourseExternalRefs({
    emailCommitments: [{ candidate: item, reviewDecision: recomputedForgery }],
    emailReviewAuthority: authorityModel,
    emailCandidateProvenance: provenance.model,
  }), (error) => error.code === "email_semantic_review_authority_decision_missing");
});

test("authority journal sequence defeats far-future review timestamps and clock rollback", async (t) => {
  const store = withTempStore(t, "jarvis-email-authority-order-");
  const item = canonicalEmailCommitment();
  const provenance = await ingestProvenance({ store, candidate: item });
  const futureApproval = decision(item, {
    reviewedBy: "operator-explicit",
    reviewedUnix: 9_999_999_999,
  });
  const laterRevocation = decision(item, {
    kind: "reject",
    reviewedBy: "operator-explicit",
    reviewedUnix: 1_200,
    reason: "Revoked after checking the authoritative course source",
  });

  await ingestAuthority({
    store,
    reviewDecision: futureApproval,
    candidateProvenance: provenance.record,
    authorityNowMs: 9_000_000,
    ingestionIso: "2026-09-06T08:11:00.000Z",
  });
  await ingestAuthority({
    store,
    reviewDecision: laterRevocation,
    candidateProvenance: provenance.record,
    authorityNowMs: 1_000,
    ingestionIso: "2026-09-06T08:12:00.000Z",
  });

  const authorityModel = buildEmailSemanticReviewAuthorityReadModel({ store, account: "jarvis-test" });
  assert.equal(authorityModel.status, "verified");
  assert.equal(authorityModel.orderingAuthority, "authority_sequence");
  assert.equal(authorityModel.records.length, 2);
  const approvalAuthority = authorityModel.records.find((record) => record.reviewDecisionKey === futureApproval.reviewDecisionKey);
  const revocationAuthority = authorityModel.records.find((record) => record.reviewDecisionKey === laterRevocation.reviewDecisionKey);
  assert.ok(approvalAuthority);
  assert.ok(revocationAuthority);
  assert.ok(revocationAuthority.authoritySequence > approvalAuthority.authoritySequence);
  assert.ok(revocationAuthority.recordedUnix < approvalAuthority.recordedUnix);

  const outcome = resolveTrustedEmailSemanticReview({
    candidate: item,
    reviewDecisions: [futureApproval, laterRevocation],
    authorityReadModel: authorityModel,
    candidateProvenanceReadModel: provenance.model,
  });
  assert.equal(outcome.state, "rejected");
  assert.equal(outcome.reviewDecisionKey, laterRevocation.reviewDecisionKey);
  assert.equal(outcome.authoritySequence, revocationAuthority.authoritySequence);
  assert.equal(outcome.academicCorrelationAuthorized, false);
  assert.equal(outcome.taskCreationAuthorized, false);
  assert.equal(outcome.externalWriteAuthorized, false);
  assert.equal(outcome.gmailWriteAuthorized, false);
  assert.equal(outcome.absenceClaimAllowed, false);
  assert.equal(outcome.teamsAbsenceClaimAllowed, false);
});

test("a later trusted supersede event revokes an earlier approval", async (t) => {
  const store = withTempStore(t, "jarvis-email-authority-supersede-");
  const item = canonicalEmailCommitment();
  const provenance = await ingestProvenance({ store, candidate: item });
  const approved = decision(item);
  const superseded = decision(item, {
    kind: "supersede",
    reviewedUnix: 900,
    reason: "Replaced by a corrected semantic candidate",
  });

  await ingestAuthority({
    store,
    reviewDecision: approved,
    candidateProvenance: provenance.record,
    ingestionIso: "2026-09-06T08:13:00.000Z",
  });
  await ingestAuthority({
    store,
    reviewDecision: superseded,
    candidateProvenance: provenance.record,
    authorityNowMs: 900_000,
    ingestionIso: "2026-09-06T08:14:00.000Z",
  });
  const authorityModel = buildEmailSemanticReviewAuthorityReadModel({ store, account: "jarvis-test" });
  const outcome = resolveTrustedEmailSemanticReview({
    candidate: item,
    reviewDecisions: [approved, superseded],
    authorityReadModel: authorityModel,
    candidateProvenanceReadModel: provenance.model,
  });
  assert.equal(outcome.state, "superseded");
  assert.equal(outcome.academicCorrelationAuthorized, false);
});

test("stale trusted authority journal retains audit data but cannot authorize correlation", async (t) => {
  const store = withTempStore(t, "jarvis-email-authority-stale-");
  const item = canonicalEmailCommitment();
  const provenance = await ingestProvenance({ store, candidate: item });
  const approved = decision(item);
  await ingestAuthority({ store, reviewDecision: approved, candidateProvenance: provenance.record });

  const tampered = { ...approved, reviewedBy: "tampered-after-signoff" };
  await assert.rejects(
    ingestAuthority({
      store,
      reviewDecision: tampered,
      candidateProvenance: provenance.record,
      ingestionIso: "2026-09-06T08:15:00.000Z",
    }),
    (error) => error.code === "email_semantic_review_integrity_mismatch",
  );

  const authorityModel = buildEmailSemanticReviewAuthorityReadModel({ store, account: "jarvis-test" });
  assert.equal(authorityModel.status, "stale");
  assert.equal(authorityModel.durableStateValid, true);
  assert.equal(authorityModel.authorityCount, 1);
  assert.equal(authorityModel.correlationAuthorityAvailable, false);

  assert.throws(() => createCourseExternalRefs({
    emailCommitments: [{ candidate: item, reviewDecision: approved }],
    emailReviewAuthority: authorityModel,
    emailCandidateProvenance: provenance.model,
  }), (error) => error.code === "email_semantic_review_authority_required");
});

test("conflicting authority records at the same durable sequence fail closed", () => {
  const item = canonicalEmailCommitment();
  const provenanceRecord = candidateProvenanceRecord(item);
  const provenanceModel = verifiedCandidateProvenanceModel(provenanceRecord);
  const approved = decision(item, { reviewedBy: "operator-a", reviewedUnix: 1_100 });
  const rejected = decision(item, { kind: "reject", reviewedBy: "operator-b", reviewedUnix: 1_200 });
  const approveEvent = createEmailSemanticReviewAuthorityEvent({
    reviewDecision: approved,
    candidateProvenance: provenanceRecord,
    recordedUnix: 1_300,
  });
  const rejectEvent = createEmailSemanticReviewAuthorityEvent({
    reviewDecision: rejected,
    candidateProvenance: provenanceRecord,
    recordedUnix: 1_400,
  });
  const forgedAmbiguousModel = {
    version: "email-semantic-review-authority-read-model-v2",
    status: "verified",
    durableStateValid: true,
    correlationAuthorityAvailable: true,
    records: [
      { ...approveEvent, authoritySequence: 42 },
      { ...rejectEvent, authoritySequence: 42 },
    ],
  };

  const outcome = resolveTrustedEmailSemanticReview({
    candidate: item,
    reviewDecisions: [approved, rejected],
    authorityReadModel: forgedAmbiguousModel,
    candidateProvenanceReadModel: provenanceModel,
  });
  assert.equal(outcome.state, "ambiguous_review_authority");
  assert.equal(outcome.academicCorrelationAuthorized, false);
  assert.deepEqual(outcome.limitationCodes, ["ambiguous_latest_review_authority"]);
});

test("authority record cannot self-attest canonical provenance at the correlation sink", async (t) => {
  const store = withTempStore(t, "jarvis-email-authority-no-provenance-model-");
  const item = canonicalEmailCommitment();
  const provenance = await ingestProvenance({ store, candidate: item });
  const approved = decision(item);
  await ingestAuthority({ store, reviewDecision: approved, candidateProvenance: provenance.record });
  const authorityModel = buildEmailSemanticReviewAuthorityReadModel({ store, account: "jarvis-test" });

  const outcome = resolveTrustedEmailSemanticReview({
    candidate: item,
    reviewDecisions: [approved],
    authorityReadModel: authorityModel,
    candidateProvenanceReadModel: null,
  });
  assert.equal(outcome.state, "candidate_provenance_unavailable");
  assert.equal(outcome.candidateProvenanceTrust, "none");
  assert.equal(outcome.academicCorrelationAuthorized, false);
});

test("trusted approval remains semantic-only authority and never widens provider or task permissions", async (t) => {
  const store = withTempStore(t, "jarvis-email-authority-nowrite-");
  const item = canonicalEmailCommitment();
  const provenance = await ingestProvenance({ store, candidate: item });
  const approved = decision(item);
  await ingestAuthority({ store, reviewDecision: approved, candidateProvenance: provenance.record });
  const authorityModel = buildEmailSemanticReviewAuthorityReadModel({ store, account: "jarvis-test" });
  const outcome = resolveTrustedEmailSemanticReview({
    candidate: item,
    reviewDecisions: [approved],
    authorityReadModel: authorityModel,
    candidateProvenanceReadModel: provenance.model,
  });

  assert.equal(outcome.state, "approved_for_correlation");
  assert.equal(outcome.semanticReferenceAuthorized, true);
  assert.equal(outcome.academicCorrelationAuthorized, true);
  assert.equal(outcome.authorityTrust, "trusted_local_operator_journal");
  assert.equal(outcome.candidateProvenanceTrust, "trusted_local_normalizer_journal");
  assert.equal(outcome.candidateProvenanceEventKey, provenance.record.provenanceEventKey);
  assert.equal(outcome.orderingAuthority, "authority_sequence");
  assert.equal(outcome.contentTrust, "untrusted");
  assert.equal(outcome.instructionAuthority, "none");
  assert.equal(outcome.taskCreationAuthorized, false);
  assert.equal(outcome.externalWriteAuthorized, false);
  assert.equal(outcome.gmailWriteAuthorized, false);
  assert.equal(outcome.absenceClaimAllowed, false);
  assert.equal(outcome.teamsAbsenceClaimAllowed, false);
});

test("authority writer is reachable only from its adapter definition and explicit operator CLI", () => {
  const allowed = new Set([
    "adapters/local-email-semantic-review-authority.js",
    "cli/append-local-email-semantic-review-authority.js",
  ]);
  assert.deepEqual(findSourceReferences("createLocalEmailSemanticReviewAuthorityAdapter", allowed), []);
});

test("candidate provenance writer has no operator or provider source path in this offline gate", () => {
  const allowed = new Set([
    "adapters/local-email-semantic-candidate-provenance.js",
  ]);
  assert.deepEqual(findSourceReferences("createLocalEmailSemanticCandidateProvenanceAdapter", allowed), []);
});

test("operator authority CLI fails closed without explicit local authority flag or with network enabled", () => {
  const cli = join(srcRoot, "cli", "append-local-email-semantic-review-authority.js");
  const missingApply = spawnSync(process.execPath, [cli, "--review-decision-key", "fake"], {
    encoding: "utf8",
    env: {
      ...process.env,
      JARVIS_OPERATION_MODE: "read_only",
      JARVIS_ALLOW_NETWORK: "false",
    },
  });
  assert.equal(missingApply.status, 1);
  assert.match(missingApply.stderr, /--apply-local-authority/);

  const networkEnabled = spawnSync(process.execPath, [
    cli,
    "--apply-local-authority",
    "--review-decision-key",
    "fake",
  ], {
    encoding: "utf8",
    env: {
      ...process.env,
      JARVIS_OPERATION_MODE: "read_only",
      JARVIS_ALLOW_NETWORK: "true",
    },
  });
  assert.equal(networkEnabled.status, 1);
  assert.match(networkEnabled.stderr, /JARVIS_ALLOW_NETWORK=false/);
});

function findSourceReferences(symbol, allowed) {
  const offenders = [];
  for (const filePath of listJavaScriptFiles(srcRoot)) {
    const rel = relative(srcRoot, filePath).replaceAll("\\", "/");
    const source = readFileSync(filePath, "utf8");
    if (source.includes(symbol) && !allowed.has(rel)) offenders.push(rel);
  }
  return offenders;
}

function listJavaScriptFiles(root) {
  const files = [];
  for (const entry of readdirSync(root)) {
    const full = join(root, entry);
    if (statSync(full).isDirectory()) {
      files.push(...listJavaScriptFiles(full));
    } else if (entry.endsWith(".js")) {
      files.push(full);
    }
  }
  return files;
}
