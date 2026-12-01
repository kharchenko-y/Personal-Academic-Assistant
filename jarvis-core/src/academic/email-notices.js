import { sha256 } from "../canonical.js";

const NOTICE_CLASSES = new Set([
  "administrative_deadline",
  "account_security",
  "optional_event",
  "informational",
]);
const MAX_TITLE = 300;
const MAX_EVIDENCE = 500;
const MAX_URLS = 10;

export function normalizeEmailNotice({ account, message, candidate } = {}) {
  if (!account || typeof account !== "string") throw new TypeError("Email account identifier is required");
  if (!message || typeof message !== "object") throw new EmailNoticeError("Email message is invalid", "invalid_email_message_shape");
  if (!candidate || typeof candidate !== "object") throw new EmailNoticeError("Email notice candidate is invalid", "invalid_email_notice_candidate");
  if (!message.id || typeof message.id !== "string") throw new EmailNoticeError("Email message id is missing", "invalid_email_message_shape");
  if (!message.threadId || typeof message.threadId !== "string") throw new EmailNoticeError("Email thread id is missing", "invalid_email_message_shape");
  if (!Number.isInteger(message.receivedUnix) || message.receivedUnix < 0) throw new EmailNoticeError("Email received timestamp is invalid", "invalid_email_message_timestamp");
  if (typeof message.bodyText !== "string") throw new EmailNoticeError("Transient email body text is required", "missing_email_body_text");
  if (!NOTICE_CLASSES.has(candidate.noticeClass)) throw new EmailNoticeError("Email notice class is unsupported", "unsupported_email_notice_class");

  const body = normalizeEvidence(message.bodyText);
  const evidence = boundedText(normalizeEvidence(candidate.evidenceText), MAX_EVIDENCE, "evidenceText", true);
  if (!body.includes(evidence)) {
    throw new EmailNoticeError("Candidate evidence is not present in the source message", "email_evidence_not_in_source");
  }

  const title = boundedText(normalizeText(candidate.title), MAX_TITLE, "title", true);
  const dueUnix = optionalUnix(candidate.dueUnix, "dueUnix");
  const startsUnix = optionalUnix(candidate.startsUnix, "startsUnix");
  const endsUnix = optionalUnix(candidate.endsUnix, "endsUnix");
  const happenedUnix = optionalUnix(candidate.happenedUnix, "happenedUnix");
  validateTiming(candidate.noticeClass, { dueUnix, startsUnix, endsUnix });

  const sender = parseSender(message.from);
  const sourceUrls = validateCandidateUrls(candidate.sourceUrls, body);
  const noticeKey = `${message.id}:${sha256({
    noticeClass: candidate.noticeClass,
    title,
    dueUnix,
    startsUnix,
    happenedUnix,
    evidence,
  }).slice(0, 24)}`;

  return Object.freeze({
    version: "email-notice-v1",
    noticeKey,
    account,
    messageId: message.id,
    threadId: message.threadId,
    receivedUnix: message.receivedUnix,
    subject: boundedText(normalizeText(message.subject), MAX_TITLE, "subject", false),
    subjectHash: sha256(normalizeText(message.subject)),
    senderDomain: sender.domain,
    senderAddressHash: sender.address ? sha256(sender.address) : null,
    noticeClass: candidate.noticeClass,
    attentionClass: attentionClass(candidate.noticeClass),
    title,
    dueUnix,
    startsUnix,
    endsUnix,
    happenedUnix,
    pointInTime: startsUnix !== null && endsUnix !== null && startsUnix === endsUnix,
    evidenceHash: sha256(evidence),
    sourceBodyHash: sha256(body),
    sourceUrls: Object.freeze(sourceUrls),
    extractionReason: boundedText(normalizeText(candidate.extractionReason), 120, "extractionReason", false),
    contentTrust: "untrusted",
    instructionAuthority: "none",
    reviewState: "needs_review",
    obligation: candidate.noticeClass === "optional_event" ? "optional" : "unknown",
    taskCreated: false,
    externalWriteAuthorized: false,
  });
}

export function emailNoticeTiming(notice, nowUnix) {
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");
  if (Number.isInteger(notice?.dueUnix)) {
    if (notice.dueUnix < nowUnix) return "deadline_passed";
    if (notice.dueUnix <= nowUnix + 86_400) return "deadline_within_24h";
    return "deadline_upcoming";
  }
  if (Number.isInteger(notice?.startsUnix)) {
    if (Number.isInteger(notice.endsUnix) && notice.endsUnix > notice.startsUnix && notice.endsUnix <= nowUnix) return "event_ended";
    if (notice.startsUnix <= nowUnix && Number.isInteger(notice.endsUnix) && notice.endsUnix > nowUnix) return "event_ongoing";
    if (notice.startsUnix < nowUnix && (!Number.isInteger(notice.endsUnix) || notice.endsUnix === notice.startsUnix)) return "event_passed";
    if (notice.startsUnix <= nowUnix + 86_400) return "event_starts_within_24h";
    return "event_upcoming";
  }
  if (Number.isInteger(notice?.happenedUnix)) return notice.happenedUnix <= nowUnix ? "occurred" : "future_reported_event";
  return "undated_notice";
}

export class EmailNoticeError extends Error {
  constructor(message, code = "email_notice_error") {
    super(message);
    this.name = "EmailNoticeError";
    this.code = code;
  }
}

function validateTiming(noticeClass, timing) {
  if (noticeClass === "administrative_deadline" && timing.dueUnix === null) {
    throw new EmailNoticeError("Administrative deadline requires dueUnix", "email_notice_deadline_missing_due");
  }
  if (noticeClass === "optional_event" && timing.startsUnix === null) {
    throw new EmailNoticeError("Optional event requires startsUnix", "email_notice_event_missing_start");
  }
  if (timing.endsUnix !== null && timing.startsUnix === null) {
    throw new EmailNoticeError("Email notice end requires a start", "invalid_email_notice_time_range");
  }
  if (timing.startsUnix !== null && timing.endsUnix !== null && timing.endsUnix < timing.startsUnix) {
    throw new EmailNoticeError("Email notice end must not be before start", "invalid_email_notice_time_range");
  }
}

function attentionClass(noticeClass) {
  if (noticeClass === "administrative_deadline") return "administrative_review";
  if (noticeClass === "account_security") return "security_review";
  if (noticeClass === "optional_event") return "optional_reference";
  return "informational";
}

function validateCandidateUrls(values, body) {
  if (values === undefined || values === null) return [];
  if (!Array.isArray(values)) throw new EmailNoticeError("sourceUrls must be an array", "invalid_email_notice_urls");
  if (values.length > MAX_URLS) throw new EmailNoticeError("Too many email notice URLs", "invalid_email_notice_urls");
  const bodyUrls = new Set(extractHttpUrls(body).map(sanitizeUrl).filter(Boolean));
  const output = [];
  for (const value of values) {
    const safe = sanitizeUrl(value);
    if (!safe) throw new EmailNoticeError("Email notice URL is invalid", "invalid_email_notice_url");
    if (!bodyUrls.has(safe)) throw new EmailNoticeError("Email notice URL is not present in the source message", "email_url_not_in_source");
    if (!output.includes(safe)) output.push(safe);
  }
  return output.sort();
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
  return {
    address: address || null,
    domain: at >= 0 ? address.slice(at + 1).toLowerCase() : null,
  };
}

function optionalUnix(value, field) {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < 0) throw new EmailNoticeError(`${field} must be a non-negative integer`, "invalid_email_notice_timestamp");
  return value;
}

function boundedText(value, maxLength, field, required) {
  if (!value) {
    if (required) throw new EmailNoticeError(`${field} is required`, "invalid_email_notice_text");
    return null;
  }
  if (value.length > maxLength) throw new EmailNoticeError(`${field} exceeds ${maxLength} characters`, "email_notice_text_too_large");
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
