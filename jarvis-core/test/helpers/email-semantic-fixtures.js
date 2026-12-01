import { normalizeAcademicEmailCommitment } from "../../src/academic/email-commitments.js";
import {
  createEmailSemanticCandidateProvenance,
} from "../../src/academic/email-semantic-candidate-provenance.js";
import {
  createEmailSemanticReviewAuthorityEvent,
} from "../../src/academic/email-semantic-review-authority.js";

export function canonicalEmailCommitment({
  messageId = "msg-1",
  threadId = "thread-1",
  receivedUnix = 1_000,
  subject = "Deadline changed",
  from = "Teacher <teacher@vu-lt.example.test>",
  kind = "deadline",
  title = "Submit seminar task",
  courseHint = "WWW Development Technologies",
  location = null,
  dueUnix = 2_000,
  startsUnix = null,
  endsUnix = null,
  evidenceText = "submit by Friday",
  extractionReason = "explicit deadline",
  sourceUrls = [],
} = {}) {
  const bodyText = `Course update: ${evidenceText}.`;
  return normalizeAcademicEmailCommitment({
    account: "gmail.test",
    message: {
      id: messageId,
      threadId,
      receivedUnix,
      bodyText,
      subject,
      from,
    },
    candidate: {
      kind,
      title,
      courseHint,
      location,
      dueUnix,
      startsUnix,
      endsUnix,
      evidenceText,
      extractionReason,
      sourceUrls,
    },
  });
}

export function candidateProvenanceRecord(candidate, {
  provenanceSequence = 1,
  recordedUnix = 1_050,
} = {}) {
  return Object.freeze({
    ...createEmailSemanticCandidateProvenance({ candidate, recordedUnix }),
    provenanceSequence,
  });
}

export function verifiedCandidateProvenanceModel(record) {
  return Object.freeze({
    version: "email-semantic-candidate-provenance-read-model-v1",
    status: "verified",
    durableStateValid: true,
    candidateProvenanceAvailable: true,
    records: Object.freeze([record]),
  });
}

export function authorityRecord(reviewDecision, provenanceRecord, {
  authoritySequence = 2,
  recordedUnix = reviewDecision.reviewedUnix + 1,
} = {}) {
  return Object.freeze({
    ...createEmailSemanticReviewAuthorityEvent({
      reviewDecision,
      candidateProvenance: provenanceRecord,
      recordedUnix,
    }),
    authoritySequence,
  });
}

export function verifiedAuthorityModel(record) {
  return Object.freeze({
    version: "email-semantic-review-authority-read-model-v2",
    status: "verified",
    durableStateValid: true,
    correlationAuthorityAvailable: true,
    records: Object.freeze([record]),
  });
}
