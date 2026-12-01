import { sha256 } from "../canonical.js";
import { normalizeTeamsSignal } from "./teams-signals.js";
import { normalizeAcademicChangeCandidate } from "./critical-academic-conflicts.js";

const MAX_SUBJECT = 300;
const MAX_ID = 600;
const MAX_SENDER = 600;
const MAX_BODY = 500_000;
const MAX_HTML = 750_000;
const MAX_EVIDENCE = 700;
const MAX_PREVIEW = 900;
const MAX_NAME = 240;
const CHANGE_TYPES = new Set(["time_change", "deadline_change", "cancellation", "location_change"]);
const SIGNAL_KINDS = new Set(["channel_post", "channel_reply", "chat_message", "activity", "assignment", "meeting_change", "unknown"]);

export function normalizeTeamsMissedActivityEmail({ account, message, candidate } = {}) {
  const normalizedAccount = boundedText(account, 240, "account", true);
  const source = normalizeMessage(message);
  const recognition = recognizeTeamsMissedActivityEmail(source);
  if (!recognition.recognized) {
    throw new TeamsMissedActivityEmailError("Message is not a recognized Teams missed-activity email", "not_teams_missed_activity_email");
  }
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new TeamsMissedActivityEmailError("Teams missed-activity candidate is invalid", "invalid_teams_mail_candidate");
  }

  const evidenceText = boundedText(normalizeText(candidate.evidenceText), MAX_EVIDENCE, "evidenceText", true);
  const previewSource = boundedText(normalizeText(candidate.previewText ?? candidate.evidenceText), MAX_PREVIEW, "previewText", true);
  const normalizedBody = normalizeEvidence(source.bodyText);
  if (!normalizedBody.includes(normalizeEvidence(evidenceText))) {
    throw new TeamsMissedActivityEmailError("Candidate evidence is not present in the transient source body", "teams_mail_evidence_not_in_source");
  }
  if (!normalizedBody.includes(normalizeEvidence(previewSource))) {
    throw new TeamsMissedActivityEmailError("Candidate preview is not present in the transient source body", "teams_mail_preview_not_in_source");
  }
  if (!normalizeEvidence(previewSource).includes(normalizeEvidence(evidenceText))) {
    throw new TeamsMissedActivityEmailError("Preview must contain the validated academic evidence", "teams_mail_preview_missing_evidence");
  }

  const signalKind = enumValue(candidate.signalKind ?? "activity", SIGNAL_KINDS, "signalKind");
  const teamName = boundedText(candidate.teamName, MAX_NAME, "teamName", false);
  const channelName = boundedText(candidate.channelName, MAX_NAME, "channelName", false);
  const author = boundedText(candidate.author, MAX_NAME, "author", false);
  const title = boundedText(candidate.title, MAX_SUBJECT, "title", true);
  const publishedUnix = optionalUnix(candidate.publishedUnix, "publishedUnix");
  const safePreview = sanitizeDurablePreview(previewSource);
  if (!safePreview) throw new TeamsMissedActivityEmailError("Academic preview became empty after privacy redaction", "empty_teams_mail_preview");

  const academicChange = candidate.academicChange
    ? normalizeMailAcademicChange(candidate.academicChange, source.receivedUnix)
    : null;
  const academicChangeFingerprint = academicChange ? buildTeamsAcademicChangeFingerprint(academicChange.fingerprintInput) : null;

  const noticeFingerprint = sha256({
    family: "teams_missed_activity",
    signalKind,
    teamName: normalizeFingerprintText(teamName),
    channelName: normalizeFingerprintText(channelName),
    author: normalizeFingerprintText(author),
    title: normalizeFingerprintText(title),
    preview: normalizeFingerprintText(safePreview),
    publishedUnix,
    academicChangeFingerprint,
  });
  const deliveryKey = `gmail-delivery:${sha256(`${normalizedAccount}\n${source.id}`).slice(0, 40)}`;
  const sourceMessageFingerprint = source.internetMessageId
    ? sha256(normalizeMessageId(source.internetMessageId))
    : null;
  const evidenceHash = sha256(normalizeEvidence(evidenceText));

  const teamsSignal = normalizeTeamsSignal({
    bridge: "mail_bridge",
    kind: signalKind,
    observedUnix: source.receivedUnix,
    publishedUnix,
    providerId: `teams-missed-mail:${noticeFingerprint}`,
    teamName,
    channelName,
    author,
    title,
    textPreview: safePreview,
    attachments: [],
  });

  const changeCandidate = academicChange
    ? normalizeAcademicChangeCandidate({
        candidateKey: `teams-change:${academicChangeFingerprint.slice(0, 48)}`,
        sourceType: "teams",
        changeType: academicChange.changeType,
        courseName: academicChange.courseName,
        title: academicChange.title,
        observedUnix: source.receivedUnix,
        newStartsUnix: academicChange.newStartsUnix,
        newEndsUnix: academicChange.newEndsUnix,
        newDeadlineUnix: academicChange.newDeadlineUnix,
        newLocation: academicChange.newLocation,
        evidenceRef: `teams-mail-evidence:${evidenceHash.slice(0, 32)}`,
      })
    : null;

  return Object.freeze({
    version: "teams-missed-activity-email-v1",
    family: "teams_missed_activity",
    bridge: "mail_bridge",
    deliveryKey,
    noticeFingerprint,
    academicChangeFingerprint,
    gmailMessageIdHash: sha256(source.id),
    gmailThreadIdHash: sha256(source.threadId),
    internetMessageIdHash: sourceMessageFingerprint,
    receivedUnix: source.receivedUnix,
    subject: boundedText(normalizeText(source.subject), MAX_SUBJECT, "subject", false),
    subjectHash: sha256(normalizeText(source.subject)),
    senderDomain: source.sender.domain,
    senderAddressHash: source.sender.address ? sha256(source.sender.address) : null,
    forwardingMarkerObserved: recognition.forwardingMarkerObserved,
    teamsSignal,
    academicChangeCandidate: changeCandidate,
    reportedPreviousStartsUnix: academicChange?.reportedPreviousStartsUnix ?? null,
    evidenceHash,
    sourceBodyHash: sha256(normalizedBody),
    sourceHtmlHash: source.bodyHtml ? sha256(source.bodyHtml) : null,
    rawBodyPersisted: false,
    rawHtmlPersisted: false,
    urlsPersisted: false,
    participantMetadataPersisted: false,
    contentTrust: "untrusted",
    instructionAuthority: "none",
    reviewState: changeCandidate ? "needs_review" : "reference_only",
    taskCreated: false,
    externalWriteAuthorized: false,
    absenceClaimAllowed: false,
  });
}

export function recognizeTeamsMissedActivityEmail(message) {
  const source = message?.bodyText !== undefined ? message : normalizeMessage(message);
  const haystack = `${normalizeText(source.subject)}\n${normalizeText(source.bodyText)}`.toLocaleLowerCase("en-US");
  const teamsMarker = /\bmicrosoft\s+teams\b/.test(haystack);
  const missedMarker = /\bmissed\s+activit(?:y|ies)\b/.test(haystack)
    || /\bactivity\s+(?:you(?:'|’)ve|you have)\s+missed\b/.test(haystack);
  const forwardingMarkerObserved = /^(?:fwd?|wg):/i.test(normalizeText(source.subject))
    || /-{2,}\s*forwarded message\s*-{2,}/i.test(source.bodyText)
    || hasForwardingHeader(source.headers);
  return Object.freeze({
    recognized: teamsMarker && missedMarker,
    family: teamsMarker && missedMarker ? "teams_missed_activity" : null,
    teamsMarker,
    missedMarker,
    forwardingMarkerObserved,
  });
}

export function buildTeamsAcademicChangeFingerprint(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TeamsMissedActivityEmailError("Academic change fingerprint input is invalid", "invalid_teams_change_fingerprint");
  }
  const changeType = enumValue(value.changeType, CHANGE_TYPES, "changeType");
  const normalized = {
    changeType,
    courseName: normalizeFingerprintText(boundedText(value.courseName, MAX_NAME, "courseName", false)),
    title: normalizeFingerprintText(boundedText(value.title, MAX_SUBJECT, "title", false)),
    reportedPreviousStartsUnix: optionalUnix(value.reportedPreviousStartsUnix, "reportedPreviousStartsUnix"),
    newStartsUnix: optionalUnix(value.newStartsUnix, "newStartsUnix"),
    newEndsUnix: optionalUnix(value.newEndsUnix, "newEndsUnix"),
    newDeadlineUnix: optionalUnix(value.newDeadlineUnix, "newDeadlineUnix"),
    newLocation: normalizeFingerprintText(boundedText(value.newLocation, MAX_SUBJECT, "newLocation", false)),
  };
  validateChangeTiming(normalized);
  return sha256(normalized);
}

export function compareTeamsMissedActivityIdentity(a, b) {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return "distinct";
  if (a.deliveryKey && a.deliveryKey === b.deliveryKey) return "same_delivery";
  if (a.internetMessageIdHash && a.internetMessageIdHash === b.internetMessageIdHash) return "same_source_message";
  if (a.noticeFingerprint && a.noticeFingerprint === b.noticeFingerprint) return "same_notice";
  if (a.academicChangeFingerprint && a.academicChangeFingerprint === b.academicChangeFingerprint) return "same_academic_change";
  return "distinct";
}

export class TeamsMissedActivityEmailError extends Error {
  constructor(message, code = "teams_missed_activity_email_error") {
    super(message);
    this.name = "TeamsMissedActivityEmailError";
    this.code = code;
  }
}

function normalizeMessage(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    throw new TeamsMissedActivityEmailError("Gmail-like message is invalid", "invalid_teams_mail_message");
  }
  const id = boundedText(message.id, MAX_ID, "message.id", true);
  const threadId = boundedText(message.threadId, MAX_ID, "message.threadId", true);
  const receivedUnix = requiredUnix(message.receivedUnix, "message.receivedUnix");
  const subject = boundedText(message.subject, MAX_SUBJECT, "message.subject", false) ?? "";
  const from = boundedText(message.from, MAX_SENDER, "message.from", false) ?? "";
  const bodyText = boundedRaw(message.bodyText, MAX_BODY, "message.bodyText", true);
  const bodyHtml = boundedRaw(message.bodyHtml, MAX_HTML, "message.bodyHtml", false);
  const internetMessageId = boundedText(message.internetMessageId, MAX_ID, "message.internetMessageId", false);
  const headers = normalizeHeaders(message.headers);
  return Object.freeze({
    id,
    threadId,
    receivedUnix,
    subject,
    from,
    bodyText,
    bodyHtml,
    internetMessageId,
    headers,
    sender: parseSender(from),
  });
}

function normalizeMailAcademicChange(value, observedUnix) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TeamsMissedActivityEmailError("Academic change is invalid", "invalid_teams_mail_academic_change");
  }
  const changeType = enumValue(value.changeType, CHANGE_TYPES, "changeType");
  const courseName = boundedText(value.courseName, MAX_NAME, "courseName", false);
  const title = boundedText(value.title, MAX_SUBJECT, "academicChange.title", false);
  if (!courseName && !title) {
    throw new TeamsMissedActivityEmailError("Academic change requires courseName or title", "invalid_teams_mail_academic_change");
  }
  const result = {
    changeType,
    courseName,
    title,
    reportedPreviousStartsUnix: optionalUnix(value.reportedPreviousStartsUnix, "reportedPreviousStartsUnix"),
    newStartsUnix: optionalUnix(value.newStartsUnix, "newStartsUnix"),
    newEndsUnix: optionalUnix(value.newEndsUnix, "newEndsUnix"),
    newDeadlineUnix: optionalUnix(value.newDeadlineUnix, "newDeadlineUnix"),
    newLocation: boundedText(value.newLocation, MAX_SUBJECT, "newLocation", false),
    observedUnix,
  };
  validateChangeTiming(result);
  return Object.freeze({ ...result, fingerprintInput: Object.freeze({ ...result }) });
}

function validateChangeTiming(value) {
  if (value.newStartsUnix !== null && value.newEndsUnix !== null && value.newEndsUnix < value.newStartsUnix) {
    throw new TeamsMissedActivityEmailError("Academic change end precedes start", "invalid_teams_mail_academic_change_time");
  }
  if (value.changeType === "time_change" && value.newStartsUnix === null) {
    throw new TeamsMissedActivityEmailError("Time change requires newStartsUnix", "invalid_teams_mail_academic_change_time");
  }
  if (value.changeType === "deadline_change" && value.newDeadlineUnix === null) {
    throw new TeamsMissedActivityEmailError("Deadline change requires newDeadlineUnix", "invalid_teams_mail_academic_change_time");
  }
  if (value.changeType === "location_change" && !value.newLocation) {
    throw new TeamsMissedActivityEmailError("Location change requires newLocation", "invalid_teams_mail_academic_change");
  }
}

function sanitizeDurablePreview(value) {
  return normalizeText(value)
    .replace(/https?:\/\/[^\s<>"']+/gi, "[link]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[email]")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_PREVIEW);
}

function normalizeHeaders(value) {
  if (value === undefined || value === null) return Object.freeze({});
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TeamsMissedActivityEmailError("Message headers must be an object", "invalid_teams_mail_headers");
  }
  const result = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof key !== "string" || key.length > 120 || typeof raw !== "string" || raw.length > 2_000) continue;
    result[key.toLowerCase()] = raw;
  }
  return Object.freeze(result);
}

function hasForwardingHeader(headers) {
  if (!headers || typeof headers !== "object") return false;
  return Object.keys(headers).some((key) => /^(x-forwarded-|x-original-|resent-)/i.test(key));
}

function parseSender(value) {
  const text = typeof value === "string" ? value.trim().toLocaleLowerCase("en-US") : "";
  const bracketMatch = text.match(/<([^<>\s]+@[^<>\s]+)>/);
  const directMatch = text.match(/\b([^\s<>@]+@[^\s<>@]+)\b/);
  const address = (bracketMatch?.[1] || directMatch?.[1] || "").replace(/[>,;]+$/g, "");
  const at = address.lastIndexOf("@");
  return Object.freeze({
    address: address || null,
    domain: at >= 0 ? address.slice(at + 1) : null,
  });
}

function normalizeMessageId(value) {
  return normalizeText(value).toLocaleLowerCase("en-US").replace(/^<|>$/g, "");
}

function normalizeFingerprintText(value) {
  return typeof value === "string"
    ? value.normalize("NFKC").toLocaleLowerCase("en-US").replace(/\s+/g, " ").trim()
    : null;
}

function normalizeEvidence(value) {
  return normalizeText(value).replace(/\s+/g, " ").trim();
}

function normalizeText(value) {
  return typeof value === "string"
    ? value.normalize("NFKC").replace(/\r\n?/g, "\n").replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").replace(/[ \t]+/g, " ").trim()
    : "";
}

function boundedText(value, maxLength, field, required = false) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new TeamsMissedActivityEmailError(`${field} is required`, "invalid_teams_mail_text");
    return null;
  }
  if (typeof value !== "string") throw new TeamsMissedActivityEmailError(`${field} must be text`, "invalid_teams_mail_text");
  const normalized = normalizeText(value);
  if (!normalized || normalized.length > maxLength) {
    throw new TeamsMissedActivityEmailError(`${field} is empty or too large`, "invalid_teams_mail_text");
  }
  return normalized;
}

function boundedRaw(value, maxLength, field, required = false) {
  if (value === undefined || value === null) {
    if (required) throw new TeamsMissedActivityEmailError(`${field} is required`, "invalid_teams_mail_body");
    return null;
  }
  if (typeof value !== "string" || value.length > maxLength) {
    throw new TeamsMissedActivityEmailError(`${field} is invalid or too large`, "invalid_teams_mail_body");
  }
  return value;
}

function enumValue(value, allowed, field) {
  if (typeof value !== "string" || !allowed.has(value)) {
    throw new TeamsMissedActivityEmailError(`${field} is invalid`, "invalid_teams_mail_candidate");
  }
  return value;
}

function requiredUnix(value, field) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TeamsMissedActivityEmailError(`${field} must be a non-negative integer`, "invalid_teams_mail_time");
  }
  return value;
}

function optionalUnix(value, field) {
  if (value === undefined || value === null) return null;
  return requiredUnix(value, field);
}
