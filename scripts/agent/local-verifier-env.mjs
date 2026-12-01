export const LOCAL_VERIFIER_PROVIDER_SECRET_NAMES = Object.freeze([
  "VU_MOODLE_TOKEN",
  "GOOGLE_CALENDAR_ACCESS_TOKEN",
  "GOOGLE_CALENDAR_REFRESH_TOKEN",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "GMAIL_ACCESS_TOKEN",
  "GMAIL_REFRESH_TOKEN",
  "GOOGLE_GMAIL_ACCESS_TOKEN",
  "GOOGLE_GMAIL_REFRESH_TOKEN",
]);

export const LOCAL_VERIFIER_WRITE_AUTHORIZATION_NAMES = Object.freeze([
  "JARVIS_EXTERNAL_WRITE_AUTHORIZED",
  "JARVIS_ALLOW_WRITES",
  "JARVIS_ALLOW_EXTERNAL_WRITES",
]);

export class LocalVerifierEnvironmentError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "LocalVerifierEnvironmentError";
    this.code = code;
  }
}

export function assertLocalVerifierAgentEnvironment(parentEnv) {
  assertEnvironmentObject(parentEnv);

  if (LOCAL_VERIFIER_PROVIDER_SECRET_NAMES.some((name) => hasTruthyValue(parentEnv[name]))) {
    throw new LocalVerifierEnvironmentError(
      "Provider credentials are forbidden in the Level-3 local verifier process.",
      "provider_secret_present",
    );
  }

  if (LOCAL_VERIFIER_WRITE_AUTHORIZATION_NAMES.some((name) => hasTruthyValue(parentEnv[name]))) {
    throw new LocalVerifierEnvironmentError(
      "External-write authorization is forbidden in the Level-3 local verifier process.",
      "external_write_authorized",
    );
  }

  const dbPath = parentEnv.JARVIS_LOCAL_DB_PATH;
  if (typeof dbPath !== "string" || dbPath.length === 0) {
    throw new LocalVerifierEnvironmentError(
      "JARVIS_LOCAL_DB_PATH is required for local World State verification.",
      "local_db_path_missing",
    );
  }

  return Object.freeze({ dbPath });
}

export function buildLocalVerifierGateEnvironment(parentEnv) {
  const { dbPath } = assertLocalVerifierAgentEnvironment(parentEnv);
  const childEnv = { ...parentEnv };

  // Rebuild Jarvis configuration from scratch. A named verifier operation may
  // inherit ordinary OS/GitHub runtime variables, but never provider secrets,
  // write flags, or unrelated JARVIS_* authority.
  for (const name of Object.keys(childEnv)) {
    if (name.startsWith("JARVIS_")) delete childEnv[name];
  }
  for (const name of LOCAL_VERIFIER_PROVIDER_SECRET_NAMES) delete childEnv[name];

  childEnv.JARVIS_LOCAL_DB_PATH = dbPath;
  childEnv.JARVIS_OPERATION_MODE = "halt";
  childEnv.JARVIS_ALLOW_NETWORK = "false";

  return childEnv;
}

function assertEnvironmentObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("parentEnv must be an environment object");
  }
}

function hasTruthyValue(value) {
  if (value === undefined || value === null) return false;
  return !["", "0", "false", "no", "off"].includes(String(value).trim().toLowerCase());
}
