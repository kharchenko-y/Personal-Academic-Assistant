const WRITE_AUTHORITY_NAMES = Object.freeze([
  "JARVIS_EXTERNAL_WRITE_AUTHORIZED",
  "JARVIS_ALLOW_WRITES",
  "JARVIS_ALLOW_EXTERNAL_WRITES",
]);

const GMAIL_CREDENTIAL_NAMES = Object.freeze([
  "GMAIL_READONLY_ACCESS_TOKEN",
  "GMAIL_ACCESS_TOKEN",
  "GMAIL_OAUTH_CLIENT_ID",
  "GMAIL_OAUTH_CLIENT_SECRET",
  "GMAIL_READONLY_REFRESH_TOKEN",
  "GMAIL_REFRESH_TOKEN",
  "GOOGLE_GMAIL_ACCESS_TOKEN",
  "GOOGLE_GMAIL_REFRESH_TOKEN",
]);

export class GmailReadonlyStageBoundaryError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "GmailReadonlyStageBoundaryError";
    this.code = code;
  }
}

export function assertGmailReadonlyStagePreparationBoundary(env = process.env) {
  if (env.JARVIS_OPERATION_MODE !== "halt") {
    throw new GmailReadonlyStageBoundaryError(
      "Gmail stage preparation requires halt mode",
      "unsafe_operation_mode",
    );
  }
  if (env.JARVIS_ALLOW_NETWORK !== "false") {
    throw new GmailReadonlyStageBoundaryError(
      "Gmail stage preparation requires disabled networking",
      "network_not_disabled",
    );
  }
  if (GMAIL_CREDENTIAL_NAMES.some((name) => hasValue(env[name]))) {
    throw new GmailReadonlyStageBoundaryError(
      "Gmail credentials are forbidden during stage preparation",
      "provider_credentials_present",
    );
  }
  if (WRITE_AUTHORITY_NAMES.some((name) => hasTruthyValue(env[name]))) {
    throw new GmailReadonlyStageBoundaryError(
      "External write authority is forbidden",
      "external_write_authorized",
    );
  }
}

export function assertGmailReadonlyStageExecutionBoundary(env = process.env) {
  if (env.JARVIS_OPERATION_MODE !== "read_only") {
    throw new GmailReadonlyStageBoundaryError(
      "Gmail stage execution requires read_only mode",
      "unsafe_operation_mode",
    );
  }
  if (env.JARVIS_ALLOW_NETWORK !== "true") {
    throw new GmailReadonlyStageBoundaryError(
      "Gmail stage execution requires enabled networking",
      "network_not_enabled",
    );
  }
  if (WRITE_AUTHORITY_NAMES.some((name) => hasTruthyValue(env[name]))) {
    throw new GmailReadonlyStageBoundaryError(
      "External write authority is forbidden",
      "external_write_authorized",
    );
  }
}

export function assertGmailReadonlyStageVerificationBoundary(env = process.env) {
  if (env.JARVIS_OPERATION_MODE !== "halt") {
    throw new GmailReadonlyStageBoundaryError(
      "Gmail stage verification requires halt mode",
      "unsafe_operation_mode",
    );
  }
  if (env.JARVIS_ALLOW_NETWORK !== "false") {
    throw new GmailReadonlyStageBoundaryError(
      "Gmail stage verification requires disabled networking",
      "network_not_disabled",
    );
  }
  if (GMAIL_CREDENTIAL_NAMES.some((name) => hasValue(env[name]))) {
    throw new GmailReadonlyStageBoundaryError(
      "Gmail credentials are forbidden during offline verification",
      "provider_credentials_present",
    );
  }
  if (WRITE_AUTHORITY_NAMES.some((name) => hasTruthyValue(env[name]))) {
    throw new GmailReadonlyStageBoundaryError(
      "External write authority is forbidden",
      "external_write_authorized",
    );
  }
}

function hasValue(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function hasTruthyValue(value) {
  return typeof value === "string" && ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}
