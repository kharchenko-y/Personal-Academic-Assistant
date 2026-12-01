import { sha256 } from "../canonical.js";

const COMMITMENT_KINDS = new Set([
  "deadline",
  "required_action",
  "schedule_change",
  "location_change",
  "cancellation",
  "announcement",
]);
const MAX_TITLE = 300;
const MAX_COURSE_HINT = 200;
const MAX_LOCATION = 300;
const MAX_EVIDENCE = 500;
const MAX_URLS = 10;
const CANONICAL_COMMITMENTS = new WeakSet();

export function normalizeAcademicEmailCommitment({
  account,
  message,
  candidate,
} = {}) {
  if (!account || typeof account !== "string") throw new TypeError("Email account identifier is required");
  if (!message || typeof message !== "object") throw new EmailCommitmentError("Email message is invalid", "invalid_email_message_shape");
  if (!candidate || typeof candidate !== "object") throw new EmailCommitmentError("Email commitment candidate is invalid", "invalid_email_candidate_shape");
  if (!message.id || typeof message.id !== "string") throw new EmailCommitmentError("Email message id is missing", "invalid_email_message_shape");
  if (!message.threadId || typeof message.threadId !== "string") throw new EmailCommitmentError("Email thread id is missing", "invalid_email_message_shape");
  if (!Number.isInteger(message.receivedUnix) || message.receivedUnix < 0) throw new EmailCommitmentError("Email received timestamp is invalid", "invalid_email_message_timestamp");
  if (typeof message.bodyText !== "string") throw new EmailCommitmentError("Transient email body text is required for evidence validation", "missing_email_body_text");
  if (!COMMITMENT_KINDS.has(candidate.kind)) throw new EmailCommitmentError("Academic email commitment kind is unsupported", "unsupported_email_commitment_kind");

  const body = normalizeEvidence(message.bodyText);
  const evidence = boundedText(normalizeEvidence(candidate.evidenceText), MAX_EVIDENCE, "evidenceText", { required: true });
  if (!body.includes(evidence)) {
    throw new EmailCommitmentError("Candidate evidence is not present in the source message", "email_evidence_not_in_source");
  }

  const title = boundedText(normalizeText(candidate.title), MAX_TITLE, "title", { required: true });
  const courseHint = boundedText(normalizeText(candidate.courseHint), MAX_COURSE_HINT, "courseHint");
  const location = boundedText(normalizeText(candidate.location), MAX_LOCATION, "location");
  const dueUnix = optionalUnix(candidate.dueUnix, "dueUnix");
  const startsUnix = optionalUnix(candidate.startsUnix, "startsUnix");
  const endsUnix = optionalUnix(candidate.endsUnix, "endsUnix");
  if (endsUnix !== null && startsUnix === null) throw new EmailCommitmentError("Email commitment end requires a start", "invalid_email_commitment_time_range");
  if (startsUnix !== null && endsUnix !== null && endsUnix <= startsUnix) {
    throw new EmailCommitmentError("Email commitment end must be after start", "invalid_email_commitment_time_range");
  }
  validateKindTiming(candidate.kind, { dueUnix, startsUnix, endsUnix });

  const sender = parseSender(message.from);
  const sourceUrls = validateCandidateUrls(candidate.sourceUrls, body);
  const candidateKey = buildCandidateKey({
    messageId: message.id,
    kind: candidate.kind,
    title,
    dueUnix,
    startsUnix,
    evidence,
  });

  const normalized = Object.freeze({
    version: "academic-email-commitment-v1",
    candidateKey,
    account,
    messageId: message.id,
    threadId: message.threadId,
    receivedUnix: message.receivedUnix,
    subject: boundedText(normalizeText(message.subject), MAX_TITLE, "subject"),
    subjectHash: sha256(normalizeText(message.subject)),
    senderDomain: sender.domain,
    senderAddressHash: sender.address ? sha256(sender.address) : null,
    kind: candidate.kind,
    title,
    courseHint,
    location,
    dueUnix,
    startsUnix,
    endsUnix,
    evidenceHash: sha256(evidence),
    sourceBodyHash: sha256(body),
    sourceUrls: Object.freeze(sourceUrls),
    extractionReason: normalizeReason(candidate.extractionReason),
    contentTrust: "untrusted",
    instructionAuthority: "none",
    reviewState: "needs_review",
    taskCreated: false,
    externalWriteAuthorized: false,
  });
  CANONICAL_COMMITMENTS.add(normalized);
  return normalized;
}

export function isCanonicalAcademicEmailCommitment(value) {
  return Boolean(value)
    && typeof value === "object"
    && value.version === "academic-email-commitment-v1"
    && CANONICAL_COMMITMENTS.has(value);
}

export function assertCanonicalAcademicEmailCommitment(value) {
  if (!isCanonicalAcademicEmailCommitment(value)) {
    throw new EmailCommitmentError(
      "Academic email commitment lacks trusted runtime normalization provenance",
      "email_commitment_canonical_provenance_required",
    );
  }
  return value;
}

export function emailCommitmentTiming(commitment, nowUnix) {
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");
  if (Number.isInteger(commitment?.dueUnix)) {
    if (commitment.dueUnix < nowUnix) return "deadline_passed";
    if (commitment.dueUnix <= nowUnix + 86_400) return "deadline_within_24h";
    return "deadline_upcoming";
  }
  if (Number.isInteger(commitment?.startsUnix)) {
    if (Number.isInteger(commitment.endsUnix) && commitment.endsUnix <= nowUnix) return "event_ended";
    if (commitment.startsUnix <= nowUnix && (!Number.isInteger(commitment.endsUnix) || commitment.endsUnix > nowUnix)) return "event_ongoing";
    if (commitment.startsUnix <= nowUnix + 86_400) return "event_starts_within_24h";
    return "event_upcoming";
  }
  return "undated_candidate";
}

export class EmailCommitmentError extends Error {
  constructor(message, code = "email_commitment_error") {
    super(message);
    this.name = "EmailCommitmentError";
    this.code = code;
  }
}

function validateKindTiming(kind, timing) {
  if (kind === "deadline" && timing.dueUnix === null) {
    throw new EmailCommitmentError("Deadline candidate requires dueUnix", "email_deadline_missing_due");
  }
  if (["schedule_change", "location_change", "cancellation"].includes(kind)
    && timing.startsUnix === null && timing.dueUnix === null) {
    throw new EmailCommitmentError(`${kind} candidate requires a referenced time`, "email_schedule_candidate_missing_time");
  }
}

function validateCandidateUrls(values, body) {
  if (values === undefined || values === null) return [];
  if (!Array.isArray(values)) throw new EmailCommitmentError("sourceUrls must be an array", "invalid_email_candidate_urls");
  if (values.length > MAX_URLS) throw new EmailCommitmentError("Too many candidate source URLs", "invalid_email_candidate_urls");
  const sourceUrls = new Set(extractHttpUrls(body).map(sanitizeUrl).filter(Boolean));
  const normalized = [];
  for (const value of values) {
    const safe = sanitizeUrl(value);
    if (!safe) throw new EmailCommitmentError("Candidate source URL is invalid", "invalid_email_candidate_url");
    if (!sourceUrls.has(safe)) throw new EmailCommitmentError("Candidate source URL is not present in the source message", "email_url_not_in_source");
    if (!normalized.includes(safe)) normalized.push(safe);
  }
  return normalized.sort();
}

function extractHttpUrls(text) {
  return text.match(/https?:\/\/[^\s<>"']+/gi)?.map((value) => value.replace(/[),.;!?]+$/g, "")) || [];
}

function sanitizeUrl(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    const url = new URL(value);
    if (!new Set(["http:", "https:"]).has(url.protocol)) return null;
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/token|key|auth|secret|session/i.test(key)) url.searchParams.delete(key);
    }
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function parseSender(value) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  const bracketMatch = text.match(/<([^<>\s]+@[^<>\s]+)>/);
  const directMatch = text.match(/\b([^\s<>@]+@[^\s<>@]+)\b/);
  const address = (bracketMatch?.[1] || directMatch?.[1] || "").replace(/[>,;]+$/g, "");
  const at = address.lastIndexOf("@");
  const domain = at >= 0 ? address.slice(at + 1).toLowerCase() : null;
  return { address: address || null, domain: domain || null };
}

function buildCandidateKey({ messageId, kind, title, dueUnix, startsUnix, evidence }) {
  return `${messageId}:${sha256({ kind, title, dueUnix, startsUnix, evidence }).slice(0, 24)}`;
}

function normalizeReason(value) {
  const normalized = normalizeText(value);
  return normalized ? boundedText(normalized, 120, "extractionReason") : null;
}

function optionalUnix(value, field) {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < 0) throw new EmailCommitmentError(`${field} must be a non-negative integer`, "invalid_email_commitment_timestamp");
  return value;
}

function boundedText(value, maxLength, field, { required = false } = {}) {
  if (!value) {
    if (required) throw new EmailCommitmentError(`${field} is required`, "invalid_email_candidate_text");
    return null;
  }
  if (value.length > maxLength) throw new EmailCommitmentError(`${field} exceeds ${maxLength} characters`, "email_candidate_text_too_large");
  return value;
}

function normalizeEvidence(value) {
  return normalizeText(value).replace(/\s+/g, " ").trim();
}

function normalizeText(value) {
  return typeof value === "string"
    ? value.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").trim()
    : "";
}
