import assert from "node:assert/strict";
import test from "node:test";
import { canonicalJson, sha256 } from "../src/canonical.js";
import { buildGmailAcquisitionHeartbeat } from "../src/academic/gmail-readonly-health.js";
import {
  GMAIL_MORNING_FRESHNESS_POLICY,
  buildLocalGmailReadonlyReadModel,
  evaluateGmailMorningFreshness,
} from "../src/academic/gmail-readonly-read-model.js";
import {
  buildGmailReceiptEvidence,
  normalizeGmailDeliveryReceipt,
} from "../src/academic/gmail-readonly-receipts.js";

const NOW = 2_000_000_000;
const RUN_ID = "run-1";
const QUERY_PLAN_FINGERPRINT = "a".repeat(64);
const QUERY_CONTRACT_FINGERPRINT = "c".repeat(64);

function buildValidState({
  checkpointUnix = NOW - 300,
  matchedMessages = 2,
  receiptCount = matchedMessages,
  projectionStatus = "verified",
  forwardingState = "unknown",
  contentLimited = 0,
} = {}) {
  const updatedAt = new Date(checkpointUnix * 1000).toISOString();
  const bootstrapStart = Math.max(0, checkpointUnix - 7 * 86_400);
  const poll = {
    version: "gmail-readonly-poll-v1",
    pollSucceeded: true,
    scopeComplete: true,
    zeroMatchingMessages: matchedMessages === 0,
    paginationTruncated: false,
    responseTruncated: false,
    bodyCoverageLimited: contentLimited > 0,
    contentLimitedMessages: contentLimited,
    contentCoverage: contentLimited > 0 ? "limited" : "complete",
    pollStartedUnix: checkpointUnix,
    previousCheckpointUnix: Math.max(0, checkpointUnix - 86_400),
    nextCheckpointUnix: checkpointUnix,
    checkpointAdvanced: true,
    matchedMessages,
    acquiredMessages: matchedMessages,
    duplicateProviderIds: 0,
    queryFamilyIds: ["academic"],
    queryPlanFingerprint: QUERY_PLAN_FINGERPRINT,
    errorCode: null,
  };
  const health = buildGmailAcquisitionHeartbeat({
    checkedAtUnix: checkpointUnix + 30,
    credentialsState: "present",
    forwardingState,
    poll,
  });
  const healthEvidence = {
    provider: "gmail",
    contract: health.version,
    queryPlanFingerprint: health.queryPlanFingerprint,
    coverageClaim: "gmail_query_scope_only",
    contentTrust: "untrusted",
    instructionAuthority: "none",
    externalWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  };
  const healthRow = durableRow({
    entityType: "gmail_acquisition_health",
    entityKey: "gmail-readonly-health",
    payload: health,
    evidence: healthEvidence,
  });

  const receiptRows = Array.from({ length: receiptCount }, (_, index) => {
    const envelope = {
      version: "transient-email-envelope-v1",
      provider: "gmail",
      durability: "transient_only",
      providerMessageId: `PRIVATE_PROVIDER_MESSAGE_${index}`,
      receivedUnix: Math.max(0, checkpointUnix - 60 - index),
      contentTrust: "untrusted",
      instructionAuthority: "none",
      externalWriteAuthorized: false,
      recognitionAuthority: "none",
    };
    const payload = normalizeGmailDeliveryReceipt({ account: "default", envelope });
    const evidence = buildGmailReceiptEvidence({
      envelope,
      plan: {
        planFingerprint: QUERY_PLAN_FINGERPRINT,
        windowStartUnix: bootstrapStart,
        windowEndUnix: checkpointUnix,
      },
    });
    return durableRow({
      entityType: "gmail_delivery_receipt",
      entityKey: `receipt:${payload.deliveryKey}`,
      payload,
      evidence,
    });
  });

  return {
    projection: {
      status: projectionStatus,
      updatedAt,
      lastCompleteRunId: RUN_ID,
    },
    checkpoint: {
      updatedAt,
      lastCompleteRunId: RUN_ID,
      cursor: {
        version: "gmail-readonly-receipts-cursor-v2",
        gmail_checkpoint_unix: checkpointUnix,
        query_contract_fingerprint: QUERY_CONTRACT_FINGERPRINT,
        bootstrap_window_start_unix: bootstrapStart,
        bootstrap_window_end_unix: checkpointUnix,
        coverage_claim: "gmail_query_scope_only",
        absence_claim_allowed: false,
        teams_absence_claim_allowed: false,
      },
    },
    rows: [...receiptRows, healthRow],
  };
}

function durableRow({ entityType, entityKey, payload, evidence }) {
  return {
    entityType,
    entityKey,
    contentHash: sha256(canonicalJson(payload)),
    payload,
    evidence,
    lastRunId: RUN_ID,
    verificationStatus: "verified",
  };
}

function storeFixture(state) {
  return {
    getProjectionScope() {
      return state.projection;
    },
    getCheckpoint() {
      return state.checkpoint;
    },
    getCurrentEntities() {
      return state.rows;
    },
  };
}

function corruptHealthAuthority(state) {
  const rows = state.rows.map((row) => ({ ...row, payload: { ...row.payload }, evidence: { ...row.evidence } }));
  const index = rows.findIndex((row) => row.entityType === "gmail_acquisition_health");
  const current = rows[index];
  const { healthFingerprint: ignored, ...core } = current.payload;
  const corruptedCore = { ...core, instructionAuthority: "execute_provider_instruction" };
  const payload = { ...corruptedCore, healthFingerprint: sha256(corruptedCore) };
  rows[index] = {
    ...current,
    payload,
    contentHash: sha256(canonicalJson(payload)),
  };
  return { ...state, rows };
}

test("healthy recent Gmail scope becomes fresh privacy-minimal Morning Shadow source", () => {
  const state = buildValidState();
  const model = buildLocalGmailReadonlyReadModel({
    store: storeFixture(state),
    account: "default",
    nowUnix: NOW,
  });

  assert.equal(model.version, "gmail-readonly-read-model-v1");
  assert.equal(model.durableStateValid, true, JSON.stringify(model.contractFailureCodes));
  assert.deepEqual(model.contractFailureCodes, []);
  assert.equal(model.freshness.policyId, "gmail-morning-v1");
  assert.equal(model.freshness.state, "fresh");
  assert.equal(model.freshness.ageSeconds, 300);
  assert.equal(model.receiptCount, 2);
  assert.equal(model.healthState, "healthy");
  assert.equal(model.currentPollMatchedMessages, 2);
  assert.equal(model.currentPollAcquiredMessages, 2);
  assert.equal(model.scopeComplete, true);
  assert.equal(model.coverageClaim, "gmail_query_scope_only");
  assert.equal(model.semanticContentAvailable, false);
  assert.equal(model.semanticRecognitionAuthorized, false);
  assert.equal(model.contentTrust, "untrusted");
  assert.equal(model.instructionAuthority, "none");
  assert.equal(model.absenceClaimAllowed, false);
  assert.equal(model.teamsAbsenceClaimAllowed, false);
  assert.equal(model.healthLimitations.length, 0);
  assert.ok(model.capabilityLimitations.some((item) => item.code === "gmail_semantic_content_not_materialized"));
  assert.ok(model.coverageLimitations.some((item) => item.code === "gmail_forwarding_coverage_unverified"));

  const receipt = state.rows.find((row) => row.entityType === "gmail_delivery_receipt");
  const serialized = JSON.stringify(model);
  assert.equal(serialized.includes(receipt.payload.deliveryKey), false);
  assert.equal(serialized.includes(receipt.contentHash), false);
  assert.equal(serialized.includes("PRIVATE_PROVIDER_MESSAGE_0"), false);
});

test("healthy bounded zero-message poll never becomes Gmail or Teams absence authority", () => {
  const model = buildLocalGmailReadonlyReadModel({
    store: storeFixture(buildValidState({ matchedMessages: 0, receiptCount: 0 })),
    account: "default",
    nowUnix: NOW,
  });

  assert.equal(model.durableStateValid, true);
  assert.equal(model.freshness.state, "fresh");
  assert.equal(model.zeroMatchingMessages, true);
  assert.equal(model.receiptCount, 0);
  assert.equal(model.absenceClaimAllowed, false);
  assert.equal(model.teamsAbsenceClaimAllowed, false);
});

test("old successful Gmail poll expires under explicit six-hour Morning Shadow freshness policy", () => {
  const old = NOW - GMAIL_MORNING_FRESHNESS_POLICY.maxAgeSeconds - 1;
  const model = buildLocalGmailReadonlyReadModel({
    store: storeFixture(buildValidState({ checkpointUnix: old })),
    account: "default",
    nowUnix: NOW,
  });

  assert.equal(model.durableStateValid, true);
  assert.equal(model.freshness.state, "expired");
  assert.ok(model.healthLimitations.some((item) => item.code === "gmail_freshness_expired"));
  assert.equal(model.absenceClaimAllowed, false);
});

test("stale projection overrides otherwise valid Gmail durable heartbeat", () => {
  const model = buildLocalGmailReadonlyReadModel({
    store: storeFixture(buildValidState({ projectionStatus: "stale" })),
    account: "default",
    nowUnix: NOW,
  });
  assert.equal(model.durableStateValid, true);
  assert.equal(model.freshness.state, "stale");
  assert.ok(model.healthLimitations.some((item) => item.code === "gmail_projection_stale"));
});

test("missing health remains incomplete and cannot fabricate verified Gmail counts", () => {
  const state = buildValidState({ receiptCount: 1 });
  state.rows = state.rows.filter((row) => row.entityType !== "gmail_acquisition_health");
  const model = buildLocalGmailReadonlyReadModel({
    store: storeFixture(state),
    account: "default",
    nowUnix: NOW,
  });
  assert.equal(model.durableStateValid, false);
  assert.equal(model.freshness.state, "incomplete");
  assert.equal(model.healthState, "unknown");
  assert.equal(model.lastSuccessfulPollUnix, null);
  assert.equal(model.receiptCount, null);
  assert.equal(model.currentPollMatchedMessages, null);
  assert.ok(model.contractFailureCodes.includes("health_entity_count_invalid"));
  assert.ok(model.healthLimitations.some((item) => item.code === "gmail_durable_state_invalid"));
  assert.equal(model.absenceClaimAllowed, false);
});

test("tampered healthy Gmail authority cannot be presented as fresh source health", () => {
  const state = corruptHealthAuthority(buildValidState());
  const model = buildLocalGmailReadonlyReadModel({
    store: storeFixture(state),
    account: "default",
    nowUnix: NOW,
  });

  assert.equal(model.durableStateValid, false);
  assert.equal(model.freshness.state, "incomplete");
  assert.equal(model.healthState, "unknown");
  assert.equal(model.receiptCount, null);
  assert.equal(model.zeroMatchingMessages, null);
  assert.ok(model.contractFailureCodes.includes("health_schema_invalid"));
  assert.ok(model.healthLimitations.some((item) => item.code === "gmail_durable_state_invalid"));
  assert.equal(model.instructionAuthority, "none");
  assert.equal(model.externalWriteAuthorized, false);
  assert.equal(model.absenceClaimAllowed, false);
});

test("unexpected Gmail durable entity type invalidates the aggregate read model", () => {
  const state = buildValidState();
  const payload = { marker: "unexpected" };
  state.rows = [...state.rows, {
    entityType: "gmail_semantic_message",
    entityKey: "unexpected",
    contentHash: sha256(canonicalJson(payload)),
    payload,
    evidence: {},
    lastRunId: RUN_ID,
    verificationStatus: "verified",
  }];
  const model = buildLocalGmailReadonlyReadModel({
    store: storeFixture(state),
    account: "default",
    nowUnix: NOW,
  });

  assert.equal(model.durableStateValid, false);
  assert.equal(model.freshness.state, "incomplete");
  assert.equal(model.receiptCount, null);
  assert.ok(model.contractFailureCodes.includes("unexpected_entity_type"));
});

test("future Gmail verification timestamp fails freshness closed", () => {
  const result = evaluateGmailMorningFreshness({
    projection: { status: "verified" },
    health: { state: "healthy", scopeComplete: true, lastSuccessfulPollUnix: NOW + 10 },
    nowUnix: NOW,
  });
  assert.equal(result.state, "unknown");
  assert.equal(result.lastVerifiedAtUnix, null);
});

// ------------------------------------------------------------------ H2.1 (A12–A14)

test("H2.1: a limited window keeps receipts fresh and reports N messages with limited content", () => {
  const model = buildLocalGmailReadonlyReadModel({ store: storeFixture(buildValidState({ contentLimited: 1 })), account: "default", nowUnix: NOW });
  assert.equal(model.durableStateValid, true, JSON.stringify(model.contractFailureCodes));
  assert.equal(model.healthState, "healthy_content_limited");
  assert.equal(model.freshness.state, "fresh");
  assert.equal(model.contentCoverage, "limited");
  assert.equal(model.contentLimitedMessages, 1);
  const limitation = model.healthLimitations.find((entry) => entry.code === "gmail_content_limited");
  assert.ok(limitation, "the content limitation is reported");
  assert.match(limitation.message, /^1 messages with limited content/);
  assert.equal(model.absenceClaimAllowed, false);
  assert.equal(model.semanticContentAvailable, false);
});

test("H2.1 A13: a v1 health row still validates (replay) and reads as an unknown content assessment", () => {
  const state = buildValidState();
  const index = state.rows.findIndex((row) => row.entityType === "gmail_acquisition_health");
  const current = state.rows[index];
  const { healthFingerprint: ignored, enumerationComplete, contentCoverage, contentLimitedMessages, ...rest } = current.payload;
  const core = { ...rest, version: "gmail-readonly-health-v1" };
  const payload = { ...core, healthFingerprint: sha256(core) };
  state.rows[index] = { ...current, payload, contentHash: sha256(canonicalJson(payload)),
    evidence: { ...current.evidence, contract: "gmail-readonly-health-v1" } };
  const model = buildLocalGmailReadonlyReadModel({ store: storeFixture(state), account: "default", nowUnix: NOW });
  assert.equal(model.durableStateValid, true, JSON.stringify(model.contractFailureCodes));
  assert.equal(model.healthState, "healthy");
  assert.equal(model.freshness.state, "fresh");
  assert.equal(model.contentCoverage, "unknown", "v1 has no content assessment");
  assert.equal(model.contentLimitedMessages, null);
  assert.equal(model.healthLimitations.some((entry) => entry.code === "gmail_content_limited"), false);
});

test("H2.1 A14: an unknown/stale source state is never upgraded by the v2 fields", () => {
  const stale = buildLocalGmailReadonlyReadModel({
    store: storeFixture(buildValidState({ contentLimited: 1, projectionStatus: "stale" })), account: "default", nowUnix: NOW,
  });
  assert.equal(stale.freshness.state, "stale");
  const expired = buildLocalGmailReadonlyReadModel({
    store: storeFixture(buildValidState({ contentLimited: 1, checkpointUnix: NOW - 7 * 3_600 })), account: "default", nowUnix: NOW,
  });
  assert.equal(expired.freshness.state, "expired");
});
