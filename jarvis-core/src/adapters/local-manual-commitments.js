import fs from "node:fs";
import { normalizeManualCommitment } from "../academic/manual-commitments.js";

const MAX_FILE_BYTES = 256 * 1024;
const DOCUMENT_VERSION = 1;

export function createLocalManualCommitmentsAdapter({
  filePath,
  account = "local",
  now = Date.now,
} = {}) {
  if (!filePath || typeof filePath !== "string") throw new TypeError("manual commitment file path is required");
  if (!account || typeof account !== "string") throw new TypeError("manual commitment account is required");
  if (typeof now !== "function") throw new TypeError("now must be a function");

  return Object.freeze({
    sourceType: "manual_academic",
    sourceAccount: account,
    readOnly: true,
    async read() {
      const document = readDocument(filePath);
      const seen = new Set();
      const commitments = document.commitments.map((entry, index) => {
        const normalized = normalizeManualCommitment(entry);
        if (seen.has(normalized.id)) {
          throw new LocalManualCommitmentsError(
            `Duplicate manual commitment id at index ${index}: ${normalized.id}`,
            "duplicate_manual_commitment_id",
          );
        }
        seen.add(normalized.id);
        return normalized;
      });
      const observedUnix = Math.floor(now() / 1000);
      return {
        complete: true,
        cursor: {
          document_version: DOCUMENT_VERSION,
          observed_unix: observedUnix,
          commitment_count: commitments.length,
        },
        items: commitments.map((commitment) => ({
          entityType: "manual_commitment",
          entityKey: commitment.id,
          payload: commitment,
          evidence: {
            source: "local_manual_commitments",
            documentVersion: DOCUMENT_VERSION,
            commitmentId: commitment.id,
            confirmedAtUnix: commitment.confirmedAtUnix,
          },
        })),
      };
    },
  });
}

export class LocalManualCommitmentsError extends Error {
  constructor(message, code = "local_manual_commitments_error", cause) {
    super(message, { cause });
    this.name = "LocalManualCommitmentsError";
    this.code = code;
  }
}

function readDocument(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (cause) {
    throw new LocalManualCommitmentsError(
      "Manual commitment source file does not exist or is unreadable",
      "manual_commitment_source_unavailable",
      cause,
    );
  }
  if (!stat.isFile()) {
    throw new LocalManualCommitmentsError("Manual commitment source path is not a file", "manual_commitment_source_unavailable");
  }
  if (stat.size > MAX_FILE_BYTES) {
    throw new LocalManualCommitmentsError("Manual commitment source file is too large", "manual_commitment_source_too_large");
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (cause) {
    throw new LocalManualCommitmentsError("Manual commitment source file is not valid JSON", "invalid_manual_commitment_document", cause);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
    || parsed.version !== DOCUMENT_VERSION || !Array.isArray(parsed.commitments)) {
    throw new LocalManualCommitmentsError(
      `Manual commitment document must use version ${DOCUMENT_VERSION} and a commitments array`,
      "invalid_manual_commitment_document",
    );
  }
  return parsed;
}
