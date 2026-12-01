export const LOCAL_VERIFIER_REQUEST_VERSION = "jarvis-local-verifier-request-v1";
export const LOCAL_VERIFIER_RESPONSE_VERSION = "jarvis-local-verifier-response-v1";

const MAX_REQUEST_ID_LENGTH = 128;
const MAX_REQUEST_TTL_MS = 5 * 60_000;
const MAX_CLOCK_SKEW_MS = 30_000;

const operationManifest = Object.freeze({
  verify_world_state: Object.freeze({
    name: "verify_world_state",
    providerAccess: false,
    externalWriteAuthorized: false,
    networkAllowed: false,
    arguments: Object.freeze([]),
  }),
});

export class LocalVerifierContractError extends Error {
  constructor(message, code = "invalid_request") {
    super(message);
    this.name = "LocalVerifierContractError";
    this.code = code;
  }
}

export function getLocalVerifierOperationManifest() {
  return operationManifest;
}

export function validateLocalVerifierRequest(input, { nowMs = Date.now() } = {}) {
  if (!isPlainObject(input)) {
    fail("request_not_object", "Local verifier request must be a JSON object.");
  }

  assertExactKeys(input, ["version", "requestId", "operation", "issuedAt", "expiresAt", "arguments"]);

  if (input.version !== LOCAL_VERIFIER_REQUEST_VERSION) {
    fail("unsupported_request_version", "Unsupported local verifier request version.");
  }

  const requestId = requiredBoundedString(input.requestId, MAX_REQUEST_ID_LENGTH, "requestId");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(requestId)) {
    fail("invalid_request_id", "requestId has an invalid format.");
  }

  const operation = requiredBoundedString(input.operation, 64, "operation");
  const manifest = operationManifest[operation];
  if (!manifest) {
    fail("operation_not_allowlisted", `Operation ${operation} is not allowlisted.`);
  }

  const issuedAtMs = parseIsoTimestamp(input.issuedAt, "issuedAt");
  const expiresAtMs = parseIsoTimestamp(input.expiresAt, "expiresAt");
  if (expiresAtMs <= issuedAtMs) {
    fail("invalid_request_window", "expiresAt must be later than issuedAt.");
  }
  if (expiresAtMs - issuedAtMs > MAX_REQUEST_TTL_MS) {
    fail("request_ttl_too_long", "Local verifier request TTL exceeds five minutes.");
  }
  if (!Number.isFinite(nowMs)) {
    fail("invalid_clock", "Verifier clock is invalid.");
  }
  if (nowMs + MAX_CLOCK_SKEW_MS < issuedAtMs) {
    fail("request_not_yet_valid", "Local verifier request is not yet valid.");
  }
  if (nowMs > expiresAtMs) {
    fail("request_expired", "Local verifier request has expired.");
  }

  if (!isPlainObject(input.arguments)) {
    fail("invalid_arguments", "arguments must be a JSON object.");
  }
  assertExactKeys(input.arguments, manifest.arguments);

  return Object.freeze({
    version: LOCAL_VERIFIER_REQUEST_VERSION,
    requestId,
    operation,
    issuedAt: new Date(issuedAtMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
    arguments: Object.freeze({}),
  });
}

export function buildLocalVerifierResponse({
  request,
  startedAt,
  finishedAt,
  status,
  evidence = null,
  errorCode = null,
} = {}) {
  if (!request || typeof request !== "object") {
    throw new TypeError("request is required");
  }
  if (!["verified", "failed"].includes(status)) {
    throw new TypeError("status must be verified or failed");
  }

  return Object.freeze({
    version: LOCAL_VERIFIER_RESPONSE_VERSION,
    requestId: request.requestId,
    operation: request.operation,
    startedAt: normalizeIso(startedAt, "startedAt"),
    finishedAt: normalizeIso(finishedAt, "finishedAt"),
    status,
    externalWriteAuthorized: false,
    networkUsed: false,
    evidence: status === "verified" ? evidence : null,
    errorCode: status === "failed" ? boundedErrorCode(errorCode) : null,
  });
}

function boundedErrorCode(value) {
  const code = requiredBoundedString(value, 128, "errorCode");
  if (!/^[a-z0-9_]+$/.test(code)) throw new TypeError("errorCode has an invalid format");
  return code;
}

function normalizeIso(value, label) {
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) throw new TypeError(`${label} must be a valid timestamp`);
  return new Date(ms).toISOString();
}

function parseIsoTimestamp(value, label) {
  if (typeof value !== "string" || value.length < 20 || value.length > 40) {
    fail("invalid_timestamp", `${label} must be a bounded ISO timestamp.`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) {
    fail("invalid_timestamp", `${label} must be a canonical ISO timestamp.`);
  }
  return ms;
}

function requiredBoundedString(value, maxLength, label) {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    fail("invalid_string", `${label} must be a non-empty bounded string.`);
  }
  return value;
}

function assertExactKeys(value, allowedKeys) {
  const allowed = new Set(allowedKeys);
  const actual = Object.keys(value);
  const unexpected = actual.filter((key) => !allowed.has(key));
  const missing = allowedKeys.filter((key) => !Object.hasOwn(value, key));
  if (unexpected.length > 0 || missing.length > 0) {
    fail("unexpected_request_shape", "Local verifier request shape does not match the contract.");
  }
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function fail(code, message) {
  throw new LocalVerifierContractError(message, code);
}
