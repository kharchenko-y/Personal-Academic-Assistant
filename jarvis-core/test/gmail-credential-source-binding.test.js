import assert from "node:assert/strict";
import test from "node:test";
import { deriveGmailCredentialSourceAccount } from "../src/academic/gmail-credential-source-binding.js";

const CLIENT_ID = "synthetic-client-id.apps.googleusercontent.com";
const TOKEN_A = "synthetic-refresh-token-A-123456789";
const TOKEN_B = "synthetic-refresh-token-B-987654321";

test("credential source binding is deterministic, opaque and bounded", () => {
  const first = deriveGmailCredentialSourceAccount({ connectionId: "default", clientId: CLIENT_ID, refreshToken: TOKEN_A });
  const second = deriveGmailCredentialSourceAccount({ connectionId: "default", clientId: CLIENT_ID, refreshToken: TOKEN_A });
  assert.deepEqual(first, second);
  assert.equal(first.credentialInstanceBound, true);
  assert.equal(first.providerMailboxIdentityVerified, false);
  assert.match(first.sourceAccount, /^gmail\.[a-f0-9]{24}$/);
  assert.ok(first.sourceAccount.length <= 64);
  assert.equal(first.sourceAccount.includes("default"), false);
  assert.equal(first.sourceAccount.includes(TOKEN_A), false);
  assert.equal(first.sourceAccount.includes(CLIENT_ID), false);
});

test("credential replacement cannot silently reuse the prior World State source identity", () => {
  const accountA = deriveGmailCredentialSourceAccount({ connectionId: "gmail", clientId: CLIENT_ID, refreshToken: TOKEN_A });
  const accountB = deriveGmailCredentialSourceAccount({ connectionId: "gmail", clientId: CLIENT_ID, refreshToken: TOKEN_B });
  assert.notEqual(accountA.sourceAccount, accountB.sourceAccount);
});

test("connection aliases remain part of the opaque source binding", () => {
  const left = deriveGmailCredentialSourceAccount({ connectionId: "primary", clientId: CLIENT_ID, refreshToken: TOKEN_A });
  const right = deriveGmailCredentialSourceAccount({ connectionId: "archive", clientId: CLIENT_ID, refreshToken: TOKEN_A });
  assert.notEqual(left.sourceAccount, right.sourceAccount);
  assert.equal(left.sourceAccount.includes("primary"), false);
  assert.equal(right.sourceAccount.includes("archive"), false);
});

test("maximum-length valid aliases still produce a verifier-compatible source account", () => {
  const alias = `a${"b".repeat(63)}`;
  const binding = deriveGmailCredentialSourceAccount({ connectionId: alias, clientId: CLIENT_ID, refreshToken: TOKEN_A });
  assert.match(binding.sourceAccount, /^gmail\.[a-f0-9]{24}$/);
  assert.ok(binding.sourceAccount.length <= 64);
});

test("binding rejects malformed aliases and credential material", () => {
  assert.throws(
    () => deriveGmailCredentialSourceAccount({ connectionId: "../bad", clientId: CLIENT_ID, refreshToken: TOKEN_A }),
    (error) => error?.code === "invalid_connection_id",
  );
  assert.throws(
    () => deriveGmailCredentialSourceAccount({ connectionId: "gmail", clientId: "short", refreshToken: TOKEN_A }),
    (error) => error?.code === "invalid_credential_binding_material",
  );
  assert.throws(
    () => deriveGmailCredentialSourceAccount({ connectionId: "gmail", clientId: CLIENT_ID, refreshToken: "bad\nsecret" }),
    (error) => error?.code === "invalid_credential_binding_material",
  );
});
