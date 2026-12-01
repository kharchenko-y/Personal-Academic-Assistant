import assert from "node:assert/strict";
import test from "node:test";
import {
  ACADEMIC_FRESHNESS_POLICY,
  evaluateAcademicFreshness,
  evaluateProjectionFreshness,
} from "../src/freshness.js";

const nowUnix = Math.floor(Date.parse("2026-09-04T00:00:00Z") / 1000);

function projection(status, ageSeconds = 0) {
  return {
    status,
    updatedAt: new Date((nowUnix - ageSeconds) * 1000).toISOString(),
  };
}

function freshRequired(overrides = {}) {
  return {
    courses: projection("verified", 60),
    assignments: projection("verified", 60),
    submissions: projection("verified", 60),
    quizzes: projection("verified", 60),
    capabilities: projection("verified", 60),
    activityCompletion: projection("verified", 60),
    announcements: projection("verified", 60),
    courseUpdates: projection("verified", 60),
    ...overrides,
  };
}

test("academic-v1 exposes explicit source TTLs and workload membership", () => {
  assert.equal(ACADEMIC_FRESHNESS_POLICY.id, "academic-v1");
  assert.equal(ACADEMIC_FRESHNESS_POLICY.sources.courses.maxAgeSeconds, 24 * 3_600);
  assert.equal(ACADEMIC_FRESHNESS_POLICY.sources.assignments.maxAgeSeconds, 6 * 3_600);
  assert.equal(ACADEMIC_FRESHNESS_POLICY.sources.announcements.maxAgeSeconds, 2 * 3_600);
  assert.equal(ACADEMIC_FRESHNESS_POLICY.sources.courseUpdates.maxAgeSeconds, 2 * 3_600);
  assert.equal(ACADEMIC_FRESHNESS_POLICY.sources.assignments.requiredForWorkload, true);
  assert.equal(ACADEMIC_FRESHNESS_POLICY.sources.quizzes.requiredForWorkload, true);
  assert.equal(ACADEMIC_FRESHNESS_POLICY.sources.activityCompletion.requiredForWorkload, false);
  assert.equal(ACADEMIC_FRESHNESS_POLICY.sources.announcements.requiredForWorkload, false);
});

test("verified projection is fresh through its exact TTL boundary", () => {
  const entry = ACADEMIC_FRESHNESS_POLICY.sources.assignments;
  const result = evaluateProjectionFreshness({
    projection: projection("verified", entry.maxAgeSeconds),
    nowUnix,
    sourceName: "assignments",
    policyEntry: entry,
  });
  assert.equal(result.state, "fresh");
  assert.equal(result.ageSeconds, entry.maxAgeSeconds);
  assert.equal(result.expiresAtUnix, nowUnix);
  assert.equal(result.requiredForWorkload, true);
});

test("verified projection becomes expired only after its TTL", () => {
  const entry = ACADEMIC_FRESHNESS_POLICY.sources.assignments;
  const result = evaluateProjectionFreshness({
    projection: projection("verified", entry.maxAgeSeconds + 1),
    nowUnix,
    sourceName: "assignments",
    policyEntry: entry,
  });
  assert.equal(result.state, "expired");
  assert.equal(result.reason, "freshness_ttl_exceeded");
});

test("provider-stale state dominates while age comes from the last verified checkpoint", () => {
  const entry = ACADEMIC_FRESHNESS_POLICY.sources.assignments;
  const lastVerifiedAt = new Date((nowUnix - 8 * 3_600) * 1000).toISOString();
  const projectionUpdatedAt = new Date((nowUnix - 60) * 1000).toISOString();
  const result = evaluateProjectionFreshness({
    projection: { status: "stale", updatedAt: projectionUpdatedAt },
    checkpoint: { updatedAt: lastVerifiedAt },
    nowUnix,
    sourceName: "assignments",
    policyEntry: entry,
  });
  assert.equal(result.state, "stale");
  assert.equal(result.reason, "provider_refresh_failed_or_incomplete");
  assert.equal(result.ageSeconds, 8 * 3_600);
  assert.equal(result.projectionUpdatedAt, projectionUpdatedAt);
  assert.equal(result.lastVerifiedAt, lastVerifiedAt);
});

test("expired required workload source makes workload freshness expired", () => {
  const projections = freshRequired({ assignments: projection("verified", 6 * 3_600 + 1) });
  const result = evaluateAcademicFreshness({ projections, nowUnix });
  assert.equal(result.state, "expired");
  assert.equal(result.sources.assignments.state, "expired");
});

test("expired optional signal does not downgrade required workload freshness", () => {
  const projections = freshRequired({ announcements: projection("verified", 2 * 3_600 + 1) });
  const result = evaluateAcademicFreshness({ projections, nowUnix });
  assert.equal(result.state, "fresh");
  assert.equal(result.sources.announcements.state, "expired");
  assert.equal(result.sources.announcements.requiredForWorkload, false);
});

test("future verified timestamp becomes unknown rather than fresh", () => {
  const projections = freshRequired({
    assignments: {
      status: "verified",
      updatedAt: new Date((nowUnix + 301) * 1000).toISOString(),
    },
  });
  const result = evaluateAcademicFreshness({ projections, nowUnix });
  assert.equal(result.state, "incomplete");
  assert.equal(result.sources.assignments.state, "unknown");
  assert.equal(result.sources.assignments.reason, "last_verified_at_in_future");
});
