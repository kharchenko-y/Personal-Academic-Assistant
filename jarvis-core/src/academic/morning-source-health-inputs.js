export function sourceHealthInputFromAcademicReadModel(academic) {
  if (!academic || typeof academic !== "object") return null;
  const freshness = academic.freshness;
  const observations = Object.values(freshness?.sources || {}).filter((item) => item && typeof item === "object");
  const lastVerifiedAtUnix = conservativeLastVerifiedAt(observations);
  const freshnessState = conservativeFreshnessState(observations, freshness?.state);
  const limitations = boundedLimitationCodes(academic.brief?.limitations);

  return Object.freeze({
    connected: true,
    initialized: Number.isInteger(lastVerifiedAtUnix),
    refreshAttempted: false,
    refreshSucceeded: false,
    lastVerifiedAtUnix,
    freshnessState,
    scopeComplete: !["incomplete", "stale", "unknown", "uninitialized"].includes(freshnessState),
    coverageClaim: "moodle_world_state_bounded_scopes",
    limitations,
  });
}

export function sourceHealthInputFromCalendarReadModel(calendar) {
  if (!calendar || typeof calendar !== "object") return null;
  const freshness = calendar.freshness;
  const observations = Object.values(freshness?.sources || {}).filter((item) => item && typeof item === "object");
  const lastVerifiedAtUnix = conservativeLastVerifiedAt(observations);
  const freshnessState = conservativeFreshnessState(observations, freshness?.state);
  const limitations = boundedLimitationCodes(calendar.limitations);

  return Object.freeze({
    connected: true,
    initialized: Number.isInteger(lastVerifiedAtUnix),
    refreshAttempted: false,
    refreshSucceeded: false,
    lastVerifiedAtUnix,
    freshnessState,
    scopeComplete: !["incomplete", "stale", "unknown", "uninitialized"].includes(freshnessState),
    coverageClaim: "calendar_world_state_bounded_scopes",
    limitations,
  });
}

export function sourceHealthInputFromGmailReadModel(gmail) {
  if (!gmail || typeof gmail !== "object") return null;
  const lastVerifiedAtUnix = Number.isInteger(gmail.freshness?.lastVerifiedAtUnix)
    ? gmail.freshness.lastVerifiedAtUnix
    : null;
  const freshnessState = normalizeGmailFreshness(gmail.freshness?.state);
  const projectionMaterialized = typeof gmail.projection?.status === "string"
    && gmail.projection.status !== "uninitialized";

  return Object.freeze({
    connected: true,
    initialized: projectionMaterialized,
    refreshAttempted: false,
    refreshSucceeded: false,
    lastVerifiedAtUnix,
    freshnessState,
    scopeComplete: gmail.durableStateValid === true && gmail.scopeComplete === true,
    coverageClaim: gmail.durableStateValid === true && gmail.coverageClaim === "gmail_query_scope_only"
      ? "gmail_query_scope_only"
      : null,
    limitations: boundedLimitationCodes(gmail.healthLimitations),
  });
}

export function sourceHealthInputFromManualReadModel(manual, nowUnix) {
  if (!manual || typeof manual !== "object") return null;
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");
  const lastVerifiedAtUnix = parseIsoUnix(manual.checkpoint?.updatedAt)
    ?? (manual.projection?.status === "verified" ? parseIsoUnix(manual.projection?.updatedAt) : null);
  const status = manual.status || manual.projection?.status || "uninitialized";
  const freshnessState = status === "verified" ? "fresh" : status === "stale" ? "stale" : "uninitialized";

  return Object.freeze({
    connected: true,
    initialized: Number.isInteger(lastVerifiedAtUnix),
    refreshAttempted: false,
    refreshSucceeded: false,
    lastVerifiedAtUnix,
    freshnessState,
    scopeComplete: status === "verified",
    coverageClaim: "manual_commitments_world_state",
    limitations: boundedLimitationCodes(manual.limitations),
  });
}

function conservativeLastVerifiedAt(observations) {
  const values = observations
    .map((item) => Number.isInteger(item.lastVerifiedAtUnix) ? item.lastVerifiedAtUnix : null)
    .filter(Number.isInteger);
  return values.length > 0 ? Math.min(...values) : null;
}

function conservativeFreshnessState(observations, aggregateState) {
  const states = observations.map((item) => item.state).filter((value) => typeof value === "string");
  if (states.includes("stale")) return "stale";
  if (states.includes("unknown") || states.includes("uninitialized")) return "incomplete";
  if (states.includes("expired")) return "expired";
  if (states.length > 0 && states.every((state) => state === "fresh")) return "fresh";
  if (["fresh", "expired", "stale", "incomplete"].includes(aggregateState)) return aggregateState;
  return "incomplete";
}

function normalizeGmailFreshness(value) {
  if (["fresh", "expired", "stale", "incomplete", "unknown", "uninitialized"].includes(value)) return value;
  return "incomplete";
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

function parseIsoUnix(value) {
  if (typeof value !== "string") return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? Math.floor(millis / 1000) : null;
}
