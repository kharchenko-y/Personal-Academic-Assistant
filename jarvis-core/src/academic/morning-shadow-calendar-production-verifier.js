import { buildLocalMorningShadowReadModel } from "./morning-shadow-read-model.js";

export const MORNING_SHADOW_CALENDAR_PRODUCTION_VERIFIER_VERSION = "morning-shadow-calendar-production-verifier-v2";

const ACCOUNT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const CALENDAR_CREDENTIAL_NAMES = Object.freeze([
  "GOOGLE_CALENDAR_ACCESS_TOKEN",
  "GOOGLE_OAUTH_CLIENT_ID",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "GOOGLE_CALENDAR_REFRESH_TOKEN",
]);
const WRITE_AUTHORITY_NAMES = Object.freeze([
  "JARVIS_EXTERNAL_WRITE_AUTHORIZED",
  "JARVIS_ALLOW_WRITES",
  "JARVIS_ALLOW_EXTERNAL_WRITES",
]);

export class MorningShadowCalendarVerificationError extends Error {
  constructor(message, code = "morning_shadow_calendar_verification_error", cause) {
    super(message, { cause });
    this.name = "MorningShadowCalendarVerificationError";
    this.code = code;
  }
}

export function assertMorningShadowCalendarOfflineBoundary(env = process.env) {
  if (env.JARVIS_OPERATION_MODE !== "halt") {
    throw new MorningShadowCalendarVerificationError(
      "Morning Shadow Calendar production verification requires halt mode",
      "unsafe_operation_mode",
    );
  }
  if (env.JARVIS_ALLOW_NETWORK !== "false") {
    throw new MorningShadowCalendarVerificationError(
      "Morning Shadow Calendar production verification requires disabled networking",
      "network_not_disabled",
    );
  }
  if (CALENDAR_CREDENTIAL_NAMES.some((name) => hasValue(env[name]))) {
    throw new MorningShadowCalendarVerificationError(
      "Calendar provider credentials are forbidden during offline Morning Shadow verification",
      "provider_credentials_present",
    );
  }
  if (WRITE_AUTHORITY_NAMES.some((name) => hasValue(env[name]))) {
    throw new MorningShadowCalendarVerificationError(
      "External-write flags must be absent during offline Morning Shadow verification",
      "external_write_flag_present",
    );
  }
}

export function verifyMorningShadowCalendarProductionIntegration({
  store,
  moodleAccount,
  calendarAccount,
  manualAccount = null,
  nowUnix,
  horizonDays = 14,
  calendarRoleOverrides = {},
  calendarAcademicExplicitLinks = {},
} = {}) {
  if (!store) throw new TypeError("store is required");
  validateAccount(moodleAccount, "moodleAccount");
  validateAccount(calendarAccount, "calendarAccount");
  if (manualAccount !== null) validateAccount(manualAccount, "manualAccount");
  if (!Number.isInteger(nowUnix) || nowUnix < 0) {
    throw new TypeError("nowUnix must be a non-negative integer");
  }
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 90) {
    throw new RangeError("horizonDays must be between 1 and 90");
  }
  if (!calendarRoleOverrides || typeof calendarRoleOverrides !== "object" || Array.isArray(calendarRoleOverrides)) {
    throw new TypeError("calendarRoleOverrides must be an object");
  }
  if (!calendarAcademicExplicitLinks || typeof calendarAcademicExplicitLinks !== "object" || Array.isArray(calendarAcademicExplicitLinks)) {
    throw new TypeError("calendarAcademicExplicitLinks must be an object");
  }

  const model = buildLocalMorningShadowReadModel({
    store,
    moodleAccount,
    calendarAccount,
    manualAccount,
    nowUnix,
    horizonDays,
    calendarRoleOverrides,
    calendarAcademicExplicitLinks,
  });

  if (!model.calendar) {
    throw new MorningShadowCalendarVerificationError(
      "Calendar World State is not connected to Morning Shadow",
      "calendar_world_state_unavailable",
    );
  }

  const registryProjectionStatus = model.calendar.projections?.registry?.status || "uninitialized";
  const occurrenceProjectionStatus = model.calendar.projections?.occurrences?.status || "uninitialized";
  if (registryProjectionStatus === "uninitialized" || occurrenceProjectionStatus === "uninitialized") {
    throw new MorningShadowCalendarVerificationError(
      "Calendar World State is not fully initialized",
      "calendar_world_state_uninitialized",
    );
  }

  const morningCalendarHealth = model.morning?.sourceHealth?.calendar || null;
  const rolePolicyAligned = model.morning.calendarRolePolicyId === model.calendar.calendarRolePolicyId;
  const freshnessAligned = model.morning.calendarFreshness?.state === model.calendar.freshness?.state
    && model.morning.calendarFreshness?.policyId === model.calendar.freshness?.policyId;
  const scheduleAvailable = model.morning.schedule !== null && model.morning.referenceSchedule !== null;
  const crossSource = model.morning.crossSourceAcademic || null;
  const crossSourceSafetyBounded = crossSource !== null
    && crossSource.absenceClaimAllowed === false
    && crossSource.autoResolveAuthorized === false
    && crossSource.externalWriteAuthorized === false;
  if (!morningCalendarHealth || morningCalendarHealth.status === "not_connected"
    || !rolePolicyAligned || !freshnessAligned || !scheduleAvailable || !crossSourceSafetyBounded) {
    throw new MorningShadowCalendarVerificationError(
      "Calendar World State and Morning Shadow contract are not aligned",
      "morning_shadow_calendar_contract_mismatch",
    );
  }

  const roles = [...model.calendar.calendarRoles];
  const occurrences = [...model.calendar.occurrences];
  const roleCounts = summarizeRoles(roles);
  const occurrenceRoleCounts = summarizeOccurrenceRoles(occurrences);
  const limitationCodes = boundedLimitationCodes(model.calendar.limitations);
  const sourceHealthLimitationCodes = boundedLimitationCodes(morningCalendarHealth.limitations);
  const crossSourceLimitationCodes = boundedLimitationCodes(crossSource.limitationCodes);
  const busyTimeSemanticsBounded = occurrences.every((item) => (
    item.calendarBlocksTime === (item.calendarRole === "schedule")
  ));
  if (!busyTimeSemanticsBounded) {
    throw new MorningShadowCalendarVerificationError(
      "Calendar role and busy-time semantics diverged",
      "calendar_busy_time_semantics_mismatch",
    );
  }

  return Object.freeze({
    version: MORNING_SHADOW_CALENDAR_PRODUCTION_VERIFIER_VERSION,
    status: "verified_calendar_morning_shadow_integration",
    sourceAccount: calendarAccount,
    generatedAtUnix: nowUnix,
    horizonDays,
    morningShadowVersion: model.morning.version,
    morningShadowReadModelVersion: model.version,
    calendarWorldStateConsumed: true,
    registryProjectionStatus,
    occurrenceProjectionStatus,
    registryCheckpointPresent: Boolean(model.calendar.checkpoints?.registry),
    occurrenceCheckpointPresent: Boolean(model.calendar.checkpoints?.occurrences),
    calendarFreshnessPolicyId: model.calendar.freshness?.policyId || null,
    calendarFreshnessState: model.calendar.freshness?.state || "unknown",
    calendarSourceHealthStatus: morningCalendarHealth.status,
    calendarSourceHealthFreshnessState: morningCalendarHealth.freshnessState,
    calendarLastVerifiedAtUnix: Number.isInteger(morningCalendarHealth.lastVerifiedAtUnix)
      ? morningCalendarHealth.lastVerifiedAtUnix
      : null,
    calendarAgeSeconds: Number.isInteger(morningCalendarHealth.ageSeconds)
      ? morningCalendarHealth.ageSeconds
      : null,
    calendarCoverageClaim: morningCalendarHealth.coverageClaim || null,
    calendarRolePolicyId: model.calendar.calendarRolePolicyId,
    rolePolicyAligned,
    freshnessAligned,
    busyTimeSemanticsBounded,
    calendarRegistryCount: roles.length,
    calendarOccurrenceCount: occurrences.length,
    roleCounts,
    occurrenceRoleCounts,
    scheduleCounts: compactScheduleCounts(model.morning.schedule),
    referenceScheduleCounts: compactScheduleCounts(model.morning.referenceSchedule),
    limitationCodes,
    sourceHealthLimitationCodes,
    overallSourceHealth: model.morning.overallHealth,
    crossSourceCorrelationBuilt: true,
    crossSourceCorrelationVersion: crossSource.version,
    crossSourceMatchPolicy: crossSource.matchPolicy,
    crossSourceSummary: compactCrossSourceSummary(crossSource.summary),
    crossSourceLimitationCodes,
    crossSourceAbsenceClaimAllowed: false,
    crossSourceAutoResolveAuthorized: false,
    crossSourceExternalWriteAuthorized: false,
    providerReadPerformed: false,
    networkUsed: false,
    providerClientInstantiated: false,
    credentialsLoaded: false,
    providerContentReturnedToOperator: false,
    providerContentLogged: false,
    productionWorldStateMutated: false,
    externalWriteAuthorized: false,
    calendarWriteAuthorized: false,
    absenceClaimAllowed: false,
    scheduleAbsenceClaimAllowed: false,
  });
}

function summarizeRoles(roles) {
  const summary = {
    schedule: 0,
    reference: 0,
    explicitOverrides: 0,
    primarySchedule: 0,
    namedSchedule: 0,
    deadlineReference: 0,
    holidayReference: 0,
    unclassifiedReference: 0,
  };
  for (const item of roles) {
    if (item.role === "schedule") summary.schedule += 1;
    else summary.reference += 1;
    if (item.explicitOverride === true) summary.explicitOverrides += 1;
    if (item.reason === "primary_calendar") summary.primarySchedule += 1;
    else if (item.reason === "schedule_calendar_name") summary.namedSchedule += 1;
    else if (item.reason === "deadline_calendar_name") summary.deadlineReference += 1;
    else if (item.reason === "holiday_calendar_name") summary.holidayReference += 1;
    else if (item.reason === "unclassified_secondary_calendar") summary.unclassifiedReference += 1;
  }
  return Object.freeze(summary);
}

function summarizeOccurrenceRoles(occurrences) {
  let schedule = 0;
  let reference = 0;
  let blocksTime = 0;
  for (const item of occurrences) {
    if (item.calendarRole === "schedule") schedule += 1;
    else reference += 1;
    if (item.calendarBlocksTime === true) blocksTime += 1;
  }
  return Object.freeze({ schedule, reference, blocksTime });
}

function compactScheduleCounts(schedule) {
  return Object.freeze({
    timedVisible: schedule?.totalTimed ?? schedule?.summary?.timedVisible ?? 0,
    allDayVisible: schedule?.totalAllDay ?? schedule?.summary?.allDayVisible ?? 0,
    timedConflicts: schedule?.totalConflicts ?? schedule?.summary?.timedConflicts ?? 0,
  });
}

function compactCrossSourceSummary(summary) {
  return Object.freeze({
    knownFacts: integerOrZero(summary?.knownFacts),
    calendarOccurrences: integerOrZero(summary?.calendarOccurrences),
    linkedOccurrences: integerOrZero(summary?.linkedOccurrences),
    unlinkedOccurrences: integerOrZero(summary?.unlinkedOccurrences),
    derivedChangeCandidates: integerOrZero(summary?.derivedChangeCandidates),
    agreements: integerOrZero(summary?.agreements),
    conflicts: integerOrZero(summary?.conflicts),
    critical: integerOrZero(summary?.critical),
    high: integerOrZero(summary?.high),
    unresolved: integerOrZero(summary?.unresolved),
    explicitConfirmedLinks: integerOrZero(summary?.explicitConfirmedLinks),
    exactNormalizedUniqueTitleLinks: integerOrZero(summary?.exactNormalizedUniqueTitleLinks),
  });
}

function boundedLimitationCodes(limitations) {
  if (!Array.isArray(limitations)) return Object.freeze([]);
  const result = [];
  for (const item of limitations) {
    const code = typeof item === "string" ? item : item?.code;
    if (typeof code !== "string" || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(code)) continue;
    if (!result.includes(code)) result.push(code);
    if (result.length >= 20) break;
  }
  return Object.freeze(result);
}

function validateAccount(value, name) {
  if (typeof value !== "string" || !ACCOUNT.test(value)) {
    throw new TypeError(`${name} is invalid`);
  }
}

function integerOrZero(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function hasValue(value) {
  return typeof value === "string" && value.length > 0;
}
