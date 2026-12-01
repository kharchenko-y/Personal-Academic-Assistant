import { Readable } from "node:stream";
import test from "node:test";
import assert from "node:assert/strict";

import {
  LOCAL_VERIFIER_MAX_REQUEST_BYTES,
  formatLocalVerifierRejection,
  parseLocalVerifierRequestText,
  readBoundedLocalVerifierInput,
  runLocalVerifierOnce,
} from "../../scripts/agent/local-verifier-once.mjs";

function captureStream() {
  let text = "";
  return {
    write(chunk) {
      text += String(chunk);
      return true;
    },
    read() {
      return text;
    },
  };
}

test("Level-3 one-shot input rejects an empty request", async () => {
  await assert.rejects(
    readBoundedLocalVerifierInput(Readable.from([])),
    (error) => error?.code === "request_empty",
  );
});

test("Level-3 one-shot input rejects requests above the byte bound", async () => {
  await assert.rejects(
    readBoundedLocalVerifierInput(Readable.from([Buffer.alloc(LOCAL_VERIFIER_MAX_REQUEST_BYTES + 1, 65)])),
    (error) => error?.code === "request_too_large",
  );
});

test("Level-3 one-shot parser rejects malformed JSON without echoing it", () => {
  const attackerText = '{"token":"SUPER_SECRET"';
  let caught;
  try {
    parseLocalVerifierRequestText(attackerText);
  } catch (error) {
    caught = error;
  }
  assert.equal(caught?.code, "request_json_invalid");
  const rejection = formatLocalVerifierRejection(caught);
  assert.equal(rejection, "JARVIS_LOCAL_VERIFIER_REJECTED request_json_invalid");
  assert.equal(rejection.includes("SUPER_SECRET"), false);
});

test("Level-3 one-shot parser returns bounded JSON for contract validation", () => {
  assert.deepEqual(parseLocalVerifierRequestText('{"operation":"verify_world_state"}'), {
    operation: "verify_world_state",
  });
});

test("Level-3 one-shot runner writes one bounded response line", async () => {
  const stdout = captureStream();
  const stderr = captureStream();
  const input = Readable.from(['{"request":"opaque"}']);
  const response = {
    version: "jarvis-local-verifier-response-v1",
    requestId: "req-20260904-0001",
    operation: "verify_world_state",
    status: "verified",
    externalWriteAuthorized: false,
    networkUsed: false,
    evidence: { semanticMutation: false },
    errorCode: null,
  };

  const exitCode = await runLocalVerifierOnce({
    input,
    stdout,
    stderr,
    execute: (request) => {
      assert.deepEqual(request, { request: "opaque" });
      return response;
    },
  });

  assert.equal(exitCode, 0);
  assert.equal(stderr.read(), "");
  assert.equal(stdout.read(), `JARVIS_LOCAL_VERIFIER ${JSON.stringify(response)}\n`);
  assert.equal(stdout.read().split("\n").filter(Boolean).length, 1);
});

test("Level-3 one-shot runner rejects malformed input with bounded stderr only", async () => {
  const stdout = captureStream();
  const stderr = captureStream();
  const input = Readable.from(['{"password":"DO_NOT_ECHO"']);

  const exitCode = await runLocalVerifierOnce({ input, stdout, stderr });

  assert.equal(exitCode, 1);
  assert.equal(stdout.read(), "");
  assert.equal(stderr.read(), "JARVIS_LOCAL_VERIFIER_REJECTED request_json_invalid\n");
  assert.equal(stderr.read().includes("DO_NOT_ECHO"), false);
});
