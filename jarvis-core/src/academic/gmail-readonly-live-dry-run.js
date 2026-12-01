import { recognizeTeamsMissedActivityEmail } from "./teams-missed-activity-email.js";

export const OBSERVED_TEAMS_MAIL_SENDER = "no-reply@teams.mail.microsoft";

export const DEFAULT_GMAIL_LIVE_QUERY_FAMILIES = Object.freeze([
  Object.freeze({ id: "vu_academic", query: "from:vu.lt" }),
  // Routing only: semantic missed-activity recognition remains downstream and independent.
  Object.freeze({ id: "teams_missed_activity", query: `from:${OBSERVED_TEAMS_MAIL_SENDER}` }),
]);

export function summarizeGmailReadonlyLiveDryRun({ poll, health, connectionId = "default" } = {}) {
  assertPoll(poll);
  assertHealth(health);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(connectionId)) {
    throw new TypeError("connectionId has an invalid format");
  }

  let teamsQueryMatchedMessages = 0;
  let teamsRecognizedMessages = 0;
  for (const envelope of poll.envelopes) {
    assertTransientEnvelope(envelope);
    if (!envelope.matchedQueryFamilyIds.includes("teams_missed_activity")) continue;
    teamsQueryMatchedMessages += 1;
    if (recognizeTeamsMissedActivityEmail(envelope).recognized) teamsRecognizedMessages += 1;
  }

  const familyStats = poll.familyStats.map((item) => Object.freeze({
    id: item.id,
    pagesRead: item.pagesRead,
    listedMessages: item.listedMessages,
  }));

  return Object.freeze({
    version: "gmail-readonly-live-acquisition-dry-run-v1",
    provider: "gmail",
    state: health.state,
    connectionId,
    pollSucceeded: poll.pollSucceeded,
    scopeComplete: poll.scopeComplete,
    zeroMatchingMessages: poll.zeroMatchingMessages,
    paginationTruncated: poll.paginationTruncated,
    bodyCoverageLimited: poll.bodyCoverageLimited,
    matchedMessages: poll.matchedMessages,
    acquiredMessages: poll.acquiredMessages,
    duplicateProviderIds: poll.duplicateProviderIds,
    familyStats: Object.freeze(familyStats),
    teamsQueryMatchedMessages,
    teamsRecognizedMessages,
    queryPlanFingerprint: poll.queryPlanFingerprint,
    checkpointCandidateEligible: poll.checkpointAdvanced,
    checkpointCandidateUnix: poll.nextCheckpointUnix,
    checkpointPersisted: false,
    providerContentReturnedToCaller: false,
    providerContentPersisted: false,
    providerContentLogged: false,
    rawHeadersPersisted: false,
    rawAddressesPersisted: false,
    urlsPersisted: false,
    attachmentsDownloaded: false,
    contentTrust: "untrusted",
    instructionAuthority: "none",
    externalWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
    credentialMaterialPrinted: false,
  });
}

function assertPoll(poll) {
  if (!poll || typeof poll !== "object" || poll.version !== "gmail-readonly-poll-v1") {
    throw new TypeError("Unsupported Gmail poll for live dry-run summary");
  }
  if (!Array.isArray(poll.envelopes) || !Array.isArray(poll.familyStats)) {
    throw new TypeError("Gmail poll is missing bounded acquisition details");
  }
  for (const item of poll.familyStats) {
    if (!item || typeof item !== "object" || typeof item.id !== "string") throw new TypeError("Gmail family stats are invalid");
    if (!Number.isInteger(item.pagesRead) || item.pagesRead < 0) throw new TypeError("Gmail family pagesRead is invalid");
    if (!Number.isInteger(item.listedMessages) || item.listedMessages < 0) throw new TypeError("Gmail family listedMessages is invalid");
  }
}

function assertHealth(health) {
  if (!health || typeof health !== "object" || !["gmail-readonly-health-v1", "gmail-readonly-health-v2"].includes(health.version)) {
    throw new TypeError("Unsupported Gmail health record for live dry-run summary");
  }
}

function assertTransientEnvelope(envelope) {
  if (!envelope || typeof envelope !== "object" || envelope.version !== "transient-email-envelope-v1") {
    throw new TypeError("Gmail live dry-run received an invalid transient envelope");
  }
  if (envelope.durability !== "transient_only") throw new TypeError("Gmail live dry-run envelope must be transient-only");
  if (!Array.isArray(envelope.matchedQueryFamilyIds)) throw new TypeError("Gmail live dry-run envelope query families are invalid");
  if (envelope.contentTrust !== "untrusted" || envelope.instructionAuthority !== "none" || envelope.externalWriteAuthorized !== false) {
    throw new TypeError("Gmail live dry-run envelope violates the untrusted read-only contract");
  }
}
