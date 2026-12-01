import { canonicalJson, sha256 } from "../canonical.js";

export const SCHEDULED_ACQUISITION_GRANT_VERSION = "scheduled-acquisition-recurring-grant-v1";
export const SCHEDULED_ACQUISITION_POLICY_VERSION = "scheduled-acquisition-policy-v1";
export const SCHEDULED_ACQUISITION_REFRESH_MODE = "on_nonfresh";

export const SCHEDULED_ACQUISITION_UNIT_ORDER = Object.freeze([
  "moodle:capabilities",
  "moodle:courses",
  "moodle:assignments",
  "moodle:submissions",
  "moodle:quizzes",
  "moodle:activityCompletion",
  "moodle:announcements",
  "moodle:courseUpdates",
  "calendar:grouped",
  "gmail:health_receipts",
]);

const UNIT_DESCRIPTORS = Object.freeze({
  "moodle:capabilities": unit("moodle.capabilities.read", "moodle:source_capabilities", []),
  "moodle:courses": unit("moodle.courses.read", "moodle:active_courses", []),
  "moodle:assignments": unit("moodle.assignments.read", "moodle:active_assignments", ["moodle:capabilities", "moodle:courses"]),
  "moodle:submissions": unit("moodle.submissions.read", "moodle:assignment_submission_states", ["moodle:capabilities", "moodle:courses", "moodle:assignments"]),
  "moodle:quizzes": unit("moodle.quizzes.read", "moodle:active_quizzes", ["moodle:capabilities", "moodle:courses"]),
  "moodle:activityCompletion": unit("moodle.activity_completion.read", "moodle:activity_completion_states", ["moodle:capabilities", "moodle:courses"]),
  "moodle:announcements": unit("moodle.announcements.read", "moodle:recent_announcements", ["moodle:capabilities", "moodle:courses"]),
  "moodle:courseUpdates": unit("moodle.course_updates.read", "moodle:recent_course_updates", ["moodle:capabilities", "moodle:courses"]),
  "calendar:grouped": unit("calendar.registry_occurrences.read", "calendar:registry_occurrences", []),
  "gmail:health_receipts": unit("gmail.health_receipts.read", "gmail:academic_mail_receipts", []),
});

const GRANT_KEYS = Object.freeze([
  "version",
  "grantRef",
  "installationId",
  "databaseIdentity",
  "accounts",
  "admittedUnits",
  "allowedOperationIds",
  "allowedQueryIds",
  "allowedDependencyIds",
  "codeIdentity",
  "configIdentity",
  "policyIdentity",
  "refreshMode",
  "activeFromUnix",
  "expiresAtUnix",
  "paused",
  "revoked",
  "unitBudgets",
  "rollingBudget",
  "journalPolicy",
]);
const ACCOUNT_KEYS = Object.freeze(["moodle", "calendar", "gmail"]);
const UNIT_BUDGET_KEYS = Object.freeze(["attemptLimit", "httpAttemptLimit", "oauthAttemptLimit", "runtimeMsLimit"]);
const ROLLING_BUDGET_KEYS = Object.freeze(["windowSeconds", "attemptLimit", "httpAttemptLimit", "oauthAttemptLimit", "runtimeMsLimit"]);
const JOURNAL_POLICY_KEYS = Object.freeze(["maxBytes", "maxRuns", "maxNoopReceipts"]);
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const GRANT_REF = /^sgrant\.[a-f0-9]{32}$/;
const SOURCE_ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const unitSet = new Set(SCHEDULED_ACQUISITION_UNIT_ORDER);

export class ScheduledAcquisitionGrantError extends Error {
  constructor(message, code = "scheduled_acquisition_grant_invalid", cause = undefined) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ScheduledAcquisitionGrantError";
    this.code = code;
  }
}

export function createScheduledAcquisitionGrant(input = {}) {
  const core = normalizeGrantCore(input);
  const grantRef = grantRefFor(core);
  return deepFreeze({ version: SCHEDULED_ACQUISITION_GRANT_VERSION, grantRef, ...core });
}

export function validateScheduledAcquisitionGrant(grant) {
  if (!isPlainObject(grant) || !hasExactKeys(grant, GRANT_KEYS)) {
    throw grantError("Recurring acquisition grant has an invalid closed shape");
  }
  if (grant.version !== SCHEDULED_ACQUISITION_GRANT_VERSION || !GRANT_REF.test(grant.grantRef || "")) {
    throw grantError("Recurring acquisition grant version/reference is invalid");
  }
  const { version: _version, grantRef, ...rawCore } = grant;
  const core = normalizeGrantCore(rawCore);
  if (grantRefFor(core) !== grantRef) {
    throw grantError("Recurring acquisition grant reference does not bind its contents", "scheduled_acquisition_grant_mismatch");
  }
  return deepFreeze({ version: SCHEDULED_ACQUISITION_GRANT_VERSION, grantRef, ...core });
}

export function evaluateScheduledAcquisitionGrant({
  grant,
  nowUnix,
  installationId,
  databaseIdentity,
  accounts,
  codeIdentity,
  configIdentity,
  policyIdentity = SCHEDULED_ACQUISITION_POLICY_VERSION,
} = {}) {
  const value = validateScheduledAcquisitionGrant(grant);
  requireUnix(nowUnix, "nowUnix");
  const expectedAccounts = normalizeAccounts(accounts);
  const identityMatched = value.installationId === requireIdentifier(installationId, "installationId")
    && value.databaseIdentity === requireIdentifier(databaseIdentity, "databaseIdentity")
    && canonicalJson(value.accounts) === canonicalJson(expectedAccounts)
    && value.codeIdentity === requireIdentifier(codeIdentity, "codeIdentity")
    && value.configIdentity === requireIdentifier(configIdentity, "configIdentity")
    && value.policyIdentity === requireIdentifier(policyIdentity, "policyIdentity");

  let status = "active";
  let reason = null;
  if (!identityMatched) {
    status = "identity_mismatch";
    reason = "grant_identity_mismatch";
  } else if (value.revoked) {
    status = "revoked";
    reason = "grant_revoked";
  } else if (value.paused) {
    status = "paused";
    reason = "grant_paused";
  } else if (nowUnix < value.activeFromUnix) {
    status = "not_yet_active";
    reason = "grant_not_yet_active";
  } else if (nowUnix >= value.expiresAtUnix) {
    status = "expired";
    reason = "grant_expired";
  }

  return deepFreeze({
    version: "scheduled-acquisition-grant-evaluation-v1",
    status,
    reason,
    active: status === "active",
    grantRef: value.grantRef,
    grant: value,
  });
}

export function scheduledAcquisitionUnitDescriptor(unitId) {
  if (typeof unitId !== "string" || !unitSet.has(unitId)) {
    throw grantError("Acquisition unit is outside the closed ACQ-2A unit domain");
  }
  return UNIT_DESCRIPTORS[unitId];
}

export function isScheduledAcquisitionUnit(unitId) {
  return typeof unitId === "string" && unitSet.has(unitId);
}

function normalizeGrantCore(input) {
  if (!isPlainObject(input)) throw grantError("Recurring acquisition grant input must be an object");
  const allowedInputKeys = new Set(GRANT_KEYS.filter((key) => key !== "version" && key !== "grantRef"));
  if (Object.keys(input).some((key) => !allowedInputKeys.has(key))) {
    throw grantError("Recurring acquisition grant contains an unknown authority-bearing field");
  }

  const installationId = requireIdentifier(input.installationId, "installationId");
  const databaseIdentity = requireIdentifier(input.databaseIdentity, "databaseIdentity");
  const accounts = normalizeAccounts(input.accounts);
  const admittedUnits = normalizeUnitList(input.admittedUnits, "admittedUnits");
  if (admittedUnits.length === 0) throw grantError("Recurring acquisition grant must admit at least one acquisition unit");

  const descriptors = admittedUnits.map((unitId) => UNIT_DESCRIPTORS[unitId]);
  const requiredOperations = [...new Set(descriptors.map((entry) => entry.operationId))].sort(binaryCompare);
  const requiredQueries = [...new Set(descriptors.map((entry) => entry.queryId))].sort(binaryCompare);
  const requiredDependencies = [...new Set(descriptors.flatMap((entry) => entry.dependencies))].sort(binaryCompare);
  const allowedOperationIds = normalizeIdentifierList(input.allowedOperationIds, "allowedOperationIds");
  const allowedQueryIds = normalizeIdentifierList(input.allowedQueryIds, "allowedQueryIds");
  const allowedDependencyIds = normalizeUnitList(input.allowedDependencyIds ?? [], "allowedDependencyIds");
  if (!requiredOperations.every((value) => allowedOperationIds.includes(value))
    || !requiredQueries.every((value) => allowedQueryIds.includes(value))
    || !requiredDependencies.every((value) => allowedDependencyIds.includes(value))) {
    throw grantError("Recurring acquisition grant does not cover declared unit operations/queries/dependencies");
  }

  const codeIdentity = requireIdentifier(input.codeIdentity, "codeIdentity");
  const configIdentity = requireIdentifier(input.configIdentity, "configIdentity");
  const policyIdentity = requireIdentifier(input.policyIdentity, "policyIdentity");
  if (policyIdentity !== SCHEDULED_ACQUISITION_POLICY_VERSION) {
    throw grantError("Recurring acquisition grant policy identity is not ACQ-2A v1");
  }
  if (input.refreshMode !== SCHEDULED_ACQUISITION_REFRESH_MODE) {
    throw grantError("Recurring acquisition refresh mode must remain on_nonfresh");
  }
  requireUnix(input.activeFromUnix, "activeFromUnix");
  requireUnix(input.expiresAtUnix, "expiresAtUnix");
  if (input.expiresAtUnix <= input.activeFromUnix) throw grantError("Recurring acquisition grant validity window is invalid");
  if (typeof input.paused !== "boolean" || typeof input.revoked !== "boolean") {
    throw grantError("Recurring acquisition pause/revocation state must be explicit booleans");
  }

  const unitBudgets = normalizeUnitBudgets(input.unitBudgets, admittedUnits);
  const rollingBudget = normalizeRollingBudget(input.rollingBudget);
  const journalPolicy = normalizeJournalPolicy(input.journalPolicy);

  return deepFreeze({
    installationId,
    databaseIdentity,
    accounts,
    admittedUnits: Object.freeze(admittedUnits),
    allowedOperationIds: Object.freeze(allowedOperationIds),
    allowedQueryIds: Object.freeze(allowedQueryIds),
    allowedDependencyIds: Object.freeze(allowedDependencyIds),
    codeIdentity,
    configIdentity,
    policyIdentity,
    refreshMode: SCHEDULED_ACQUISITION_REFRESH_MODE,
    activeFromUnix: input.activeFromUnix,
    expiresAtUnix: input.expiresAtUnix,
    paused: input.paused,
    revoked: input.revoked,
    unitBudgets,
    rollingBudget,
    journalPolicy,
  });
}

function normalizeAccounts(value) {
  if (!isPlainObject(value) || !hasExactKeys(value, ACCOUNT_KEYS)) throw grantError("Recurring acquisition account binding is invalid");
  return deepFreeze(Object.fromEntries(ACCOUNT_KEYS.map((key) => {
    const account = value[key];
    if (typeof account !== "string" || !SOURCE_ACCOUNT.test(account)) throw grantError(`Recurring acquisition ${key} account is invalid`);
    return [key, account];
  })));
}

function normalizeUnitBudgets(value, admittedUnits) {
  if (!isPlainObject(value) || !hasExactKeys(value, admittedUnits)) throw grantError("Per-unit attempt budgets must exactly match admitted units");
  return deepFreeze(Object.fromEntries(admittedUnits.map((unitId) => {
    const budget = value[unitId];
    if (!isPlainObject(budget) || !hasExactKeys(budget, UNIT_BUDGET_KEYS)) throw grantError(`Per-unit budget is invalid for ${unitId}`);
    return [unitId, deepFreeze({
      attemptLimit: boundedInteger(budget.attemptLimit, 1, 10_000, "attemptLimit"),
      httpAttemptLimit: boundedInteger(budget.httpAttemptLimit, 0, 100_000, "httpAttemptLimit"),
      oauthAttemptLimit: boundedInteger(budget.oauthAttemptLimit, 0, 10_000, "oauthAttemptLimit"),
      runtimeMsLimit: boundedInteger(budget.runtimeMsLimit, 1, 86_400_000, "runtimeMsLimit"),
    })];
  })));
}

function normalizeRollingBudget(value) {
  if (!isPlainObject(value) || !hasExactKeys(value, ROLLING_BUDGET_KEYS)) throw grantError("Rolling acquisition budget is invalid");
  return deepFreeze({
    windowSeconds: boundedInteger(value.windowSeconds, 60, 604_800, "windowSeconds"),
    attemptLimit: boundedInteger(value.attemptLimit, 1, 100_000, "attemptLimit"),
    httpAttemptLimit: boundedInteger(value.httpAttemptLimit, 0, 1_000_000, "httpAttemptLimit"),
    oauthAttemptLimit: boundedInteger(value.oauthAttemptLimit, 0, 100_000, "oauthAttemptLimit"),
    runtimeMsLimit: boundedInteger(value.runtimeMsLimit, 1, 604_800_000, "runtimeMsLimit"),
  });
}

function normalizeJournalPolicy(value) {
  if (!isPlainObject(value) || !hasExactKeys(value, JOURNAL_POLICY_KEYS)) throw grantError("Scheduler journal policy is invalid");
  return deepFreeze({
    maxBytes: boundedInteger(value.maxBytes, 16_384, 16 * 1024 * 1024, "maxBytes"),
    maxRuns: boundedInteger(value.maxRuns, 16, 4_096, "maxRuns"),
    maxNoopReceipts: boundedInteger(value.maxNoopReceipts, 1, 1_024, "maxNoopReceipts"),
  });
}

function normalizeUnitList(value, name) {
  if (!Array.isArray(value)) throw grantError(`${name} must be an array`);
  const seen = new Set();
  for (const unitId of value) {
    if (typeof unitId !== "string" || !unitSet.has(unitId) || seen.has(unitId)) throw grantError(`${name} contains an invalid acquisition unit`);
    seen.add(unitId);
  }
  return SCHEDULED_ACQUISITION_UNIT_ORDER.filter((unitId) => seen.has(unitId));
}

function normalizeIdentifierList(value, name) {
  if (!Array.isArray(value)) throw grantError(`${name} must be an array`);
  const seen = new Set();
  const result = [];
  for (const item of value) {
    const identifier = requireIdentifier(item, name);
    if (seen.has(identifier)) throw grantError(`${name} contains duplicate identifiers`);
    seen.add(identifier);
    result.push(identifier);
  }
  return result.sort(binaryCompare);
}

function grantRefFor(core) {
  return `sgrant.${sha256({ version: SCHEDULED_ACQUISITION_GRANT_VERSION, ...core }).slice(0, 32)}`;
}

function unit(operationId, queryId, dependencies) {
  return Object.freeze({ operationId, queryId, dependencies: Object.freeze([...dependencies]) });
}

function requireIdentifier(value, name) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) throw grantError(`${name} is invalid`);
  return value;
}

function requireUnix(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw grantError(`${name} must be a non-negative safe integer`);
}

function boundedInteger(value, min, max, name) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw grantError(`${name} is out of bounds`);
  return value;
}

function hasExactKeys(value, keys) {
  const actual = Object.keys(value).sort(binaryCompare);
  const expected = [...keys].sort(binaryCompare);
  return actual.length === expected.length && expected.every((key, index) => key === actual[index]);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function binaryCompare(left, right) {
  return Buffer.from(left, "utf8").compare(Buffer.from(right, "utf8"));
}

function grantError(message, code = "scheduled_acquisition_grant_invalid") {
  return new ScheduledAcquisitionGrantError(message, code);
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}
