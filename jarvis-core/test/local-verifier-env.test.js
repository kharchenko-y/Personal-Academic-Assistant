import test from "node:test";
import assert from "node:assert/strict";

import {
  assertLocalVerifierAgentEnvironment,
  buildLocalVerifierGateEnvironment,
} from "../../scripts/agent/local-verifier-env.mjs";
import { runWorldStateGate } from "../../scripts/agent/local-verifier-executor.mjs";

function verifiedGateReport() {
  return {
    status: "verified",
    operationMode: "halt",
    allowNetwork: "false",
    externalWriteAuthorized: false,
    providerSecretsPresent: [],
    semanticMutation: false,
    commit: "a".repeat(40),
    platform: "win32",
    databaseFileName: "smoke-fallback.sqlite",
    database: {
      integrity: "ok",
      schemaVersion: 3,
      runs: 30,
      events: 343,
      checkpoints: 15,
      currentEntities: 298,
      projectionScopes: 15,
      scopeCommits: 22,
      staleProjectionScopes: 0,
      activeLocks: 0,
    },
    replay: {
      matched: true,
      digest: "b".repeat(64),
      schemaVersion: 3,
      networkUsed: false,
    },
  };
}

test("Level-3 agent environment requires a local DB path", () => {
  assert.throws(
    () => assertLocalVerifierAgentEnvironment({ PATH: "C:\\Windows" }),
    (error) => error?.code === "local_db_path_missing",
  );
});

test("Level-3 agent environment rejects provider credentials before spawning a child", () => {
  assert.throws(
    () => assertLocalVerifierAgentEnvironment({
      JARVIS_LOCAL_DB_PATH: "C:\\data\\world.sqlite",
      GMAIL_ACCESS_TOKEN: "do-not-pass",
    }),
    (error) => error?.code === "provider_secret_present",
  );
});

test("Level-3 agent environment rejects external-write authority before spawning a child", () => {
  assert.throws(
    () => assertLocalVerifierAgentEnvironment({
      JARVIS_LOCAL_DB_PATH: "C:\\data\\world.sqlite",
      JARVIS_EXTERNAL_WRITE_AUTHORIZED: "true",
    }),
    (error) => error?.code === "external_write_authorized",
  );
});

test("Level-3 gate child environment preserves OS context but rebuilds Jarvis authority", () => {
  const child = buildLocalVerifierGateEnvironment({
    PATH: "C:\\Windows",
    GITHUB_ACTIONS: "true",
    RUNNER_ENVIRONMENT: "self-hosted",
    GITHUB_REF_NAME: "main",
    JARVIS_LOCAL_DB_PATH: "C:\\data\\world.sqlite",
    JARVIS_RANDOM_FLAG: "should-disappear",
    JARVIS_ALLOW_NETWORK: "true",
    GMAIL_ACCESS_TOKEN: "false",
  });

  assert.equal(child.PATH, "C:\\Windows");
  assert.equal(child.GITHUB_ACTIONS, "true");
  assert.equal(child.RUNNER_ENVIRONMENT, "self-hosted");
  assert.equal(child.GITHUB_REF_NAME, "main");
  assert.equal(child.JARVIS_LOCAL_DB_PATH, "C:\\data\\world.sqlite");
  assert.equal(child.JARVIS_OPERATION_MODE, "halt");
  assert.equal(child.JARVIS_ALLOW_NETWORK, "false");
  assert.equal(Object.hasOwn(child, "JARVIS_RANDOM_FLAG"), false);
  assert.equal(Object.hasOwn(child, "GMAIL_ACCESS_TOKEN"), false);
});

test("Level-3 World State executor uses fixed spawn semantics and filtered environment", () => {
  let captured = null;
  const report = verifiedGateReport();
  const evidence = runWorldStateGate({
    platform: "win32",
    nodeExecutable: "node.exe",
    env: {
      PATH: "C:\\Windows",
      JARVIS_LOCAL_DB_PATH: "C:\\data\\world.sqlite",
      JARVIS_UNRELATED: "remove-me",
    },
    spawn: (executable, args, options) => {
      captured = { executable, args, options };
      return {
        status: 0,
        stdout: `JARVIS_LOCAL_WORLD_STATE_GATE ${JSON.stringify(report)}\n`,
        stderr: "",
      };
    },
  });

  assert.equal(captured.executable, "node.exe");
  assert.equal(captured.args.length, 1);
  assert.match(captured.args[0], /local-world-state\.mjs$/);
  assert.equal(captured.options.shell, false);
  assert.equal(captured.options.env.PATH, "C:\\Windows");
  assert.equal(captured.options.env.JARVIS_LOCAL_DB_PATH, "C:\\data\\world.sqlite");
  assert.equal(captured.options.env.JARVIS_OPERATION_MODE, "halt");
  assert.equal(captured.options.env.JARVIS_ALLOW_NETWORK, "false");
  assert.equal(Object.hasOwn(captured.options.env, "JARVIS_UNRELATED"), false);
  assert.equal(evidence.replay.matched, true);
});

test("Level-3 World State executor refuses provider credentials without invoking spawn", () => {
  let spawned = false;
  assert.throws(
    () => runWorldStateGate({
      platform: "win32",
      env: {
        JARVIS_LOCAL_DB_PATH: "C:\\data\\world.sqlite",
        VU_MOODLE_TOKEN: "secret-value",
      },
      spawn: () => {
        spawned = true;
        throw new Error("must not run");
      },
    }),
    (error) => error?.code === "provider_secret_present",
  );
  assert.equal(spawned, false);
});
