import test from "node:test";
import assert from "node:assert/strict";

import {
  buildReplayChildEnvironment,
  resolveDisposableActionsWorkspace,
} from "../../scripts/gates/local-world-state-env.mjs";

test("replay child env strips verifier-only Jarvis variables, write flags, and provider secrets", () => {
  const parent = {
    PATH: "safe-path",
    GITHUB_ACTIONS: "true",
    JARVIS_LOCAL_DB_PATH: "C:\\private\\world.sqlite",
    JARVIS_ALLOW_WRITES: "true",
    JARVIS_EXTERNAL_WRITE_AUTHORIZED: "true",
    JARVIS_INSTANCE_ID: "parent-instance",
    JARVIS_LOG_LEVEL: "debug",
    VU_MOODLE_TOKEN: "provider-secret",
    GMAIL_ACCESS_TOKEN: "gmail-secret",
  };

  const env = buildReplayChildEnvironment(parent, {
    dbPath: "C:\\state\\smoke-fallback.sqlite",
    providerSecretNames: ["VU_MOODLE_TOKEN", "GMAIL_ACCESS_TOKEN"],
  });

  assert.equal(env.PATH, "safe-path");
  assert.equal(env.GITHUB_ACTIONS, "true");
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(env)
        .filter(([name]) => name.startsWith("JARVIS_"))
        .sort(([left], [right]) => left.localeCompare(right)),
    ),
    {
      JARVIS_ALLOW_NETWORK: "false",
      JARVIS_DB_PATH: "C:\\state\\smoke-fallback.sqlite",
      JARVIS_OPERATION_MODE: "halt",
    },
  );
  assert.equal("VU_MOODLE_TOKEN" in env, false);
  assert.equal("GMAIL_ACCESS_TOKEN" in env, false);
  assert.equal("JARVIS_LOCAL_DB_PATH" in env, false);
  assert.equal("JARVIS_ALLOW_WRITES" in env, false);
  assert.equal("JARVIS_EXTERNAL_WRITE_AUTHORIZED" in env, false);

  // Building the child environment must not mutate the runner process model.
  assert.equal(parent.JARVIS_LOCAL_DB_PATH, "C:\\private\\world.sqlite");
  assert.equal(parent.JARVIS_ALLOW_WRITES, "true");
});

test("replay child env rejects malformed inputs", () => {
  assert.throws(
    () => buildReplayChildEnvironment(null, { dbPath: "C:\\state\\world.sqlite" }),
    /parentEnv/,
  );
  assert.throws(
    () => buildReplayChildEnvironment({}, { dbPath: "" }),
    /dbPath/,
  );
  assert.throws(
    () => buildReplayChildEnvironment({}, { dbPath: "C:\\state\\world.sqlite", providerSecretNames: [42] }),
    /providerSecretNames/,
  );
});

test("manual verifier does not treat the trusted checkout as a disposable Actions workspace", () => {
  const parent = {
    GITHUB_ACTIONS: "false",
    GITHUB_WORKSPACE: "C:\\repo",
  };
  let realpathCalls = 0;
  const workspace = resolveDisposableActionsWorkspace(parent, {
    realpath: (value) => {
      realpathCalls += 1;
      return value;
    },
  });

  assert.equal(workspace, null);
  assert.equal(realpathCalls, 0);
});

test("GitHub Actions verifier preserves the disposable workspace boundary", () => {
  const workspace = resolveDisposableActionsWorkspace({
    GITHUB_ACTIONS: "true",
    GITHUB_WORKSPACE: "C:\\runner\\_work\\repo\\repo",
  }, {
    realpath: (value) => `resolved:${value}`,
  });

  assert.equal(workspace, "resolved:C:\\runner\\_work\\repo\\repo");
  assert.throws(
    () => resolveDisposableActionsWorkspace({ GITHUB_ACTIONS: "true" }),
    /GITHUB_WORKSPACE/,
  );
});
