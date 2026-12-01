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

const WRITE_AUTHORITY_NAMES = Object.freeze([
  "JARVIS_EXTERNAL_WRITE_AUTHORIZED",
  "JARVIS_ALLOW_WRITES",
  "JARVIS_ALLOW_EXTERNAL_WRITES",
]);

export class MorningShadowGmailProductionBoundaryError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "MorningShadowGmailProductionBoundaryError";
    this.code = code;
  }
}

export function assertMorningShadowGmailProductionOfflineBoundary(env = process.env) {
  if (env.JARVIS_OPERATION_MODE !== "halt") {
    throw new MorningShadowGmailProductionBoundaryError(
      "Morning Shadow Gmail production verification requires halt mode",
      "unsafe_operation_mode",
    );
  }
  if (env.JARVIS_ALLOW_NETWORK !== "false") {
    throw new MorningShadowGmailProductionBoundaryError(
      "Morning Shadow Gmail production verification requires disabled networking",
      "network_not_disabled",
    );
  }
  if (GMAIL_CREDENTIAL_NAMES.some((name) => hasValue(env[name]))) {
    throw new MorningShadowGmailProductionBoundaryError(
      "Gmail provider credentials are forbidden during offline Morning Shadow verification",
      "provider_credentials_present",
    );
  }
  if (WRITE_AUTHORITY_NAMES.some((name) => hasValue(env[name]))) {
    throw new MorningShadowGmailProductionBoundaryError(
      "External-write flags must be absent during offline Morning Shadow verification",
      "external_write_flag_present",
    );
  }
}

function hasValue(value) {
  return typeof value === "string" && value.trim().length > 0;
}
