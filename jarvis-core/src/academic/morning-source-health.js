const SOURCE_IDS = Object.freeze(["moodle", "gmail", "calendar", "manual"]);
const FRESHNESS_STATES = new Set(["fresh", "expired", "stale", "incomplete", "unknown", "uninitialized"]);

export function buildMorningSourceHealth({ nowUnix, moodle = null, gmail = null, calendar = null, manual = null } = {}) {
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");

  const sources = Object.freeze({
    moodle: deriveMorningSourceHealth({ sourceId: "moodle", nowUnix, input: moodle }),
    gmail: deriveMorningSourceHealth({ sourceId: "gmail", nowUnix, input: gmail }),
    calendar: deriveMorningSourceHealth({ sourceId: "calendar", nowUnix, input: calendar }),
    manual: deriveMorningSourceHealth({ sourceId: "manual", nowUnix, input: manual }),
  });

  return Object.freeze({
    version: "morning-source-health-v1",
    generatedAtUnix: nowUnix,
    overallHealth: deriveOverallHealth(sources),
    sources,
  });
}

export function deriveMorningSourceHealth({ sourceId, nowUnix, input } = {}) {
  if (!SOURCE_IDS.includes(sourceId)) throw new RangeError("sourceId is unsupported");
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");

  if (input === null) {
    return freezeRecord({
      sourceId,
      status: "not_connected",
      refreshAttempted: false,
      refreshSucceeded: false,
      lastVerifiedAtUnix: null,
      ageSeconds: null,
      freshnessState: "uninitialized",
      coverageClaim: null,
      absenceClaimAllowed: false,
      teamsAbsenceClaimAllowed: false,
      limitations: ["source_not_connected"],
    });
  }
  if (!isObject(input)) throw new TypeError("source health input must be an object or null");

  const connected = input.connected !== false;
  const hasVerifiedTimestamp = Number.isInteger(input.lastVerifiedAtUnix);
  const initialized = input.initialized === false
    ? false
    : input.initialized === true || hasVerifiedTimestamp;
  const refreshAttempted = input.refreshAttempted === true;
  const refreshSucceeded = input.refreshSucceeded === true;
  const refreshUnavailable = input.refreshUnavailable === true;
  const refreshFailed = input.refreshFailed === true;
  let freshnessState = normalizeFreshness(input.freshnessState, initialized);
  const lastVerifiedAtUnix = hasVerifiedTimestamp ? input.lastVerifiedAtUnix : null;
  if (lastVerifiedAtUnix !== null && (lastVerifiedAtUnix < 0 || lastVerifiedAtUnix > nowUnix)) {
    throw new RangeError("lastVerifiedAtUnix must be between 0 and nowUnix");
  }
  if (initialized && lastVerifiedAtUnix === null && ["fresh", "stale", "expired"].includes(freshnessState)) {
    freshnessState = "unknown";
  }
  if (refreshSucceeded && !refreshAttempted) {
    throw new TypeError("successful refresh requires refreshAttempted=true");
  }
  if (refreshSucceeded && (refreshUnavailable || refreshFailed)) {
    throw new TypeError("successful refresh cannot also be unavailable or failed");
  }
  if (refreshUnavailable && refreshFailed) {
    throw new TypeError("refresh cannot be both unavailable and failed");
  }

  const limitations = sanitizeLimitations(input.limitations);
  let status;
  if (!connected) status = "not_connected";
  else if (!initialized) status = "uninitialized";
  else if (refreshUnavailable) status = "refresh_unavailable";
  else if (refreshFailed || (refreshAttempted && !refreshSucceeded)) status = "refresh_failed";
  else if (freshnessState === "stale" || freshnessState === "expired") status = "stale_verified";
  else if (freshnessState === "incomplete" || input.scopeComplete === false) status = "incomplete";
  else if (freshnessState === "fresh" && lastVerifiedAtUnix !== null) status = "fresh_verified";
  else status = "incomplete";

  if (status === "refresh_unavailable" && !limitations.includes("current_refresh_unavailable")) {
    limitations.push("current_refresh_unavailable");
  }
  if (status === "refresh_failed" && !limitations.includes("current_refresh_failed")) {
    limitations.push("current_refresh_failed");
  }
  if (status === "stale_verified" && !limitations.includes("verified_state_stale")) {
    limitations.push("verified_state_stale");
  }
  if (status === "uninitialized" && !limitations.includes("source_uninitialized")) {
    limitations.push("source_uninitialized");
  }
  if (status === "not_connected" && !limitations.includes("source_not_connected")) {
    limitations.push("source_not_connected");
  }

  return freezeRecord({
    sourceId,
    status,
    refreshAttempted,
    refreshSucceeded,
    lastVerifiedAtUnix,
    ageSeconds: lastVerifiedAtUnix === null ? null : nowUnix - lastVerifiedAtUnix,
    freshnessState,
    coverageClaim: safeCoverageClaim(input.coverageClaim),
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
    limitations,
  });
}

function deriveOverallHealth(sources) {
  const records = Object.values(sources);
  const required = records.filter((record) => record.status !== "not_connected");
  if (required.length === 0) return "insufficient";
  if (required.some((record) => record.status === "uninitialized")) return "insufficient";
  if (required.some((record) => record.status !== "fresh_verified" || record.limitations.length > 0)) return "degraded";
  return "healthy";
}

function normalizeFreshness(value, initialized) {
  if (!initialized) return "uninitialized";
  if (typeof value !== "string" || !FRESHNESS_STATES.has(value)) return "unknown";
  return value;
}

function sanitizeLimitations(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new TypeError("limitations must be an array");
  const result = [];
  for (const item of value) {
    const code = typeof item === "string" ? item : item?.code;
    if (typeof code !== "string" || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(code)) continue;
    if (!result.includes(code)) result.push(code);
    if (result.length >= 20) break;
  }
  return result;
}

function safeCoverageClaim(value) {
  if (typeof value !== "string") return null;
  return /^[a-z0-9][a-z0-9_.-]{0,79}$/.test(value) ? value : null;
}

function freezeRecord(record) {
  return Object.freeze({
    ...record,
    limitations: Object.freeze([...record.limitations]),
  });
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
