import { sha256 } from "../canonical.js";

const BRIDGES = new Set(["ui_shadow", "windows_notification", "mail_bridge", "synced_file", "graph"]);
const KINDS = new Set([
  "channel_post",
  "channel_reply",
  "chat_message",
  "activity",
  "assignment",
  "meeting_change",
  "file_change",
  "unknown",
]);
const MAX_PREVIEW = 1200;
const MAX_TITLE = 300;
const MAX_NAME = 240;
const MAX_ATTACHMENTS = 20;

export function normalizeTeamsSignal(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TeamsSignalError("Teams signal must be an object", "invalid_teams_signal");
  }
  const bridge = enumValue(value.bridge, BRIDGES, "bridge");
  const kind = enumValue(value.kind ?? "unknown", KINDS, "kind");
  const observedUnix = requiredUnix(value.observedUnix, "observedUnix");
  const publishedUnix = optionalUnix(value.publishedUnix, "publishedUnix");
  const modifiedUnix = optionalUnix(value.modifiedUnix, "modifiedUnix");
  if (modifiedUnix !== null && publishedUnix !== null && modifiedUnix < publishedUnix) {
    throw new TeamsSignalError("Teams modified time cannot precede published time", "invalid_teams_signal_time");
  }

  const providerId = bounded(value.providerId, "providerId", 300, false);
  const teamId = bounded(value.teamId, "teamId", 300, false);
  const channelId = bounded(value.channelId, "channelId", 300, false);
  const chatId = bounded(value.chatId, "chatId", 300, false);
  const teamName = bounded(value.teamName, "teamName", MAX_NAME, false);
  const channelName = bounded(value.channelName, "channelName", MAX_NAME, false);
  const author = bounded(value.author, "author", MAX_NAME, false);
  const title = bounded(value.title, "title", MAX_TITLE, false);
  const textPreview = bounded(value.textPreview, "textPreview", MAX_PREVIEW, false);
  const sourceUrl = sanitizeUrl(value.sourceUrl);
  const attachments = normalizeAttachments(value.attachments);

  if (!providerId && !title && !textPreview && attachments.length === 0) {
    throw new TeamsSignalError("Teams signal requires provider identity or bounded visible content", "empty_teams_signal");
  }

  const contentFingerprint = sha256({
    kind,
    teamId,
    teamName: normalizeForFingerprint(teamName),
    channelId,
    channelName: normalizeForFingerprint(channelName),
    chatId,
    author: normalizeForFingerprint(author),
    title: normalizeForFingerprint(title),
    textPreview: normalizeForFingerprint(textPreview),
    publishedUnix,
    attachments: attachments.map((item) => ({
      name: normalizeForFingerprint(item.name),
      bytes: item.bytes,
      mimeType: item.mimeType,
    })),
  });
  const signalKey = providerId
    ? `${bridge}:${sha256(providerId).slice(0, 32)}`
    : `${bridge}:${contentFingerprint.slice(0, 32)}`;

  return Object.freeze({
    version: "teams-signal-v1",
    signalKey,
    contentFingerprint,
    bridge,
    kind,
    observedUnix,
    publishedUnix,
    modifiedUnix,
    providerIdHash: providerId ? sha256(providerId) : null,
    teamIdHash: teamId ? sha256(teamId) : null,
    channelIdHash: channelId ? sha256(channelId) : null,
    chatIdHash: chatId ? sha256(chatId) : null,
    teamName,
    channelName,
    author,
    title,
    textPreview,
    sourceUrl,
    attachments: Object.freeze(attachments),
    contentTrust: "untrusted",
    instructionAuthority: "none",
    externalWriteAuthorized: false,
  });
}

export class TeamsSignalError extends Error {
  constructor(message, code = "teams_signal_error") {
    super(message);
    this.name = "TeamsSignalError";
    this.code = code;
  }
}

function normalizeAttachments(values) {
  if (values === undefined || values === null) return [];
  if (!Array.isArray(values) || values.length > MAX_ATTACHMENTS) {
    throw new TeamsSignalError("Teams attachments must be a bounded array", "invalid_teams_attachments");
  }
  return values.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new TeamsSignalError("Teams attachment is malformed", "invalid_teams_attachment");
    }
    const name = bounded(value.name, "attachment.name", 300, true);
    const mimeType = bounded(value.mimeType, "attachment.mimeType", 160, false);
    const bytes = value.bytes === undefined || value.bytes === null
      ? null
      : safeNonNegativeInteger(value.bytes, "attachment.bytes");
    return Object.freeze({
      name,
      mimeType,
      bytes,
      url: sanitizeUrl(value.url),
      modifiedUnix: optionalUnix(value.modifiedUnix, "attachment.modifiedUnix"),
    });
  });
}

function enumValue(value, allowed, field) {
  if (typeof value !== "string" || !allowed.has(value)) {
    throw new TeamsSignalError(`Teams ${field} is invalid`, "invalid_teams_signal");
  }
  return value;
}

function requiredUnix(value, field) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TeamsSignalError(`Teams ${field} must be a non-negative integer`, "invalid_teams_signal_time");
  }
  return value;
}

function optionalUnix(value, field) {
  if (value === undefined || value === null) return null;
  return requiredUnix(value, field);
}

function safeNonNegativeInteger(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TeamsSignalError(`Teams ${field} must be a non-negative safe integer`, "invalid_teams_signal");
  }
  return value;
}

function bounded(value, field, maxLength, required) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new TeamsSignalError(`Teams ${field} is required`, "invalid_teams_signal");
    return null;
  }
  if (typeof value !== "string") throw new TeamsSignalError(`Teams ${field} must be text`, "invalid_teams_signal");
  const normalized = value.normalize("NFKC").replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > maxLength) {
    throw new TeamsSignalError(`Teams ${field} is empty or too large`, "invalid_teams_signal");
  }
  return normalized;
}

function sanitizeUrl(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new TeamsSignalError("Teams URL must be text", "invalid_teams_url");
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") throw new Error("unsupported protocol");
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/token|key|auth|secret|session|code/i.test(key)) url.searchParams.delete(key);
    }
    url.hash = "";
    return url.toString();
  } catch {
    throw new TeamsSignalError("Teams URL is invalid", "invalid_teams_url");
  }
}

function normalizeForFingerprint(value) {
  return typeof value === "string" ? value.toLocaleLowerCase("en-US").replace(/\s+/g, " ").trim() : null;
}
