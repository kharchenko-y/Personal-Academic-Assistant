import { sha256 } from "../canonical.js";
import { classifyGmailReadError } from "./gmail-readonly-health.js";

export const GMAIL_BODY_READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

const PLAN_VERSION = "gmail-readonly-query-plan-v1";
const POLL_VERSION = "gmail-readonly-poll-v1";
const ENVELOPE_VERSION = "transient-email-envelope-v1";
const DEFAULT_BOOTSTRAP_LOOKBACK_SECONDS = 7 * 86_400;
const DEFAULT_OVERLAP_SECONDS = 300;
const DEFAULT_MAX_PAGES_PER_FAMILY = 3;
const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_MAX_MESSAGES_PER_POLL = 100;
const DEFAULT_MAX_RAW_MESSAGE_BYTES = 256 * 1024;
const DEFAULT_MAX_BODY_CHARS = 64 * 1024;
const DEFAULT_MAX_MIME_PARTS = 64;
const DEFAULT_MAX_MIME_DEPTH = 8;
const MAX_QUERY_FAMILIES = 8;
const MAX_QUERY_LENGTH = 1_024;
const MAX_PROVIDER_ID = 512;
const MAX_HEADER_VALUE = 998;
const MAX_ATTACHMENT_HINTS = 32;
const MAX_ATTACHMENT_FILENAME = 255;

export const GMAIL_CONTENT_LIMIT_REASONS = Object.freeze([
  "mime_depth", "mime_parts", "inline_bytes", "attachment_metadata", "header_length", "text_length",
]);

/** A size limit of the content parser (never identity, never transport): the message degrades. */
function contentLimit(message, reason) {
  const error = new GmailReadonlyAcquisitionError(message, "response_too_large");
  error.contentLimitReason = reason;
  return error;
}

export class GmailReadonlyAcquisitionError extends Error {
  constructor(message, code = "malformed_provider_response", cause) {
    super(message, { cause });
    this.name = "GmailReadonlyAcquisitionError";
    this.code = code;
  }
}

export function buildGmailReadonlyQueryPlan({
  pollStartedUnix,
  previousCheckpointUnix = null,
  queryFamilies,
  bootstrapLookbackSeconds = DEFAULT_BOOTSTRAP_LOOKBACK_SECONDS,
  overlapSeconds = DEFAULT_OVERLAP_SECONDS,
  maxPagesPerFamily = DEFAULT_MAX_PAGES_PER_FAMILY,
  pageSize = DEFAULT_PAGE_SIZE,
  maxMessagesPerPoll = DEFAULT_MAX_MESSAGES_PER_POLL,
  maxRawMessageBytes = DEFAULT_MAX_RAW_MESSAGE_BYTES,
  maxBodyChars = DEFAULT_MAX_BODY_CHARS,
  maxMimeParts = DEFAULT_MAX_MIME_PARTS,
  maxMimeDepth = DEFAULT_MAX_MIME_DEPTH,
} = {}) {
  assertUnix(pollStartedUnix, "pollStartedUnix");
  optionalUnix(previousCheckpointUnix, "previousCheckpointUnix");
  if (previousCheckpointUnix !== null && previousCheckpointUnix > pollStartedUnix) {
    throw new GmailReadonlyAcquisitionError("Previous Gmail checkpoint is in the future", "configuration_error");
  }
  assertIntegerRange(bootstrapLookbackSeconds, 3_600, 14 * 86_400, "bootstrapLookbackSeconds");
  assertIntegerRange(overlapSeconds, 0, 3_600, "overlapSeconds");
  assertIntegerRange(maxPagesPerFamily, 1, 10, "maxPagesPerFamily");
  assertIntegerRange(pageSize, 1, 500, "pageSize");
  assertIntegerRange(maxMessagesPerPoll, 1, 500, "maxMessagesPerPoll");
  assertIntegerRange(maxRawMessageBytes, 4_096, 2 * 1024 * 1024, "maxRawMessageBytes");
  assertIntegerRange(maxBodyChars, 1_024, 512 * 1024, "maxBodyChars");
  assertIntegerRange(maxMimeParts, 1, 256, "maxMimeParts");
  assertIntegerRange(maxMimeDepth, 1, 16, "maxMimeDepth");

  const families = normalizeQueryFamilies(queryFamilies);
  const bootstrap = previousCheckpointUnix === null;
  const windowStartUnix = bootstrap
    ? Math.max(0, pollStartedUnix - bootstrapLookbackSeconds)
    : Math.max(0, previousCheckpointUnix - overlapSeconds);
  const afterUnix = Math.max(0, windowStartUnix - 1);
  const beforeUnix = pollStartedUnix + 1;
  const queries = families.map(({ id, query }) => {
    const q = `${query} after:${afterUnix} before:${beforeUnix}`.trim();
    if (q.length > MAX_QUERY_LENGTH) {
      throw new GmailReadonlyAcquisitionError(`Gmail query family ${id} exceeds ${MAX_QUERY_LENGTH} characters`, "configuration_error");
    }
    return Object.freeze({ id, q });
  });

  const planCore = {
    version: PLAN_VERSION,
    provider: "gmail",
    userId: "me",
    format: "full",
    oauthScope: GMAIL_BODY_READONLY_SCOPE,
    includeSpamTrash: false,
    bootstrap,
    pollStartedUnix,
    previousCheckpointUnix,
    checkpointCandidateUnix: pollStartedUnix,
    windowStartUnix,
    windowEndUnix: pollStartedUnix,
    overlapSeconds,
    maxPagesPerFamily,
    pageSize,
    maxMessagesPerPoll,
    maxRawMessageBytes,
    maxBodyChars,
    maxMimeParts,
    maxMimeDepth,
    queries: Object.freeze(queries),
  };
  return Object.freeze({
    ...planCore,
    planFingerprint: sha256(planCore),
  });
}

export async function executeGmailReadonlyPoll({ client, plan } = {}) {
  assertReadonlyClient(client);
  assertQueryPlan(plan);

  const refs = new Map();
  const familyStats = [];
  const envelopes = [];
  let duplicateProviderIds = 0;
  let paginationTruncated = false;
  let bodyCoverageLimited = false;
  let contentLimitedMessages = 0;

  try {
    for (const family of plan.queries) {
      let pageToken = null;
      let pagesRead = 0;
      let listedMessages = 0;

      for (let page = 0; page < plan.maxPagesPerFamily; page += 1) {
        const response = await client.listMessages({
          userId: "me",
          q: family.q,
          pageToken,
          maxResults: plan.pageSize,
          includeSpamTrash: false,
        });
        const normalized = normalizeListResponse(response);
        pagesRead += 1;
        listedMessages += normalized.messages.length;

        for (const item of normalized.messages) {
          const ref = normalizeListMessageRef(item);
          const existing = refs.get(ref.id);
          if (existing) {
            if (existing.threadId !== ref.threadId) {
              throw new GmailReadonlyAcquisitionError("Gmail message id mapped to conflicting thread ids", "malformed_provider_response");
            }
            existing.queryFamilyIds.add(family.id);
            duplicateProviderIds += 1;
            continue;
          }
          if (refs.size >= plan.maxMessagesPerPoll) {
            paginationTruncated = true;
            break;
          }
          refs.set(ref.id, {
            threadId: ref.threadId,
            queryFamilyIds: new Set([family.id]),
          });
        }

        if (paginationTruncated) break;
        pageToken = normalized.nextPageToken;
        if (!pageToken) break;
        if (page + 1 >= plan.maxPagesPerFamily) {
          paginationTruncated = true;
          break;
        }
      }

      familyStats.push(Object.freeze({
        id: family.id,
        pagesRead,
        listedMessages,
      }));
      if (paginationTruncated) break;
    }

    const orderedRefs = [...refs.entries()].sort(([a], [b]) => a.localeCompare(b));
    for (const [id, ref] of orderedRefs) {
      const response = await client.getMessage({
        userId: "me",
        id,
        format: "full",
      });
      // Identity (id, threadId, internalDate) is parsed and matched against the list entry BEFORE
      // the content parser runs; only content-parser size limits degrade a message.
      const envelope = normalizeGmailMessageEnvelope({
        message: response,
        matchedQueryFamilyIds: [...ref.queryFamilyIds],
        expectedIdentity: { id, threadId: ref.threadId },
        limits: {
          maxRawMessageBytes: plan.maxRawMessageBytes,
          maxBodyChars: plan.maxBodyChars,
          maxMimeParts: plan.maxMimeParts,
          maxMimeDepth: plan.maxMimeDepth,
        },
      });
      if (envelope.providerMessageId !== id || envelope.threadId !== ref.threadId) {
        throw new GmailReadonlyAcquisitionError("Gmail get response does not match list identity", "malformed_provider_response");
      }
      if (envelope.bodyCoverage !== "complete") {
        bodyCoverageLimited = true;
        contentLimitedMessages += 1;
      }
      envelopes.push(envelope);
    }

    envelopes.sort((a, b) => a.receivedUnix - b.receivedUnix || a.providerMessageId.localeCompare(b.providerMessageId));
    const scopeComplete = !paginationTruncated;
    const checkpointAdvanced = scopeComplete;
    return freezePollResult({
      plan,
      pollSucceeded: true,
      scopeComplete,
      zeroMatchingMessages: refs.size === 0 && scopeComplete,
      paginationTruncated,
      responseTruncated: false,
      bodyCoverageLimited,
      contentLimitedMessages: scopeComplete ? contentLimitedMessages : null,
      matchedMessages: refs.size,
      acquiredMessages: envelopes.length,
      duplicateProviderIds,
      familyStats,
      envelopes,
      errorCode: paginationTruncated ? "pagination_limit_reached" : null,
      checkpointAdvanced,
      nextCheckpointUnix: checkpointAdvanced ? plan.checkpointCandidateUnix : plan.previousCheckpointUnix,
    });
  } catch (error) {
    return freezePollResult({
      plan,
      pollSucceeded: false,
      scopeComplete: false,
      zeroMatchingMessages: false,
      paginationTruncated,
      responseTruncated: false,
      bodyCoverageLimited,
      contentLimitedMessages: null,
      matchedMessages: refs.size,
      acquiredMessages: envelopes.length,
      duplicateProviderIds,
      familyStats,
      // A failed poll publishes nothing: no envelope of it may reach receipts or consumers.
      envelopes: [],
      // The transport limit (HTTP body over 4 MiB, raised by the client before JSON parsing) is a
      // distinct outcome from identity/content parsing; it never degrades.
      errorCode: isTransportResponseTooLarge(error) ? "transport_response_too_large" : classifyGmailReadError(error),
      checkpointAdvanced: false,
      nextCheckpointUnix: plan.previousCheckpointUnix,
    });
  }
}

export function normalizeGmailMessageEnvelope({
  message,
  matchedQueryFamilyIds = [],
  limits = {},
  expectedIdentity = null,
} = {}) {
  if (!message || typeof message !== "object") {
    throw new GmailReadonlyAcquisitionError("Gmail message response is invalid", "malformed_provider_response");
  }
  // 1. Identity, strictly (any failure fails the poll; identity limits never degrade).
  const providerMessageId = boundedRequiredString(message.id, MAX_PROVIDER_ID, "message.id");
  const threadId = boundedRequiredString(message.threadId, MAX_PROVIDER_ID, "message.threadId");
  const internalDateMs = parseEpochMilliseconds(message.internalDate);
  const receivedUnix = Math.floor(internalDateMs / 1000);
  // 2. Match the list identity before the content parser runs.
  if (expectedIdentity !== null
    && (providerMessageId !== expectedIdentity.id || threadId !== expectedIdentity.threadId)) {
    throw new GmailReadonlyAcquisitionError("Gmail get response does not match list identity", "malformed_provider_response");
  }
  if (!isPlainObject(message.payload)) {
    throw new GmailReadonlyAcquisitionError("Gmail message payload is missing", "malformed_provider_response");
  }
  const queryFamilyIds = normalizeMatchedFamilyIds(matchedQueryFamilyIds);
  const providerSizeEstimate = optionalSafeInteger(message.sizeEstimate, "message.sizeEstimate");
  const normalizedLimits = normalizeBodyLimits(limits);

  // 3. Content. Only a size limit raised by the content parser itself degrades the message;
  // malformed content (or anything else) still fails the poll. The parser stops at the limit:
  // nothing beyond it is read or reported as valid.
  let topHeaders;
  let body;
  let contentLimitReason = null;
  try {
    topHeaders = selectedHeaders(message.payload.headers);
    body = extractMimeBody(message.payload, normalizedLimits);
  } catch (error) {
    if (!(error instanceof GmailReadonlyAcquisitionError) || !GMAIL_CONTENT_LIMIT_REASONS.includes(error.contentLimitReason)) {
      throw error;
    }
    contentLimitReason = error.contentLimitReason;
  }
  if (contentLimitReason !== null) {
    return Object.freeze({
      version: ENVELOPE_VERSION,
      provider: "gmail",
      durability: "transient_only",
      providerMessageId,
      id: providerMessageId,
      threadId,
      internetMessageId: null,
      receivedUnix,
      internalDateMs,
      subject: null,
      from: null,
      bodyText: "",
      bodyHtml: null,
      bodyCoverage: "content_limit_exceeded",
      contentLimitReason,
      inlineBodyBytes: 0,
      providerSizeEstimate,
      attachmentHints: Object.freeze([]),
      matchedQueryFamilyIds: Object.freeze(queryFamilyIds),
      deliveryIdentity: sha256({ provider: "gmail", providerMessageId }),
      contentTrust: "untrusted",
      instructionAuthority: "none",
      externalWriteAuthorized: false,
      recognitionAuthority: "none",
    });
  }
  const subject = normalizeHeaderValue(topHeaders.subject);
  const from = normalizeHeaderValue(topHeaders.from);
  const internetMessageId = normalizeHeaderValue(topHeaders.internetMessageId);

  return Object.freeze({
    version: ENVELOPE_VERSION,
    provider: "gmail",
    durability: "transient_only",
    providerMessageId,
    id: providerMessageId,
    threadId,
    internetMessageId,
    receivedUnix,
    internalDateMs,
    subject,
    from,
    bodyText: body.bodyText,
    bodyHtml: body.bodyHtml,
    bodyCoverage: body.bodyCoverage,
    contentLimitReason: null,
    inlineBodyBytes: body.inlineBodyBytes,
    providerSizeEstimate,
    attachmentHints: Object.freeze(body.attachmentHints),
    matchedQueryFamilyIds: Object.freeze(queryFamilyIds),
    deliveryIdentity: sha256({ provider: "gmail", providerMessageId }),
    contentTrust: "untrusted",
    instructionAuthority: "none",
    externalWriteAuthorized: false,
    recognitionAuthority: "none",
  });
}

function extractMimeBody(payload, limits) {
  const plain = [];
  const html = [];
  const attachmentHints = [];
  const state = {
    partCount: 0,
    inlineBodyBytes: 0,
    externalizedTextOmitted: false,
  };

  walkMimePart(payload, 0, { plain, html, attachmentHints, state, limits });
  const bodyHtml = html.length > 0 ? boundedCombinedText(html.join("\n"), limits.maxBodyChars, "HTML body") : null;
  let bodyText = plain.length > 0 ? boundedCombinedText(plain.join("\n"), limits.maxBodyChars, "plain-text body") : "";
  if (!bodyText && bodyHtml) bodyText = boundedCombinedText(htmlToText(bodyHtml), limits.maxBodyChars, "HTML-derived text body");

  let bodyCoverage = "complete";
  if (state.externalizedTextOmitted) bodyCoverage = "externalized_text_omitted";
  else if (!bodyText && !bodyHtml) bodyCoverage = "no_supported_inline_text";

  return {
    bodyText,
    bodyHtml,
    bodyCoverage,
    inlineBodyBytes: state.inlineBodyBytes,
    attachmentHints,
  };
}

function walkMimePart(part, depth, context) {
  if (!isPlainObject(part)) {
    throw new GmailReadonlyAcquisitionError("Gmail MIME part is invalid", "malformed_provider_response");
  }
  if (depth > context.limits.maxMimeDepth) {
    throw contentLimit("Gmail MIME nesting exceeds the configured limit", "mime_depth");
  }
  context.state.partCount += 1;
  if (context.state.partCount > context.limits.maxMimeParts) {
    throw contentLimit("Gmail MIME part count exceeds the configured limit", "mime_parts");
  }

  const mimeType = typeof part.mimeType === "string" ? part.mimeType.toLowerCase().trim() : "";
  const filename = typeof part.filename === "string" ? part.filename.trim() : "";
  const body = part.body;
  const isSupportedText = mimeType === "text/plain" || mimeType === "text/html";
  const isFileAttachment = filename.length > 0;

  if (body !== undefined && body !== null && !isPlainObject(body)) {
    throw new GmailReadonlyAcquisitionError("Gmail MIME body is invalid", "malformed_provider_response");
  }
  // A present `data` field is part of the structure already read: its type is checked before any
  // branch on emptiness (an empty string is a valid empty body; false/null/number/object are not).
  if (body && Object.hasOwn(body, "data") && typeof body.data !== "string") {
    throw new GmailReadonlyAcquisitionError("Gmail MIME body data has an invalid type", "malformed_provider_response");
  }

  if (isSupportedText && !isFileAttachment) {
    const size = bodySize(body);
    if (body?.attachmentId) {
      context.state.externalizedTextOmitted = true;
      addAttachmentHint(context.attachmentHints, {
        mimeType,
        filename: null,
        size,
        externalized: true,
        role: "text_body_externalized",
      });
    } else if (body?.data) {
      const bytes = decodeBoundedBase64Url(body.data, size, context);
      const charset = mimeCharset(part.headers);
      const text = decodeText(bytes, charset);
      if (mimeType === "text/plain") context.plain.push(normalizeBodyText(text));
      else context.html.push(normalizeBodyText(text));
    } else if (size > 0) {
      throw new GmailReadonlyAcquisitionError("Gmail text MIME part declares bytes but contains no data", "malformed_provider_response");
    }
  } else if (isFileAttachment || body?.attachmentId) {
    addAttachmentHint(context.attachmentHints, {
      mimeType: mimeType || null,
      filename: filename ? boundedAttachmentFilename(filename) : null,
      size: bodySize(body),
      externalized: Boolean(body?.attachmentId),
      role: mimeType === "message/rfc822" ? "forwarded_message_attachment" : "attachment",
    });
  }

  if (part.parts !== undefined && !Array.isArray(part.parts)) {
    throw new GmailReadonlyAcquisitionError("Gmail MIME child parts are invalid", "malformed_provider_response");
  }
  for (const child of part.parts || []) walkMimePart(child, depth + 1, context);
}

function decodeBoundedBase64Url(data, declaredSize, context) {
  // The form of the string already read is checked BEFORE the size branch (RFC 4648 §4/§5): a
  // final group of one character is impossible, and padding must complete a 4-character group.
  // This needs no decoding, so a large body is still never decoded.
  if (typeof data !== "string" || !/^[A-Za-z0-9_-]*={0,2}$/.test(data)) {
    throw new GmailReadonlyAcquisitionError("Gmail MIME body data is not valid base64url", "malformed_provider_response");
  }
  const padding = data.length - data.replace(/=+$/g, "").length;
  const significant = data.length - padding;
  if (significant % 4 === 1
    || (padding > 0 && (data.length % 4 !== 0 || (significant % 4 === 2 && padding !== 2) || (significant % 4 === 3 && padding !== 1) || significant % 4 === 0))) {
    throw new GmailReadonlyAcquisitionError("Gmail MIME body data is not valid base64url", "malformed_provider_response");
  }
  const unpadded = data.replace(/=+$/g, "");
  const estimatedBytes = Math.floor((unpadded.length * 3) / 4);
  const largestExpected = Math.max(declaredSize, estimatedBytes);
  if (context.state.inlineBodyBytes + largestExpected > context.limits.maxRawMessageBytes) {
    throw contentLimit("Gmail inline message body exceeds the configured byte limit", "inline_bytes");
  }

  let bytes;
  try {
    bytes = Buffer.from(data, "base64url");
  } catch (cause) {
    throw new GmailReadonlyAcquisitionError("Could not decode Gmail MIME body", "malformed_provider_response", cause);
  }
  if (context.state.inlineBodyBytes + bytes.byteLength > context.limits.maxRawMessageBytes) {
    throw contentLimit("Gmail inline message body exceeds the configured byte limit", "inline_bytes");
  }
  context.state.inlineBodyBytes += bytes.byteLength;
  return bytes;
}

function selectedHeaders(headers) {
  if (headers === undefined || headers === null) return { subject: null, from: null, internetMessageId: null };
  if (!Array.isArray(headers)) {
    throw new GmailReadonlyAcquisitionError("Gmail message headers are invalid", "malformed_provider_response");
  }
  const values = new Map();
  const wanted = new Map([
    ["subject", "subject"],
    ["from", "from"],
    ["message-id", "internetMessageId"],
  ]);
  for (const header of headers) {
    if (!header || typeof header !== "object" || typeof header.name !== "string" || typeof header.value !== "string") {
      throw new GmailReadonlyAcquisitionError("Gmail message header entry is invalid", "malformed_provider_response");
    }
    const key = wanted.get(header.name.trim().toLowerCase());
    if (!key) continue;
    const value = boundedHeader(header.value, key);
    if (values.has(key) && values.get(key) !== value) {
      throw new GmailReadonlyAcquisitionError(`Gmail message contains conflicting ${key} headers`, "malformed_provider_response");
    }
    values.set(key, value);
  }
  return {
    subject: values.get("subject") ?? null,
    from: values.get("from") ?? null,
    internetMessageId: values.get("internetMessageId") ?? null,
  };
}

function mimeCharset(headers) {
  if (!Array.isArray(headers)) return "utf-8";
  const contentTypes = headers
    .filter((header) => header && typeof header.name === "string" && header.name.trim().toLowerCase() === "content-type")
    .map((header) => typeof header.value === "string" ? header.value : "");
  if (contentTypes.length > 1 && new Set(contentTypes).size > 1) {
    throw new GmailReadonlyAcquisitionError("Gmail MIME part contains conflicting Content-Type headers", "malformed_provider_response");
  }
  const match = contentTypes[0]?.match(/charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i);
  return (match?.[1] || match?.[2] || match?.[3] || "utf-8").trim().toLowerCase();
}

function decodeText(bytes, charset) {
  try {
    return new TextDecoder(charset || "utf-8", { fatal: false }).decode(bytes);
  } catch (cause) {
    throw new GmailReadonlyAcquisitionError("Gmail MIME charset is unsupported", "malformed_provider_response", cause);
  }
}

function htmlToText(html) {
  return decodeHtmlEntities(html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|template|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<(br|p|div|li|tr|h[1-6])\b[^>]*>/gi, "\n")
    .replace(/<img\b[^>]*>/gi, " ")
    .replace(/<[^>]+>/g, " "))
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeHtmlEntities(text) {
  const named = new Map([
    ["amp", "&"],
    ["lt", "<"],
    ["gt", ">"],
    ["quot", "\""],
    ["apos", "'"],
    ["nbsp", " "],
  ]);
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, decimal) => safeCodePoint(Number.parseInt(decimal, 10)))
    .replace(/&([a-z]+);/gi, (whole, name) => named.get(name.toLowerCase()) ?? whole);
}

function safeCodePoint(value) {
  if (!Number.isInteger(value) || value < 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return "�";
  return String.fromCodePoint(value);
}

function addAttachmentHint(hints, hint) {
  if (hints.length >= MAX_ATTACHMENT_HINTS) {
    throw contentLimit("Gmail attachment metadata exceeds the configured limit", "attachment_metadata");
  }
  hints.push(Object.freeze(hint));
}

function bodySize(body) {
  if (body === undefined || body === null) return 0;
  if (!Number.isInteger(body.size) || body.size < 0) {
    throw new GmailReadonlyAcquisitionError("Gmail MIME body size is invalid", "malformed_provider_response");
  }
  if (body.attachmentId !== undefined && body.attachmentId !== null) {
    boundedRequiredString(body.attachmentId, MAX_PROVIDER_ID, "attachmentId");
  }
  return body.size;
}

function freezePollResult({
  plan,
  pollSucceeded,
  scopeComplete,
  zeroMatchingMessages,
  paginationTruncated,
  responseTruncated,
  bodyCoverageLimited,
  contentLimitedMessages,
  matchedMessages,
  acquiredMessages,
  duplicateProviderIds,
  familyStats,
  envelopes,
  errorCode,
  checkpointAdvanced,
  nextCheckpointUnix,
}) {
  return Object.freeze({
    version: POLL_VERSION,
    pollSucceeded,
    scopeComplete,
    zeroMatchingMessages,
    paginationTruncated,
    responseTruncated,
    bodyCoverageLimited,
    // Content assessment of exactly this window: null unless the enumeration is complete.
    contentLimitedMessages,
    contentCoverage: contentLimitedMessages === null ? "unknown" : contentLimitedMessages > 0 ? "limited" : "complete",
    pollStartedUnix: plan.pollStartedUnix,
    previousCheckpointUnix: plan.previousCheckpointUnix,
    nextCheckpointUnix,
    checkpointAdvanced,
    queryPlanFingerprint: plan.planFingerprint,
    queryFamilyIds: Object.freeze(plan.queries.map((query) => query.id)),
    matchedMessages,
    acquiredMessages,
    duplicateProviderIds,
    familyStats: Object.freeze(familyStats),
    envelopes: Object.freeze([...envelopes]),
    errorCode,
    contentTrust: "untrusted",
    instructionAuthority: "none",
    externalWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
  });
}

function normalizeListResponse(response) {
  if (!response || typeof response !== "object") {
    throw new GmailReadonlyAcquisitionError("Gmail list response is invalid", "malformed_provider_response");
  }
  const messages = response.messages === undefined ? [] : response.messages;
  if (!Array.isArray(messages)) {
    throw new GmailReadonlyAcquisitionError("Gmail list messages field is invalid", "malformed_provider_response");
  }
  return {
    messages,
    nextPageToken: optionalBoundedString(response.nextPageToken, 2_048, "nextPageToken"),
  };
}

function normalizeListMessageRef(item) {
  if (!item || typeof item !== "object") {
    throw new GmailReadonlyAcquisitionError("Gmail list message entry is invalid", "malformed_provider_response");
  }
  return {
    id: boundedRequiredString(item.id, MAX_PROVIDER_ID, "message.id"),
    threadId: boundedRequiredString(item.threadId, MAX_PROVIDER_ID, "message.threadId"),
  };
}

function normalizeQueryFamilies(values) {
  if (!Array.isArray(values) || values.length < 1 || values.length > MAX_QUERY_FAMILIES) {
    throw new GmailReadonlyAcquisitionError(`queryFamilies must contain 1-${MAX_QUERY_FAMILIES} entries`, "configuration_error");
  }
  const seen = new Set();
  return values.map((value) => {
    if (!value || typeof value !== "object") {
      throw new GmailReadonlyAcquisitionError("Gmail query family is invalid", "configuration_error");
    }
    const id = boundedRequiredString(value.id, 64, "query family id");
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) {
      throw new GmailReadonlyAcquisitionError("Gmail query family id is invalid", "configuration_error");
    }
    if (seen.has(id)) throw new GmailReadonlyAcquisitionError("Duplicate Gmail query family id", "configuration_error");
    seen.add(id);
    const query = boundedRequiredString(value.query, 768, `query ${id}`).replace(/\s+/g, " ").trim();
    if (/\b(?:after|before):/i.test(query)) {
      throw new GmailReadonlyAcquisitionError("Gmail query windows are owned by the bounded planner", "configuration_error");
    }
    if (/[\u0000-\u001f\u007f]/.test(query)) {
      throw new GmailReadonlyAcquisitionError("Gmail query contains control characters", "configuration_error");
    }
    return Object.freeze({ id, query });
  });
}

function assertQueryPlan(plan) {
  if (!plan || typeof plan !== "object" || plan.version !== PLAN_VERSION) {
    throw new GmailReadonlyAcquisitionError("Gmail query plan is invalid", "configuration_error");
  }
  if (plan.provider !== "gmail" || plan.userId !== "me" || plan.format !== "full") {
    throw new GmailReadonlyAcquisitionError("Gmail query plan violates the read contract", "read_contract_violation");
  }
  if (plan.oauthScope !== GMAIL_BODY_READONLY_SCOPE || plan.includeSpamTrash !== false) {
    throw new GmailReadonlyAcquisitionError("Gmail query plan violates least-privilege policy", "read_contract_violation");
  }
  if (!Array.isArray(plan.queries) || plan.queries.length < 1) {
    throw new GmailReadonlyAcquisitionError("Gmail query plan contains no query families", "configuration_error");
  }
}

function assertReadonlyClient(client) {
  if (!client || typeof client !== "object") {
    throw new GmailReadonlyAcquisitionError("Gmail read-only client is unavailable", "authentication_required");
  }
  if (typeof client.listMessages !== "function" || typeof client.getMessage !== "function") {
    throw new GmailReadonlyAcquisitionError("Gmail client must expose only the required read operations", "read_contract_violation");
  }
}

function normalizeMatchedFamilyIds(values) {
  if (!Array.isArray(values)) throw new GmailReadonlyAcquisitionError("matchedQueryFamilyIds must be an array", "configuration_error");
  const output = [...new Set(values.map((value) => boundedRequiredString(value, 64, "query family id")))].sort();
  if (output.length > MAX_QUERY_FAMILIES) throw new GmailReadonlyAcquisitionError("Too many matched query families", "configuration_error");
  return output;
}

function normalizeBodyLimits(values) {
  const maxRawMessageBytes = values.maxRawMessageBytes ?? DEFAULT_MAX_RAW_MESSAGE_BYTES;
  const maxBodyChars = values.maxBodyChars ?? DEFAULT_MAX_BODY_CHARS;
  const maxMimeParts = values.maxMimeParts ?? DEFAULT_MAX_MIME_PARTS;
  const maxMimeDepth = values.maxMimeDepth ?? DEFAULT_MAX_MIME_DEPTH;
  assertIntegerRange(maxRawMessageBytes, 4_096, 2 * 1024 * 1024, "maxRawMessageBytes");
  assertIntegerRange(maxBodyChars, 1_024, 512 * 1024, "maxBodyChars");
  assertIntegerRange(maxMimeParts, 1, 256, "maxMimeParts");
  assertIntegerRange(maxMimeDepth, 1, 16, "maxMimeDepth");
  return { maxRawMessageBytes, maxBodyChars, maxMimeParts, maxMimeDepth };
}

function normalizeHeaderValue(value) {
  if (value === null || value === undefined || value === "") return null;
  return value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim() || null;
}

function boundedHeader(value, field) {
  if (value.length > MAX_HEADER_VALUE) {
    throw contentLimit(`Gmail ${field} header exceeds ${MAX_HEADER_VALUE} characters`, "header_length");
  }
  return normalizeHeaderValue(value);
}

function normalizeBodyText(value) {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim();
}

function boundedCombinedText(value, maxChars, label) {
  const normalized = normalizeBodyText(value);
  if (normalized.length > maxChars) {
    throw contentLimit(`${label} exceeds the configured character limit`, "text_length");
  }
  return normalized;
}

function boundedAttachmentFilename(value) {
  const normalized = normalizeHeaderValue(value) || "";
  if (normalized.length > MAX_ATTACHMENT_FILENAME) {
    throw contentLimit("Gmail attachment filename exceeds the configured limit", "attachment_metadata");
  }
  return normalized;
}

function parseEpochMilliseconds(value) {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new GmailReadonlyAcquisitionError("Gmail internalDate is invalid", "malformed_provider_response");
  }
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric) || numeric < 0) {
    throw new GmailReadonlyAcquisitionError("Gmail internalDate is outside the supported range", "malformed_provider_response");
  }
  return numeric;
}

function optionalSafeInteger(value, field) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new GmailReadonlyAcquisitionError(`${field} is invalid`, "malformed_provider_response");
  }
  return value;
}

function boundedRequiredString(value, maxLength, field) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new GmailReadonlyAcquisitionError(`${field} is required`, "malformed_provider_response");
  }
  const normalized = value.trim();
  if (normalized.length > maxLength) {
    throw new GmailReadonlyAcquisitionError(`${field} exceeds ${maxLength} characters`, "response_too_large");
  }
  return normalized;
}

function optionalBoundedString(value, maxLength, field) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > maxLength) {
    throw new GmailReadonlyAcquisitionError(`${field} is invalid`, "malformed_provider_response");
  }
  return value;
}

function assertUnix(value, field) {
  if (!Number.isInteger(value) || value < 0) {
    throw new GmailReadonlyAcquisitionError(`${field} must be a non-negative integer`, "configuration_error");
  }
}

function optionalUnix(value, field) {
  if (value === null || value === undefined) return null;
  assertUnix(value, field);
  return value;
}

function assertIntegerRange(value, minimum, maximum, field) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new GmailReadonlyAcquisitionError(`${field} must be between ${minimum} and ${maximum}`, "configuration_error");
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isTransportResponseTooLarge(error) {
  return error?.name === "GmailReadonlyClientError" && error?.code === "response_too_large";
}
