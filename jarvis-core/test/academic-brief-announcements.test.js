import assert from "node:assert/strict";
import test from "node:test";
import { buildAcademicBrief } from "../src/academic/brief.js";

const nowUnix = Math.floor(Date.parse("2026-09-04T00:00:00Z") / 1000);

test("announcements are informational and do not create action-required work", () => {
  const brief = buildAcademicBrief({
    nowUnix,
    courses: [{ id: 1 }],
    assignments: [{ id: 10, courseId: 1, courseName: "Course", name: "Do work", dueUnix: nowUnix + 86_400 }],
    submissionStates: [{ assignmentId: 10, completionState: "not_submitted", providerStatus: "new" }],
    announcements: [
      { id: 2, courseId: 1, courseName: "Course", title: "Older", createdUnix: nowUnix - 2 * 86_400 },
      { id: 1, courseId: 1, courseName: "Course", title: "Fresh", createdUnix: nowUnix - 3_600, messagePreview: "Room changed." },
    ],
    capabilitySnapshot: { capabilities: { upcoming: { status: "unavailable", missing_functions: [] } } },
    projections: {
      courses: { status: "verified" },
      assignments: { status: "verified" },
      submissions: { status: "verified" },
      quizzes: { status: "verified" },
      capabilities: { status: "verified" },
      announcements: { status: "verified" },
    },
  });

  assert.equal(brief.summary.actionRequired, 1);
  assert.equal(brief.coverage.announcements, "verified");
  assert.equal(brief.summary.recentAnnouncements, 2);
  assert.equal(brief.summary.announcementsWithin24Hours, 1);
  assert.equal(brief.summary.announcementsWithin7Days, 2);
  assert.equal(brief.attention.announcementsWithin24Hours, 1);
  assert.deepEqual(brief.recentAnnouncements.map((item) => item.title), ["Fresh", "Older"]);
});

test("verified empty announcement scope means checked and empty", () => {
  const brief = buildAcademicBrief({
    nowUnix,
    announcements: [],
    capabilitySnapshot: { capabilities: { upcoming: { status: "unavailable", missing_functions: [] } } },
    projections: {
      courses: { status: "verified" },
      assignments: { status: "verified" },
      submissions: { status: "verified" },
      quizzes: { status: "verified" },
      capabilities: { status: "verified" },
      announcements: { status: "verified" },
    },
  });

  assert.equal(brief.coverage.announcements, "verified");
  assert.equal(brief.summary.recentAnnouncements, 0);
  assert.equal(brief.recentAnnouncements.length, 0);
});
