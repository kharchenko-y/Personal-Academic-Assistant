import assert from "node:assert/strict";
import test from "node:test";
import { renderAcademicBriefText } from "../src/academic/brief-text.js";

test("human brief labels untimed course updates as interval-bounded rather than recent timestamps", () => {
  const text = renderAcademicBriefText({
    generatedAtUnix: 1_000,
    horizonDays: 14,
    freshness: "verified",
    coverage: { courseUpdates: "verified" },
    summary: {
      activeCourses: 1,
      totalAssignments: 0,
      actionRequired: 0,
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
    courseUpdates: {
      total: 111,
      coursesWithUpdates: 3,
      providerTimed: 24,
      untimedSignals: 87,
      within24Hours: 4,
      within7Days: 24,
      coverageGaps: 6,
      coursesWithCoverageGaps: 2,
      updateKinds: [
        { name: "contentfiles", total: 40 },
        { name: "submissions", total: 8 },
      ],
    },
    nextItems: [],
    undatedActions: [],
    recentAnnouncements: [],
    sourceConflicts: [],
    limitations: [],
  });

  assert.match(text, /exact-timed 24 \(4 within 24h, 24 within 7d\)/);
  assert.match(text, /interval-bounded untimed 87/);
  assert.match(text, /coverage gaps 6 across 2 courses/);
  assert.match(text, /Course-update kinds: contentfiles=40, submissions=8\./);
});
