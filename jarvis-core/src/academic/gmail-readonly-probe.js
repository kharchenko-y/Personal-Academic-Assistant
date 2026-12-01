import { classifyGmailReadError } from "./gmail-readonly-health.js";
import { GMAIL_BODY_READONLY_SCOPE } from "./gmail-readonly-acquisition.js";

const VERSION = "gmail-readonly-connectivity-probe-v1";
const DEFAULT_LOOKBACK_SECONDS = 7 * 86_400;
const MAX_LOOKBACK_SECONDS = 14 * 86_400;

export async function runGmailReadonlyConnectivityProbe({
  client,
  checkedAtUnix,
  lookbackSeconds = DEFAULT_LOOKBACK_SECONDS,
} = {}) {
  assertClient(client);
  if (!Number.isInteger(checkedAtUnix) || checkedAtUnix < 0) throw new TypeError("checkedAtUnix must be a non-negative integer");
  if (!Number.isInteger(lookbackSeconds) || lookbackSeconds < 3_600 || lookbackSeconds > MAX_LOOKBACK_SECONDS) {
    throw new RangeError("lookbackSeconds must be between 3600 and 1209600");
  }

  const afterUnix = Math.max(0, checkedAtUnix - lookbackSeconds - 1);
  const beforeUnix = checkedAtUnix + 1;
  const q = `-in:spam -in:trash after:${afterUnix} before:${beforeUnix}`;

  try {
    const list = await client.listMessages({
      userId: "me",
      q,
      pageToken: null,
      maxResults: 1,
      includeSpamTrash: false,
    });
    const messages = normalizeList(list);
    if (messages.length === 0) {
      return freezeResult({
        state: "verified_list_only",
        checkedAtUnix,
        lookbackSeconds,
        listReadProven: true,
        messageGetProven: false,
        zeroMessagesInProbeWindow: true,
        providerReturnedNextPageToken: Boolean(list?.nextPageToken),
        errorCode: null,
      });
    }

    const ref = normalizeRef(messages[0]);
    const message = await client.getMessage({ userId: "me", id: ref.id, format: "full" });
    if (!message || typeof message !== "object" || message.id !== ref.id) {
      throw Object.assign(new Error("Gmail get response identity mismatch"), { code: "malformed_provider_response" });
    }

    return freezeResult({
      state: "verified_body_read",
      checkedAtUnix,
      lookbackSeconds,
      listReadProven: true,
      messageGetProven: true,
      zeroMessagesInProbeWindow: false,
      providerReturnedNextPageToken: Boolean(list?.nextPageToken),
      errorCode: null,
    });
  } catch (error) {
    const errorCode = classifyGmailReadError(error);
    return freezeResult({
      state: ["authentication_required", "permission_denied"].includes(errorCode) ? "unavailable" : "degraded",
      checkedAtUnix,
      lookbackSeconds,
      listReadProven: false,
      messageGetProven: false,
      zeroMessagesInProbeWindow: false,
      providerReturnedNextPageToken: false,
      errorCode,
    });
  }
}

function freezeResult({
  state,
  checkedAtUnix,
  lookbackSeconds,
  listReadProven,
  messageGetProven,
  zeroMessagesInProbeWindow,
  providerReturnedNextPageToken,
  errorCode,
}) {
  return Object.freeze({
    version: VERSION,
    provider: "gmail",
    state,
    checkedAtUnix,
    lookbackSeconds,
    oauthScope: GMAIL_BODY_READONLY_SCOPE,
    listReadProven,
    messageGetProven,
    zeroMessagesInProbeWindow,
    providerReturnedNextPageToken,
    providerContentReturnedToCaller: false,
    providerContentPersisted: false,
    providerContentLogged: false,
    contentTrust: "untrusted",
    instructionAuthority: "none",
    externalWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
    errorCode,
  });
}

function normalizeList(value) {
  if (!value || typeof value !== "object") throw Object.assign(new Error("Gmail list response is invalid"), { code: "malformed_provider_response" });
  const messages = value.messages === undefined ? [] : value.messages;
  if (!Array.isArray(messages) || messages.length > 1) {
    throw Object.assign(new Error("Gmail probe list response violates maxResults=1"), { code: "malformed_provider_response" });
  }
  if (value.nextPageToken !== undefined && value.nextPageToken !== null && typeof value.nextPageToken !== "string") {
    throw Object.assign(new Error("Gmail probe nextPageToken is invalid"), { code: "malformed_provider_response" });
  }
  return messages;
}

function normalizeRef(value) {
  if (!value || typeof value !== "object" || typeof value.id !== "string" || value.id.length < 1 || value.id.length > 512) {
    throw Object.assign(new Error("Gmail probe message reference is invalid"), { code: "malformed_provider_response" });
  }
  return { id: value.id };
}

function assertClient(client) {
  if (!client || typeof client !== "object" || typeof client.listMessages !== "function" || typeof client.getMessage !== "function") {
    throw new TypeError("Gmail read-only client is required");
  }
}
