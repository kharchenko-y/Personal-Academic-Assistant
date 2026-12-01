import { sha256 } from "../canonical.js";

const RECEIPT_VERSION = "gmail-readonly-delivery-receipt-v2";
const MAX_PROVIDER_ID = 512;

export class GmailReadonlyReceiptError extends Error {
  constructor(message, code = "invalid_gmail_receipt_source") {
    super(message);
    this.name = "GmailReadonlyReceiptError";
    this.code = code;
  }
}

export function normalizeGmailDeliveryReceipt({ account, envelope } = {}) {
  if (!account || typeof account !== "string") throw new TypeError("Gmail account identifier is required");
  assertEnvelope(envelope);

  const providerMessageId = boundedString(envelope.providerMessageId, MAX_PROVIDER_ID, "providerMessageId", true);
  const deliveryKey = sha256({ provider: "gmail", account, providerMessageId });

  return Object.freeze({
    version: RECEIPT_VERSION,
    provider: "gmail",
    deliveryKey,
    receivedUnix: envelope.receivedUnix,
    contentTrust: "untrusted",
    instructionAuthority: "none",
    externalWriteAuthorized: false,
    recognitionAuthority: "none",
    semanticContentPersisted: false,
    rawBodyPersisted: false,
    rawHtmlPersisted: false,
    rawHeadersPersisted: false,
    rawAddressesPersisted: false,
    urlsPersisted: false,
    attachmentsDownloaded: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  });
}

export function buildGmailReceiptEvidence({ envelope, plan } = {}) {
  assertEnvelope(envelope);
  if (!plan || typeof plan !== "object" || typeof plan.planFingerprint !== "string") {
    throw new GmailReadonlyReceiptError("Gmail query plan is required for receipt evidence", "invalid_gmail_receipt_plan");
  }
  return Object.freeze({
    provider: "gmail",
    contract: RECEIPT_VERSION,
    queryPlanFingerprint: plan.planFingerprint,
    acquisitionWindowStartUnix: plan.windowStartUnix,
    acquisitionWindowEndUnix: plan.windowEndUnix,
    coverageClaim: "gmail_query_scope_only",
    semanticRecognitionPerformed: false,
    routingFamilyEvidencePersisted: false,
    contentTrust: "untrusted",
    instructionAuthority: "none",
    externalWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  });
}

function assertEnvelope(envelope) {
  if (!envelope || typeof envelope !== "object") {
    throw new GmailReadonlyReceiptError("Transient Gmail envelope is required");
  }
  if (envelope.version !== "transient-email-envelope-v1" || envelope.provider !== "gmail") {
    throw new GmailReadonlyReceiptError("Unsupported Gmail envelope contract");
  }
  if (envelope.durability !== "transient_only") {
    throw new GmailReadonlyReceiptError("Gmail source envelope must remain transient-only");
  }
  if (envelope.contentTrust !== "untrusted"
    || envelope.instructionAuthority !== "none"
    || envelope.externalWriteAuthorized !== false
    || envelope.recognitionAuthority !== "none") {
    throw new GmailReadonlyReceiptError("Gmail source envelope authority contract is invalid");
  }
  if (!Number.isInteger(envelope.receivedUnix) || envelope.receivedUnix < 0) {
    throw new GmailReadonlyReceiptError("Gmail received timestamp is invalid");
  }
}

function boundedString(value, maxLength, field, required) {
  if (value === null || value === undefined || value === "") {
    if (required) throw new GmailReadonlyReceiptError(`${field} is required`);
    return null;
  }
  if (typeof value !== "string" || value.length > maxLength || /\r|\n|\0/.test(value)) {
    throw new GmailReadonlyReceiptError(`${field} is invalid`);
  }
  return value.trim();
}
