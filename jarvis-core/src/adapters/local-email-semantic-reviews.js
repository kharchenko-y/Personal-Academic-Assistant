import fs from "node:fs";
import { sha256 } from "../canonical.js";
import { normalizeEmailSemanticReviewDecision } from "../academic/email-semantic-review.js";

export const EMAIL_REVIEW_SOURCE = "local_review";
export const EMAIL_REVIEW_SCOPE = "email_semantic_reviews";
export const EMAIL_REVIEW_ENTITY_TYPE = "email_semantic_review_decision";
export const EMAIL_REVIEW_DOCUMENT_VERSION = 1;
export const EMAIL_REVIEW_AUTHORITY_MODE = "local_review_decision_document";

const MAX_FILE_BYTES = 256 * 1024;

export function createLocalEmailSemanticReviewsAdapter({
  filePath,
  account = "local",
  now = Date.now,
} = {}) {
  if (!filePath || typeof filePath !== "string") throw new TypeError("email semantic review file path is required");
  if (!account || typeof account !== "string") throw new TypeError("email semantic review account is required");
  if (typeof now !== "function") throw new TypeError("now must be a function");

  return Object.freeze({
    sourceType: EMAIL_REVIEW_SOURCE,
    sourceAccount: account,
    readOnly: true,
    async read() {
      const document = readDocument(filePath);
      const seen = new Set();
      const decisions = document.decisions.map((entry, index) => {
        let normalized;
        try {
          normalized = normalizeEmailSemanticReviewDecision(entry);
        } catch (cause) {
          throw new LocalEmailSemanticReviewsError(
            `Invalid email semantic review decision at index ${index}`,
            cause?.code || "invalid_email_semantic_review_document",
            cause,
          );
        }
        if (seen.has(normalized.reviewDecisionKey)) {
          throw new LocalEmailSemanticReviewsError(
            `Duplicate email semantic review decision at index ${index}`,
            "duplicate_email_semantic_review_decision",
          );
        }
        seen.add(normalized.reviewDecisionKey);
        return normalized;
      });
      const observedUnix = Math.floor(now() / 1000);
      return {
        complete: true,
        cursor: {
          document_version: EMAIL_REVIEW_DOCUMENT_VERSION,
          observed_unix: observedUnix,
          decision_count: decisions.length,
          authority_mode: EMAIL_REVIEW_AUTHORITY_MODE,
        },
        items: decisions.map((decision) => ({
          entityType: EMAIL_REVIEW_ENTITY_TYPE,
          entityKey: decision.reviewDecisionKey,
          payload: decision,
          evidence: {
            source: "local_email_semantic_reviews",
            documentVersion: EMAIL_REVIEW_DOCUMENT_VERSION,
            authorityMode: EMAIL_REVIEW_AUTHORITY_MODE,
            reviewDecisionKey: decision.reviewDecisionKey,
            candidateFamily: decision.candidateFamily,
            candidateKeyHash: sha256(decision.candidateKey),
            reviewedUnix: decision.reviewedUnix,
            reviewedByHash: sha256(decision.reviewedBy),
          },
        })),
      };
    },
  });
}

export class LocalEmailSemanticReviewsError extends Error {
  constructor(message, code = "local_email_semantic_reviews_error", cause) {
    super(message, { cause });
    this.name = "LocalEmailSemanticReviewsError";
    this.code = code;
  }
}

function readDocument(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (cause) {
    throw new LocalEmailSemanticReviewsError(
      "Email semantic review source file does not exist or is unreadable",
      "email_semantic_review_source_unavailable",
      cause,
    );
  }
  if (!stat.isFile()) {
    throw new LocalEmailSemanticReviewsError(
      "Email semantic review source path is not a file",
      "email_semantic_review_source_unavailable",
    );
  }
  if (stat.size > MAX_FILE_BYTES) {
    throw new LocalEmailSemanticReviewsError(
      "Email semantic review source file is too large",
      "email_semantic_review_source_too_large",
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (cause) {
    throw new LocalEmailSemanticReviewsError(
      "Email semantic review source file is not valid JSON",
      "invalid_email_semantic_review_document",
      cause,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
      || parsed.version !== EMAIL_REVIEW_DOCUMENT_VERSION
      || parsed.authorityMode !== EMAIL_REVIEW_AUTHORITY_MODE
      || !Array.isArray(parsed.decisions)) {
    throw new LocalEmailSemanticReviewsError(
      `Email semantic review document must use version ${EMAIL_REVIEW_DOCUMENT_VERSION}, authorityMode ${EMAIL_REVIEW_AUTHORITY_MODE}, and a decisions array`,
      "invalid_email_semantic_review_document",
    );
  }
  return parsed;
}
