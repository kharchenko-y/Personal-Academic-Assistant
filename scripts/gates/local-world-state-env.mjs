export function buildReplayChildEnvironment(parentEnv, {
  dbPath,
  providerSecretNames = [],
} = {}) {
  if (!parentEnv || typeof parentEnv !== "object") {
    throw new TypeError("parentEnv must be an environment object");
  }
  if (typeof dbPath !== "string" || dbPath.length === 0) {
    throw new TypeError("dbPath is required");
  }
  if (!Array.isArray(providerSecretNames) || providerSecretNames.some((name) => typeof name !== "string")) {
    throw new TypeError("providerSecretNames must be an array of strings");
  }

  const env = { ...parentEnv };

  // The replay CLI has a deliberately strict JARVIS_* allowlist. Never leak
  // verifier-only variables (for example JARVIS_LOCAL_DB_PATH) or write flags
  // into the child process. Rebuild the Jarvis configuration from scratch.
  for (const name of Object.keys(env)) {
    if (name.startsWith("JARVIS_")) delete env[name];
  }
  for (const name of providerSecretNames) delete env[name];

  env.JARVIS_DB_PATH = dbPath;
  env.JARVIS_OPERATION_MODE = "halt";
  env.JARVIS_ALLOW_NETWORK = "false";

  return env;
}

export function resolveDisposableActionsWorkspace(parentEnv, {
  realpath = (value) => value,
} = {}) {
  if (!parentEnv || typeof parentEnv !== "object") {
    throw new TypeError("parentEnv must be an environment object");
  }
  if (typeof realpath !== "function") {
    throw new TypeError("realpath must be a function");
  }

  // The repository checkout is disposable only while GitHub Actions is
  // actually executing. A trusted interactive checkout may intentionally keep
  // its real World State under the repository's ignored data/ directory.
  if (parentEnv.GITHUB_ACTIONS !== "true") return null;

  const workspace = parentEnv.GITHUB_WORKSPACE;
  if (typeof workspace !== "string" || workspace.length === 0) {
    throw new TypeError("GITHUB_WORKSPACE is required in GitHub Actions");
  }
  return realpath(workspace);
}
