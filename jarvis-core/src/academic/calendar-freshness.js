import { evaluateProjectionFreshness } from "../freshness.js";

const HOUR = 3_600;

export const CALENDAR_FRESHNESS_POLICY = Object.freeze({
  id: "calendar-v1",
  description: "Explicit freshness policy for local Google Calendar registry and occurrence projections.",
  sources: Object.freeze({
    registry: Object.freeze({
      scope: "calendar_registry",
      class: "slow_metadata",
      maxAgeSeconds: 24 * HOUR,
      requiredForSchedule: true,
    }),
    occurrences: Object.freeze({
      scope: "calendar_occurrences",
      class: "schedule",
      maxAgeSeconds: HOUR,
      requiredForSchedule: true,
    }),
  }),
});

export function evaluateCalendarFreshness({
  projections = {},
  checkpoints = {},
  nowUnix,
  policy = CALENDAR_FRESHNESS_POLICY,
} = {}) {
  if (!Number.isInteger(nowUnix) || nowUnix < 0) {
    throw new TypeError("nowUnix must be a non-negative integer");
  }
  validateCalendarPolicy(policy);

  const sources = {};
  for (const [name, entry] of Object.entries(policy.sources)) {
    sources[name] = evaluateProjectionFreshness({
      projection: projections[name],
      checkpoint: checkpoints[name],
      nowUnix,
      sourceName: name,
      policyEntry: {
        scope: entry.scope,
        class: entry.class,
        maxAgeSeconds: entry.maxAgeSeconds,
        requiredForWorkload: entry.requiredForSchedule,
      },
    });
  }

  return Object.freeze({
    policyId: policy.id,
    evaluatedAtUnix: nowUnix,
    state: combineCalendarState(sources, policy),
    sources: Object.freeze(sources),
  });
}

export function calendarFreshnessLimitations(freshness) {
  const limitations = [];
  for (const [name, source] of Object.entries(freshness?.sources || {})) {
    if (source.state === "uninitialized") {
      limitations.push(Object.freeze({
        source: `calendar_${name}`,
        code: "calendar_projection_uninitialized",
        message: `${name} calendar data has not been verified yet; schedule absence is not established.`,
      }));
    } else if (source.state === "stale") {
      limitations.push(Object.freeze({
        source: `calendar_${name}`,
        code: "calendar_projection_stale",
        message: `${name} calendar refresh failed after the last verified snapshot; retained schedule facts may be outdated.`,
      }));
    } else if (source.state === "expired") {
      limitations.push(Object.freeze({
        source: `calendar_${name}`,
        code: "calendar_freshness_expired",
        message: `${name} calendar data is older than its ${source.maxAgeSeconds / HOUR}h freshness policy; retained facts may be outdated.`,
      }));
    } else if (source.state === "unknown") {
      limitations.push(Object.freeze({
        source: `calendar_${name}`,
        code: "calendar_freshness_unknown",
        message: `${name} calendar freshness cannot be established from the last verified timestamp.`,
      }));
    }
  }
  return Object.freeze(limitations);
}

function combineCalendarState(sources, policy) {
  const states = Object.entries(policy.sources)
    .filter(([, entry]) => entry.requiredForSchedule)
    .map(([name]) => sources[name]?.state || "uninitialized");
  if (states.includes("stale")) return "stale";
  if (states.includes("unknown") || states.includes("uninitialized")) return "incomplete";
  if (states.includes("expired")) return "expired";
  return "fresh";
}

function validateCalendarPolicy(policy) {
  if (!policy || typeof policy !== "object" || typeof policy.id !== "string" || !policy.sources) {
    throw new TypeError("calendar freshness policy is invalid");
  }
  for (const [name, entry] of Object.entries(policy.sources)) {
    if (!entry || typeof entry.scope !== "string" || typeof entry.class !== "string"
      || !Number.isInteger(entry.maxAgeSeconds) || entry.maxAgeSeconds <= 0
      || typeof entry.requiredForSchedule !== "boolean") {
      throw new TypeError(`calendar freshness policy entry is invalid for ${name}`);
    }
  }
}
