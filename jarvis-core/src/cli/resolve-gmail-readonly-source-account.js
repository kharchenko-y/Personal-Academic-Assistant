import path from "node:path";

import { assertGmailReadonlyStageVerificationBoundary } from "../academic/gmail-readonly-stage-boundary.js";
import { deriveGmailCredentialSourceAccount } from "../academic/gmail-credential-source-binding.js";
import {
  loadGmailReadonlyEnvFile,
  resolveGmailReadonlyConnectionId,
} from "../connectors/gmail-readonly-runtime.js";

const VERSION = "gmail-readonly-source-account-resolver-v1";
const DEFAULT_ENV_PATH = "./data/credentials/gmail-readonly.env";

try {
  assertGmailReadonlyStageVerificationBoundary(process.env);
  const args = parseArgs(process.argv.slice(2));
  const credentialEnv = loadGmailReadonlyEnvFile(path.resolve(args.envFile));
  const connectionId = resolveGmailReadonlyConnectionId(credentialEnv);
  const binding = deriveGmailCredentialSourceAccount({
    connectionId,
    clientId: credentialEnv.GMAIL_OAUTH_CLIENT_ID,
    refreshToken: credentialEnv.GMAIL_READONLY_REFRESH_TOKEN,
  });
  process.stdout.write(JSON.stringify({
    version: VERSION,
    status: "resolved",
    sourceAccount: binding.sourceAccount,
    connectionId: binding.connectionId,
    credentialInstanceBound: true,
    providerMailboxIdentityVerified: false,
    networkUsed: false,
    providerClientInstantiated: false,
    providerContentRead: false,
    credentialsReturned: false,
    secretValuesPrinted: false,
  }) + "\n");
} catch (error) {
  process.stderr.write(JSON.stringify({
    version: VERSION,
    status: "resolve_failed",
    errorCode: safeErrorCode(error),
    networkUsed: false,
    providerClientInstantiated: false,
    providerContentRead: false,
    credentialsReturned: false,
    secretValuesPrinted: false,
  }) + "\n");
  process.exitCode = 1;
}

function parseArgs(args) {
  let envFile = DEFAULT_ENV_PATH;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--env") envFile = args[++index] || null;
    else throw errorWithCode("Unknown Gmail source-account resolver argument", "invalid_resolver_argument");
  }
  if (!envFile) throw errorWithCode("--env must not be empty", "invalid_resolver_argument");
  const resolved = path.resolve(envFile);
  if (resolved.length > 4_096) throw errorWithCode("--env path is too long", "invalid_resolver_argument");
  return { envFile: resolved };
}

function errorWithCode(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function safeErrorCode(error) {
  const allowed = new Set([
    "configuration_error",
    "invalid_connection_id",
    "invalid_credential_binding_material",
    "invalid_resolver_argument",
    "network_not_disabled",
    "provider_credentials_present",
    "unsafe_operation_mode",
  ]);
  return allowed.has(error?.code) ? error.code : "gmail_source_account_resolver_error";
}
