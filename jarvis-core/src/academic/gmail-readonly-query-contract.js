import { sha256 } from "../canonical.js";

const MAX_QUERY_FAMILIES = 8;
const QUERY_ID = /^[a-z0-9][a-z0-9_-]*$/;

export class GmailReadonlyQueryContractError extends Error {
  constructor(message, code = "invalid_gmail_query_contract") {
    super(message);
    this.name = "GmailReadonlyQueryContractError";
    this.code = code;
  }
}

export function buildGmailReadonlyQueryContract({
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
} = {}) {
  const families = normalizeFamilies(queryFamilies);
  assertRange(bootstrapLookbackSeconds, 3_600, 14 * 86_400, "bootstrapLookbackSeconds");
  assertRange(overlapSeconds, 0, 3_600, "overlapSeconds");
  assertRange(maxPagesPerFamily, 1, 10, "maxPagesPerFamily");
  assertRange(pageSize, 1, 500, "pageSize");
  assertRange(maxMessagesPerPoll, 1, 500, "maxMessagesPerPoll");
  assertRange(maxRawMessageBytes, 4_096, 2 * 1024 * 1024, "maxRawMessageBytes");
  assertRange(maxBodyChars, 1_024, 512 * 1024, "maxBodyChars");
  assertRange(maxMimeParts, 1, 256, "maxMimeParts");
  assertRange(maxMimeDepth, 1, 16, "maxMimeDepth");

  const core = Object.freeze({
    version: "gmail-readonly-query-contract-v1",
    provider: "gmail",
    userId: "me",
    format: "full",
    oauthScope: "https://www.googleapis.com/auth/gmail.readonly",
    includeSpamTrash: false,
    queryFamilies: Object.freeze(families),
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
    ...core,
    queryContractFingerprint: sha256(core),
  });
}

function normalizeFamilies(values) {
  if (!Array.isArray(values) || values.length < 1 || values.length > MAX_QUERY_FAMILIES) {
    throw new GmailReadonlyQueryContractError("Gmail query families are invalid");
  }
  const seen = new Set();
  return values.map((value) => {
    if (!value || typeof value !== "object") throw new GmailReadonlyQueryContractError("Gmail query family is invalid");
    if (typeof value.id !== "string" || !QUERY_ID.test(value.id) || value.id.length > 64 || seen.has(value.id)) {
      throw new GmailReadonlyQueryContractError("Gmail query family id is invalid");
    }
    seen.add(value.id);
    if (typeof value.query !== "string" || value.query.length < 1 || value.query.length > 768) {
      throw new GmailReadonlyQueryContractError("Gmail query family query is invalid");
    }
    const query = value.query.replace(/\s+/g, " ").trim();
    if (!query || /\b(?:after|before):/i.test(query) || /[\u0000-\u001f\u007f]/.test(query)) {
      throw new GmailReadonlyQueryContractError("Gmail query family query violates the bounded window contract");
    }
    return Object.freeze({ id: value.id, query });
  });
}

function assertRange(value, min, max, field) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new GmailReadonlyQueryContractError(`${field} is outside the Gmail query contract bounds`);
  }
}
