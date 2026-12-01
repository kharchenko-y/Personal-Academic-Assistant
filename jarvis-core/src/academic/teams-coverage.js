const BRIDGES = new Set(["ui_shadow", "windows_notification", "mail_bridge", "synced_file", "graph"]);
const STATUSES = new Set(["healthy", "degraded", "failed", "unavailable", "uninitialized"]);
const CAPABILITIES = new Set([
  "channel_messages",
  "channel_replies",
  "chats",
  "activity_notifications",
  "assignments",
  "meetings",
  "files",
]);
const QUALITIES = new Set(["partial", "broad", "authoritative_for_scope"]);

export function normalizeTeamsBridgeHealth(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TeamsCoverageError("Teams bridge health must be an object", "invalid_teams_bridge_health");
  }
  if (!BRIDGES.has(value.bridge)) throw new TeamsCoverageError("Teams bridge is invalid", "invalid_teams_bridge_health");
  if (!STATUSES.has(value.status)) throw new TeamsCoverageError("Teams bridge status is invalid", "invalid_teams_bridge_health");
  const checkedAtUnix = requiredUnix(value.checkedAtUnix, "checkedAtUnix");
  const lastSuccessUnix = value.lastSuccessUnix === undefined || value.lastSuccessUnix === null
    ? null
    : requiredUnix(value.lastSuccessUnix, "lastSuccessUnix");
  if (lastSuccessUnix !== null && lastSuccessUnix > checkedAtUnix) {
    throw new TeamsCoverageError("Teams last success cannot be after health check", "invalid_teams_bridge_health");
  }
  const quality = value.quality ?? defaultQuality(value.bridge);
  if (!QUALITIES.has(quality)) throw new TeamsCoverageError("Teams coverage quality is invalid", "invalid_teams_bridge_health");
  const capabilities = normalizeCapabilities(value.capabilities ?? defaultCapabilities(value.bridge));
  const scopeComplete = value.scopeComplete === true;
  if (scopeComplete && quality === "partial") {
    throw new TeamsCoverageError("Partial Teams bridge cannot claim complete scope", "invalid_teams_bridge_health");
  }
  return Object.freeze({
    version: "teams-bridge-health-v1",
    bridge: value.bridge,
    status: value.status,
    checkedAtUnix,
    lastSuccessUnix,
    quality,
    capabilities,
    scopeComplete,
    errorCode: safeErrorCode(value.errorCode),
  });
}

export function buildTeamsCoverage(healthRecords, { nowUnix } = {}) {
  if (!Array.isArray(healthRecords)) throw new TypeError("healthRecords must be an array");
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");
  const records = healthRecords.map(normalizeTeamsBridgeHealth);
  const bridges = new Set();
  for (const record of records) {
    if (bridges.has(record.bridge)) throw new TeamsCoverageError("Duplicate Teams bridge health", "duplicate_teams_bridge_health");
    bridges.add(record.bridge);
  }

  const capabilities = Object.fromEntries([...CAPABILITIES].sort().map((capability) => {
    const relevant = records.filter((record) => record.capabilities.includes(capability));
    const healthy = relevant.filter((record) => record.status === "healthy");
    const completeHealthy = healthy.filter((record) => record.scopeComplete && record.quality === "authoritative_for_scope");
    return [capability, Object.freeze({
      status: completeHealthy.length > 0
        ? "verified_for_scope"
        : healthy.length >= 2
          ? "multi_path"
          : healthy.length === 1
            ? "single_path"
            : relevant.length > 0
              ? "degraded"
              : "uncovered",
      healthyBridges: Object.freeze(healthy.map((record) => record.bridge).sort()),
      completeBridges: Object.freeze(completeHealthy.map((record) => record.bridge).sort()),
      absenceClaimAllowed: completeHealthy.length > 0,
    })];
  }));

  const healthyCount = records.filter((record) => record.status === "healthy").length;
  const overallState = records.length === 0
    ? "not_connected"
    : healthyCount >= 2
      ? "multi_path"
      : healthyCount === 1
        ? "limited"
        : "degraded";
  const criticalMessageCoverage = capabilities.channel_messages;

  return Object.freeze({
    version: "teams-coverage-v1",
    evaluatedAtUnix: nowUnix,
    state: overallState,
    healthyBridgeCount: healthyCount,
    bridgeCount: records.length,
    bridges: Object.freeze(records),
    capabilities: Object.freeze(capabilities),
    canClaimNoNewChannelMessages: criticalMessageCoverage.absenceClaimAllowed,
    limitations: Object.freeze(buildLimitations(records, capabilities, overallState)),
  });
}

export class TeamsCoverageError extends Error {
  constructor(message, code = "teams_coverage_error") {
    super(message);
    this.name = "TeamsCoverageError";
    this.code = code;
  }
}

function buildLimitations(records, capabilities, overallState) {
  const limitations = [];
  if (overallState === "not_connected") {
    limitations.push({
      source: "teams",
      code: "teams_not_connected",
      message: "Teams has no verified observation path; absence of Teams changes cannot be inferred.",
    });
    return limitations;
  }
  for (const record of records) {
    if (record.status !== "healthy") {
      limitations.push({
        source: `teams:${record.bridge}`,
        code: record.errorCode || `teams_bridge_${record.status}`,
        message: `${record.bridge} is ${record.status}; Teams coverage is incomplete through this path.`,
      });
    }
  }
  if (!capabilities.channel_messages.absenceClaimAllowed) {
    limitations.push({
      source: "teams",
      code: "teams_channel_absence_unproven",
      message: "No complete authoritative channel-message path is healthy; no-new-message claims are forbidden.",
    });
  }
  return limitations;
}

function normalizeCapabilities(values) {
  if (!Array.isArray(values)) throw new TeamsCoverageError("Teams capabilities must be an array", "invalid_teams_bridge_health");
  const unique = [];
  for (const value of values) {
    if (!CAPABILITIES.has(value)) throw new TeamsCoverageError("Unknown Teams bridge capability", "invalid_teams_bridge_health");
    if (!unique.includes(value)) unique.push(value);
  }
  return Object.freeze(unique.sort());
}

function defaultQuality(bridge) {
  if (bridge === "graph") return "authoritative_for_scope";
  if (bridge === "ui_shadow") return "broad";
  if (bridge === "synced_file") return "authoritative_for_scope";
  return "partial";
}

function defaultCapabilities(bridge) {
  if (bridge === "ui_shadow") return ["channel_messages", "channel_replies", "chats", "activity_notifications", "assignments", "meetings", "files"];
  if (bridge === "windows_notification") return ["activity_notifications", "channel_messages", "chats", "meetings"];
  if (bridge === "mail_bridge") return ["activity_notifications", "channel_messages", "channel_replies", "assignments", "meetings"];
  if (bridge === "synced_file") return ["files"];
  if (bridge === "graph") return [...CAPABILITIES];
  return [];
}

function requiredUnix(value, field) {
  if (!Number.isInteger(value) || value < 0) throw new TeamsCoverageError(`Teams ${field} is invalid`, "invalid_teams_bridge_health");
  return value;
}

function safeErrorCode(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^[a-z0-9_.:-]{1,120}$/i.test(value)) {
    throw new TeamsCoverageError("Teams errorCode is invalid", "invalid_teams_bridge_health");
  }
  return value;
}
