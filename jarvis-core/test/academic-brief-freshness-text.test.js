import assert from "node:assert/strict";
import test from "node:test";
import { renderAcademicBriefText } from "../src/academic/brief-text.js";

test("human brief renders freshness policy and source age separately from coverage", () => {
  const text = renderAcademicBriefText({
    generatedAtUnix: 1_000,
    horizonDays: 14,
    freshness: "expired",
    freshnessPolicyId: "academic-v1",
    sourceFreshness: {
      courses: { state: "fresh", ageSeconds: 3_600, maxAgeSeconds: 86_400 },
      assignments: { state: "expired", ageSeconds: 25_200, maxAgeSeconds: 21_600 },
    },
    coverage: { courses: "verified", assignments: "verified" },
    summary: {
      activeCourses: 1,
      totalAssignments: 1,
      actionRequired: 1,
      studentComplete: 0,
      activeQuizzes: 0,
    },
    attention: {
      overdueAssignments: 0,
      assignmentsDueWithin24Hours: 0,
      undatedActions: 0,
      quizzesClosingWithin24Hours: 0,
      announcementsWithin24Hours: 0,
      sourceConflicts: 0,
    },
    nextItems: [],
    undatedActions: [],
    recentAnnouncements: [],
    sourceConflicts: [],
    limitations: [{
      source: "assignments",
      code: "freshness_expired",
      message: "assignments was last verified beyond the 6h freshness policy; facts remain available but may be outdated.",
    }],
  });

  assert.match(text, /Freshness: expired \(policy academic-v1\)/);
  assert.match(text, /courses=fresh \(1h\/1d\)/);
  assert.match(text, /assignments=expired \(7h\/6h\)/);
  assert.match(text, /Coverage: courses=verified, assignments=verified/);
  assert.match(text, /facts remain available but may be outdated/);
});
