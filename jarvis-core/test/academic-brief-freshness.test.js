import assert from "node:assert/strict";
import test from "node:test";
import { buildAcademicBrief } from "../src/academic/brief.js";

const nowUnix = Math.floor(Date.parse("2026-09-04T00:00:00Z") / 1000);
const freshAt = new Date((nowUnix - 60) * 1000).toISOString();
const expiredAnnouncementAt = new Date((nowUnix - 2 * 3_600 - 1) * 1000).toISOString();

test("expired optional announcement signal is a limitation without expiring core workload", () => {
  const brief = buildAcademicBrief({
    nowUnix,
    capabilitySnapshot: { capabilities: { upcoming: { status: "unavailable" } } },
    projections: {
      courses: { status: "verified", updatedAt: freshAt },
      assignments: { status: "verified", updatedAt: freshAt },
      submissions: { status: "verified", updatedAt: freshAt },
      quizzes: { status: "verified", updatedAt: freshAt },
      capabilities: { status: "verified", updatedAt: freshAt },
      announcements: { status: "verified", updatedAt: expiredAnnouncementAt },
    },
  });

  assert.equal(brief.freshness, "fresh");
  assert.equal(brief.coverage.announcements, "verified");
  assert.equal(brief.sourceFreshness.announcements.state, "expired");
  assert.equal(brief.limitations.some((item) => item.source === "announcements" && item.code === "freshness_expired"), true);
});
