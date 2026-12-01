import { createHmac } from "node:crypto";

const CONNECTION_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const BINDING_HEX_LENGTH = 24;
const SOURCE_ACCOUNT_PREFIX = "gmail";
const DOMAIN_SEPARATOR = "jarvis:gmail-readonly-world-state-source:v1";

export class GmailCredentialSourceBindingError extends Error {
  constructor(message, code = "gmail_credential_source_binding_error") {
    super(message);
    this.name = "GmailCredentialSourceBindingError";
    this.code = code;
  }
}

/**
 * Derive a privacy-preserving World State source-account identifier from the
 * local connection alias and the exact OAuth credential instance.
 *
 * This is deliberately NOT a claim about the provider mailbox identity. It is
 * a fail-closed credential-instance binding: replacing/recreating credentials
 * or changing the local connection alias changes the durable source identity
 * and therefore cannot silently reuse an earlier checkpoint/scope.
 *
 * The returned sourceAccount has a fixed bounded shape independent of alias
 * length so it remains compatible with World State/verifier account contracts.
 */
export function deriveGmailCredentialSourceAccount({ connectionId, clientId, refreshToken } = {}) {
  if (typeof connectionId !== "string" || !CONNECTION_ID.test(connectionId)) {
    throw new GmailCredentialSourceBindingError("Gmail connection id is invalid", "invalid_connection_id");
  }
  assertSecret(clientId, "clientId");
  assertSecret(refreshToken, "refreshToken");

  const binding = createHmac("sha256", refreshToken)
    .update(DOMAIN_SEPARATOR)
    .update("\0")
    .update(connectionId)
    .update("\0")
    .update(clientId)
    .digest("hex")
    .slice(0, BINDING_HEX_LENGTH);

  return Object.freeze({
    version: "gmail-credential-source-binding-v1",
    sourceAccount: `${SOURCE_ACCOUNT_PREFIX}.${binding}`,
    connectionId,
    credentialInstanceBound: true,
    providerMailboxIdentityVerified: false,
  });
}

export function gmailCredentialBindingSecrets({ clientId, refreshToken } = {}) {
  return [clientId, refreshToken].filter((value) => typeof value === "string" && value.length > 0);
}

function assertSecret(value, field) {
  if (typeof value !== "string" || value.length < 8 || /\r|\n|\0/.test(value)) {
    throw new GmailCredentialSourceBindingError(`Gmail ${field} is invalid`, "invalid_credential_binding_material");
  }
}
