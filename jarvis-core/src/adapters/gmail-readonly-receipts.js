import { canonicalJson } from "../canonical.js";
import {
  buildGmailReadonlyQueryPlan,
  executeGmailReadonlyPoll,
} from "../academic/gmail-readonly-acquisition.js";
import { buildGmailAcquisitionHeartbeat } from "../academic/gmail-readonly-health.js";
import { DEFAULT_GMAIL_LIVE_QUERY_FAMILIES } from "../academic/gmail-readonly-live-dry-run.js";
import { buildGmailReadonlyQueryContract } from "../academic/gmail-readonly-query-contract.js";
import {
  buildGmailReceiptEvidence,
  normalizeGmailDeliveryReceipt,
} from "../academic/gmail-readonly-receipts.js";

const CURSOR_VERSION = "gmail-readonly-receipts-cursor-v2";
const SHA256 = /^[a-f0-9]{64}$/;
const CURSOR_KEYS = Object.freeze([
  "version",
  "gmail_checkpoint_unix",
  "query_contract_fingerprint",
  "bootstrap_window_start_unix",
  "bootstrap_window_end_unix",
  "coverage_claim",
  "absence_claim_allowed",
  "teams_absence_claim_allowed",
]);
const SOURCE_TYPE = "gmail";
const RECEIPT_ENTITY_TYPE = "gmail_delivery_receipt";
const HEALTH_ENTITY_TYPE = "gmail_acquisition_health";
const HEALTH_ENTITY_KEY = "gmail-readonly-health";
const DEFAULT_BOOTSTRAP_LOOKBACK_SECONDS = 7 * 86_400;
const DEFAULT_OVERLAP_SECONDS = 300;
const DEFAULT_MAX_PAGES_PER_FAMILY = 3;
const DEFAULT_PAGE_SIZE = 25;
const DEFAULT_MAX_MESSAGES_PER_POLL = 50;
const DEFAULT_MAX_RAW_MESSAGE_BYTES = 256 * 1024;
const DEFAULT_MAX_BODY_CHARS = 64 * 1024;
const DEFAULT_MAX_MIME_PARTS = 64;
const DEFAULT_MAX_MIME_DEPTH = 8;
const DEFAULT_MAX_DURABLE_RECEIPTS = 2_000;

export class GmailReadonlyReceiptsAdapterError extends Error {
  constructor(message, code = "gmail_readonly_receipts_error") {
    super(message);
    this.name = "GmailReadonlyReceiptsAdapterError";
    this.code = code;
  }
}

export function createGmailReadonlyReceiptsAdapter({
  client,
  account,
  store,
  queryFamilies = DEFAULT_GMAIL_LIVE_QUERY_FAMILIES,
  now = Date.now,
  bootstrapLookbackSeconds = DEFAULT_BOOTSTRAP_LOOKBACK_SECONDS,
  overlapSeconds = DEFAULT_OVERLAP_SECONDS,
  maxPagesPerFamily = DEFAULT_MAX_PAGES_PER_FAMILY,
  pageSize = DEFAULT_PAGE_SIZE,
  maxMessagesPerPoll = DEFAULT_MAX_MESSAGES_PER_POLL,
  maxRawMessageBytes = DEFAULT_MAX_RAW_MESSAGE_BYTES,
  maxBodyChars = DEFAULT_MAX_BODY_CHARS,
  maxMimeParts = DEFAULT_MAX_MIME_PARTS,
  maxMimeDepth = DEFAULT_MAX_MIME_DEPTH,
  maxDurableReceipts = DEFAULT_MAX_DURABLE_RECEIPTS,
  rebootstrapQueryContract = false,
} = {}) {
  if (!client || typeof client.listMessages !== "function" || typeof client.getMessage !== "function") {
    throw new TypeError("Gmail read-only client is required");
  }
  if (!account || typeof account !== "string") throw new TypeError("Gmail account identifier is required");
  if (!store || typeof store.getCurrentEntities !== "function") throw new TypeError("Jarvis store is required");
  if (typeof now !== "function") throw new TypeError("now must be a function");
  if (typeof rebootstrapQueryContract !== "boolean") throw new TypeError("rebootstrapQueryContract must be a boolean");
  if (!Number.isInteger(maxDurableReceipts) || maxDurableReceipts < 1 || maxDurableReceipts > 10_000) {
    throw new RangeError("maxDurableReceipts must be between 1 and 10000");
  }

  const queryContract = buildGmailReadonlyQueryContract({
    queryFamilies,
    bootstrapLookbackSeconds,
    overlapSeconds,
    maxPagesPerFamily,
    pageSize,
    maxMessagesPerPoll,
    maxRawMessageBytes,
    maxBodyChars,
    maxMimeParts,
    maxMimeDepth,
  });

  return Object.freeze({
    sourceType: SOURCE_TYPE,
    sourceAccount: account,
    readOnly: true,
    queryContractFingerprint: queryContract.queryContractFingerprint,
    async read({ scope, checkpoint } = {}) {
      if (!scope || typeof scope !== "string") {
        throw new GmailReadonlyReceiptsAdapterError("Gmail receipt scope is required", "configuration_error");
      }
      const pollStartedUnix = unixNow(now);
      const checkpointState = parseCheckpoint(
        checkpoint,
        queryContract.queryContractFingerprint,
        rebootstrapQueryContract,
        pollStartedUnix,
      );
      const previousCheckpointUnix = checkpointState.previousCheckpointUnix;
      const plan = buildGmailReadonlyQueryPlan({
        pollStartedUnix,
        previousCheckpointUnix,
        queryFamilies: queryContract.queryFamilies,
        bootstrapLookbackSeconds,
        overlapSeconds,
        maxPagesPerFamily,
        pageSize,
        maxMessagesPerPoll,
        maxRawMessageBytes,
        maxBodyChars,
        maxMimeParts,
        maxMimeDepth,
      });
      const poll = await executeGmailReadonlyPoll({ client, plan });
      const health = buildGmailAcquisitionHeartbeat({
        checkedAtUnix: unixNow(now),
        credentialsState: "present",
        forwardingState: "unknown",
        poll,
        lastSuccessfulPollUnix: previousCheckpointUnix,
      });

      // Promotion follows the enumeration (H2.1): content-limited messages still get receipts
      // (receipts never carried content); the health entity records the content assessment.
      if (!["healthy", "healthy_content_limited"].includes(health.state)
        || health.enumerationComplete !== true
        || poll.pollSucceeded !== true
        || poll.scopeComplete !== true
        || poll.checkpointAdvanced !== true
        || !Number.isInteger(poll.nextCheckpointUnix)) {
        throw new GmailReadonlyReceiptsAdapterError(
          "Gmail bounded read was not complete enough to advance durable state",
          poll.errorCode || "incomplete_scope",
        );
      }

      const existing = store.getCurrentEntities({
        sourceType: SOURCE_TYPE,
        sourceAccount: account,
        scope,
      });
      const materialized = new Map();
      for (const entity of existing) {
        if (![RECEIPT_ENTITY_TYPE, HEALTH_ENTITY_TYPE].includes(entity.entityType)) {
          throw new GmailReadonlyReceiptsAdapterError(
            "Unexpected entity type already exists in Gmail receipt scope",
            "gmail_receipt_scope_contract_violation",
          );
        }
        materialized.set(identity(entity.entityType, entity.entityKey), {
          entityType: entity.entityType,
          entityKey: entity.entityKey,
          payload: entity.payload,
          evidence: entity.evidence,
          preserveVerification: entity.entityType === RECEIPT_ENTITY_TYPE,
        });
      }

      for (const envelope of poll.envelopes) {
        const receipt = normalizeGmailDeliveryReceipt({ account, envelope });
        const entityKey = `receipt:${receipt.deliveryKey}`;
        const key = identity(RECEIPT_ENTITY_TYPE, entityKey);
        const existingReceipt = materialized.get(key);
        if (existingReceipt) {
          if (canonicalJson(existingReceipt.payload) !== canonicalJson(receipt)) {
            throw new GmailReadonlyReceiptsAdapterError(
              "A Gmail delivery identity changed after first durable observation",
              "gmail_receipt_identity_conflict",
            );
          }
          materialized.set(key, {
            ...existingReceipt,
            preserveVerification: false,
            recordVerificationEvent: true,
          });
          continue;
        }
        materialized.set(key, {
          entityType: RECEIPT_ENTITY_TYPE,
          entityKey,
          payload: receipt,
          evidence: buildGmailReceiptEvidence({ envelope, plan }),
          recordVerificationEvent: true,
        });
      }

      const receiptCount = [...materialized.values()]
        .filter((item) => item.entityType === RECEIPT_ENTITY_TYPE).length;
      if (receiptCount > maxDurableReceipts) {
        throw new GmailReadonlyReceiptsAdapterError(
          "Gmail durable receipt bound was reached before checkpoint commit",
          "gmail_receipt_limit_reached",
        );
      }

      materialized.set(identity(HEALTH_ENTITY_TYPE, HEALTH_ENTITY_KEY), {
        entityType: HEALTH_ENTITY_TYPE,
        entityKey: HEALTH_ENTITY_KEY,
        payload: health,
        evidence: {
          provider: "gmail",
          contract: health.version,
          queryPlanFingerprint: plan.planFingerprint,
          coverageClaim: "gmail_query_scope_only",
          contentTrust: "untrusted",
          instructionAuthority: "none",
          externalWriteAuthorized: false,
          absenceClaimAllowed: false,
          teamsAbsenceClaimAllowed: false,
        },
      });

      const bootstrapWindowStartUnix = checkpointState.bootstrapWindowStartUnix ?? plan.windowStartUnix;
      const bootstrapWindowEndUnix = checkpointState.bootstrapWindowEndUnix ?? plan.windowEndUnix;
      return {
        complete: true,
        cursor: {
          version: CURSOR_VERSION,
          gmail_checkpoint_unix: poll.nextCheckpointUnix,
          query_contract_fingerprint: queryContract.queryContractFingerprint,
          bootstrap_window_start_unix: bootstrapWindowStartUnix,
          bootstrap_window_end_unix: bootstrapWindowEndUnix,
          coverage_claim: "gmail_query_scope_only",
          absence_claim_allowed: false,
          teams_absence_claim_allowed: false,
        },
        items: [...materialized.values()].sort(compareItems),
      };
    },
  });
}

function parseCheckpoint(checkpoint, expectedQueryContractFingerprint, rebootstrapQueryContract, pollStartedUnix) {
  if (checkpoint === null || checkpoint === undefined) {
    return {
      previousCheckpointUnix: null,
      bootstrapWindowStartUnix: null,
      bootstrapWindowEndUnix: null,
    };
  }
  if (!checkpoint || typeof checkpoint !== "object" || checkpoint.version !== CURSOR_VERSION) {
    throw new GmailReadonlyReceiptsAdapterError(
      "Unsupported Gmail durable checkpoint contract; explicit rebootstrap is required",
      "gmail_checkpoint_contract_migration_required",
    );
  }
  if (!hasExactKeys(checkpoint, CURSOR_KEYS)) {
    throw new GmailReadonlyReceiptsAdapterError("Gmail durable checkpoint structure is invalid", "configuration_error");
  }
  const value = checkpoint.gmail_checkpoint_unix;
  if (!Number.isInteger(value) || value < 0 || value > pollStartedUnix) {
    throw new GmailReadonlyReceiptsAdapterError("Gmail durable checkpoint is invalid", "configuration_error");
  }
  if (typeof checkpoint.query_contract_fingerprint !== "string"
    || !SHA256.test(checkpoint.query_contract_fingerprint)) {
    throw new GmailReadonlyReceiptsAdapterError(
      "Gmail durable checkpoint query-contract fingerprint is invalid",
      "configuration_error",
    );
  }
  if (!Number.isInteger(checkpoint.bootstrap_window_start_unix)
    || !Number.isInteger(checkpoint.bootstrap_window_end_unix)
    || checkpoint.bootstrap_window_start_unix < 0
    || checkpoint.bootstrap_window_end_unix < checkpoint.bootstrap_window_start_unix
    || checkpoint.bootstrap_window_end_unix > value
    || checkpoint.coverage_claim !== "gmail_query_scope_only"
    || checkpoint.absence_claim_allowed !== false
    || checkpoint.teams_absence_claim_allowed !== false) {
    throw new GmailReadonlyReceiptsAdapterError("Gmail durable checkpoint provenance is invalid", "configuration_error");
  }

  const queryContractChanged = checkpoint.query_contract_fingerprint !== expectedQueryContractFingerprint;
  if (queryContractChanged && rebootstrapQueryContract !== true) {
    throw new GmailReadonlyReceiptsAdapterError(
      "Gmail bounded query contract changed; checkpoint reuse is forbidden",
      "gmail_query_contract_changed",
    );
  }
  return {
    previousCheckpointUnix: queryContractChanged ? null : value,
    bootstrapWindowStartUnix: queryContractChanged ? null : checkpoint.bootstrap_window_start_unix,
    bootstrapWindowEndUnix: queryContractChanged ? null : checkpoint.bootstrap_window_end_unix,
  };
}

function hasExactKeys(value, expectedKeys) {
  const keys = Object.keys(value);
  return keys.length === expectedKeys.length
    && expectedKeys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function unixNow(now) {
  const value = now();
  const milliseconds = value instanceof Date ? value.getTime() : Number(value);
  if (!Number.isFinite(milliseconds) || milliseconds < 0) {
    throw new GmailReadonlyReceiptsAdapterError("Gmail adapter clock is invalid", "configuration_error");
  }
  return Math.floor(milliseconds / 1000);
}

function identity(entityType, entityKey) {
  return `${entityType}\u0000${entityKey}`;
}

function compareItems(left, right) {
  return left.entityType.localeCompare(right.entityType) || left.entityKey.localeCompare(right.entityKey);
}
