import assert from "node:assert/strict";
import test from "node:test";
import { renderAcademicBriefText } from "../src/academic/brief-text.js";

test("human brief renders announcement coverage and recent posts separately", () => {
  const text = renderAcademicBriefText({
    generatedAtUnix: 2_000_000_000,
    horizonDays: 14,
    freshness: "verified",
    coverage: { announcements: "verified" },
    summary: {
      activeCourses: 1,
      totalAssignments: 1,
      actionRequired: 1,
      studentComplete: 0,
      activeQuizzes: 0,
      recentAnnouncements: 1,
      announcementsWithin24Hours: 1,
      announcementsWithin7Days: 1,
    },
    attention: {
      overdueAssignments: 0,
      assignmentsDueWithin24Hours: 0,
      undatedActions: 0,
      quizzesClosingWithin24Hours: 0,
      announcementsWithin24Hours: 1,
      sourceConflicts: 0,
    },
    nextItems: [],
    undatedActions: [],
    recentAnnouncements: [{
      courseName: "Course",
      title: "Room changed",
      messagePreview: "Tomorrow's class is in room 201.",
      createdUnix: 2_000_000_000 - 3_600,
    }],
    sourceConflicts: [],
    limitations: [],
  }, { locale: "en-GB" });

  assert.match(text, /Action required: 1/);
  assert.match(text, /Moodle announcements signal: recent 1, within 24h 1, within 7d 1/);
  assert.match(text, /Recent announcements:/);
  assert.match(text, /Room changed/);
  assert.match(text, /Tomorrow's class is in room 201/);
});
