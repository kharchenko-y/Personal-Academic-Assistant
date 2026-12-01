const PROVIDER_CREDENTIAL_NAMES = [
  "GMAIL_READONLY_ACCESS_TOKEN",
  "GMAIL_ACCESS_TOKEN",
  "GMAIL_OAUTH_CLIENT_ID",
  "GMAIL_OAUTH_CLIENT_SECRET",
  "GMAIL_READONLY_REFRESH_TOKEN",
  "GMAIL_REFRESH_TOKEN",
  "GOOGLE_GMAIL_ACCESS_TOKEN",
  "GOOGLE_GMAIL_REFRESH_TOKEN",
];
const WRITE_AUTHORITY_NAMES = [
  "JARVIS_EXTERNAL_WRITE_AUTHORIZED",
  "JARVIS_ALLOW_WRITES",
  "JARVIS_ALLOW_EXTERNAL_WRITES",
];

class GmailWorldStateVerifierCliError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "GmailWorldStateVerifierCliError";
    this.code = code;
  }
}

try {
  assertExecutionBoundary(process.env);
  const args = parseArgs(process.argv.slice(2));
  const { verifyGmailReadonlyWorldState } = await import("../academic/gmail-readonly-world-state-verifier.js");
  const result = verifyGmailReadonlyWorldState(args);
  process.stdout.write(`${JSON.stringify({
    ...result,
    operationMode: "halt",
    allowNetwork: false,
  })}\n`);
  if (result.status !== "verified_promotable") process.exitCode = 2;
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    version: "gmail-readonly-world-state-verifier-v1",
    status: "invalid_state",
    sourceType: "gmail",
    scope: "academic_mail_receipts",
    errorCode: safeErrorCode(error),
    databaseReadOnly: true,
    networkUsed: false,
    providerClientInstantiated: false,
    credentialsLoaded: false,
  })}\n`);
  process.exitCode = 1;
}

function assertExecutionBoundary(env) {
  if (env.JARVIS_OPERATION_MODE !== "halt") {
    throw new GmailWorldStateVerifierCliError("Verifier requires halt mode", "unsafe_operation_mode");
  }
  if (env.JARVIS_ALLOW_NETWORK !== "false") {
    throw new GmailWorldStateVerifierCliError("Verifier requires disabled networking", "network_not_disabled");
  }
  if (PROVIDER_CREDENTIAL_NAMES.some((name) => hasValue(env[name]))) {
    throw new GmailWorldStateVerifierCliError("Provider credentials are forbidden", "provider_credentials_present");
  }
  if (WRITE_AUTHORITY_NAMES.some((name) => hasTruthyValue(env[name]))) {
    throw new GmailWorldStateVerifierCliError("Write authority is forbidden", "external_write_authorized");
  }
}

function parseArgs(args) {
  let dbPath = null;
  let account = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--db" && dbPath === null) dbPath = args[++index] || null;
    else if (arg === "--account" && account === null) account = args[++index] || null;
    else throw new GmailWorldStateVerifierCliError("Unknown or duplicate verifier argument", "invalid_verifier_argument");
  }
  if (!dbPath || !account) {
    throw new GmailWorldStateVerifierCliError("Both --db and --account are required", "invalid_verifier_argument");
  }
  return { dbPath, account };
}

function safeErrorCode(error) {
  const allowed = new Set([
    "database_not_found",
    "database_schema_invalid",
    "external_write_authorized",
    "gmail_world_state_read_failed",
    "invalid_account_id",
    "invalid_database_path",
    "invalid_verifier_argument",
    "network_not_disabled",
    "provider_credentials_present",
    "unsafe_operation_mode",
  ]);
  return allowed.has(error?.code) ? error.code : "gmail_world_state_verifier_error";
}

function hasValue(value) {
  return typeof value === "string" && value.length > 0;
}

function hasTruthyValue(value) {
  return hasValue(value) && !["0", "false", "no", "off"].includes(value.trim().toLowerCase());
}
