const GMAIL_STATES = new Set(["healthy", "degraded", "unavailable", "unknown"]);
const FORWARDING_STATES = new Set(["healthy", "unknown", "stale", "degraded"]);
const POLL_STATES = new Set(["ok", "malformed_teams_notice", "not_checked"]);

export function buildTeamsMissedActivityMailBridgeHealth({
  nowUnix,
  gmailReader,
  forwarding,
  latestPoll,
  lastTeamsEvidenceUnix = null,
} = {}) {
  requireUnix(nowUnix, "nowUnix");
  const gmail = normalizeGmailReader(gmailReader, nowUnix);
  const route = normalizeForwarding(forwarding, nowUnix);
  const poll = normalizePoll(latestPoll);
  const evidenceUnix = optionalUnix(lastTeamsEvidenceUnix, "lastTeamsEvidenceUnix");
  if (evidenceUnix !== null && evidenceUnix > nowUnix) throw invalid("lastTeamsEvidenceUnix cannot be in the future");

  let status;
  if (gmail.status === "unavailable") status = "unavailable";
  else if (gmail.status === "degraded" || route.status === "degraded" || route.status === "stale" || poll.status === "malformed_teams_notice") status = "degraded";
  else if (gmail.status === "unknown" || route.status === "unknown" || poll.status === "not_checked") status = "unknown";
  else status = "healthy";

  const limitations = [];
  if (gmail.status !== "healthy") limitations.push(`gmail_reader_${gmail.status}`);
  if (route.status !== "healthy") limitations.push(`forwarding_${route.status}`);
  if (poll.status === "malformed_teams_notice") limitations.push("teams_missed_notice_parse_gap");
  limitations.push("teams_mail_partial_only");
  limitations.push("teams_absence_unproven");

  return Object.freeze({
    version: "teams-missed-activity-mail-bridge-health-v1",
    bridge: "mail_bridge",
    status,
    quality: "partial",
    scopeComplete: false,
    checkedAtUnix: nowUnix,
    gmailReader: gmail,
    forwarding: route,
    latestPoll: poll,
    teamsEvidence: Object.freeze({
      lastEvidenceUnix: evidenceUnix,
      producedEvidenceInLatestPoll: poll.missedActivityEvidenceCount > 0,
    }),
    absenceClaimAllowed: false,
    canClaimNoTeamsUpdates: false,
    limitations: Object.freeze([...new Set(limitations)].sort()),
  });
}

export class TeamsMissedActivityMailHealthError extends Error {
  constructor(message, code = "teams_missed_activity_mail_health_error") {
    super(message);
    this.name = "TeamsMissedActivityMailHealthError";
    this.code = code;
  }
}

function normalizeGmailReader(value, nowUnix) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("gmailReader is required");
  if (!GMAIL_STATES.has(value.status)) throw invalid("gmailReader.status is invalid");
  const checkedAtUnix = optionalUnix(value.checkedAtUnix, "gmailReader.checkedAtUnix");
  const lastSuccessUnix = optionalUnix(value.lastSuccessUnix, "gmailReader.lastSuccessUnix");
  if (checkedAtUnix !== null && checkedAtUnix > nowUnix) throw invalid("gmailReader.checkedAtUnix cannot be in the future");
  if (lastSuccessUnix !== null && lastSuccessUnix > nowUnix) throw invalid("gmailReader.lastSuccessUnix cannot be in the future");
  if (checkedAtUnix !== null && lastSuccessUnix !== null && lastSuccessUnix > checkedAtUnix) throw invalid("gmailReader.lastSuccessUnix cannot exceed checkedAtUnix");
  return Object.freeze({ status: value.status, checkedAtUnix, lastSuccessUnix, errorCode: errorCode(value.errorCode) });
}

function normalizeForwarding(value, nowUnix) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("forwarding is required");
  if (!FORWARDING_STATES.has(value.status)) throw invalid("forwarding.status is invalid");
  const lastObservedUnix = optionalUnix(value.lastObservedUnix, "forwarding.lastObservedUnix");
  if (lastObservedUnix !== null && lastObservedUnix > nowUnix) throw invalid("forwarding.lastObservedUnix cannot be in the future");
  return Object.freeze({
    status: value.status,
    lastObservedUnix,
    evidenceKind: text(value.evidenceKind, 80),
    errorCode: errorCode(value.errorCode),
  });
}

function normalizePoll(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("latestPoll is required");
  if (!POLL_STATES.has(value.status)) throw invalid("latestPoll.status is invalid");
  const messagesSeen = count(value.messagesSeen, "latestPoll.messagesSeen");
  const missedActivityEvidenceCount = count(value.missedActivityEvidenceCount, "latestPoll.missedActivityEvidenceCount");
  const malformedTeamsNoticeCount = count(value.malformedTeamsNoticeCount, "latestPoll.malformedTeamsNoticeCount");
  if (missedActivityEvidenceCount > messagesSeen || malformedTeamsNoticeCount > messagesSeen) throw invalid("poll counts exceed messagesSeen");
  if (value.status === "malformed_teams_notice" && malformedTeamsNoticeCount === 0) throw invalid("malformed poll requires malformedTeamsNoticeCount");
  return Object.freeze({ status: value.status, messagesSeen, missedActivityEvidenceCount, malformedTeamsNoticeCount });
}

function invalid(message) {
  return new TeamsMissedActivityMailHealthError(message, "invalid_teams_missed_mail_health");
}

function requireUnix(value, field) {
  if (!Number.isInteger(value) || value < 0) throw invalid(`${field} is invalid`);
  return value;
}

function optionalUnix(value, field) {
  if (value === undefined || value === null) return null;
  return requireUnix(value, field);
}

function count(value, field) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000) throw invalid(`${field} is invalid`);
  return value;
}

function errorCode(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^[a-z0-9_.:-]{1,120}$/i.test(value)) throw invalid("errorCode is invalid");
  return value;
}

function text(value, maxLength) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw invalid("text value is invalid");
  const normalized = value.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > maxLength) throw invalid("text value is invalid");
  return normalized;
}
