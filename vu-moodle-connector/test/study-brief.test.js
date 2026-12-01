import assert from "node:assert/strict";
import test from "node:test";
import { buildStudyBrief, normalizeQuizzes } from "../src/server.js";

const NOW = Date.parse("2026-09-02T20:00:00.000Z");
const seconds = (iso) => Date.parse(iso) / 1000;

test("study brief merges duplicate assignment events and orders all deadlines", async () => {
  const client = {
    listCourses: async () => [{ id: 7, fullname: "Algorithm Theory", startdate: 1, enddate: 0 }],
    listAssignments: async () => ({ courses: [{ id: 7, fullname: "Algorithm Theory", assignments: [
      { id: 41, name: "Hash table practice", intro: "<p>Solve &amp; explain</p>", duedate: seconds("2026-09-03T08:00:00Z"), cutoffdate: 0 },
      { id: 42, name: "Reading", intro: "Chapter 2", duedate: 0, cutoffdate: 0 },
    ] }] }),
    listQuizzes: async () => ({ quizzes: [] }),
    getUpcomingEvents: async () => ({ events: [
      { id: 90, name: "Hash table practice is due", courseid: 7, modulename: "assign", instance: 41,
        timestart: seconds("2026-09-03T08:00:00Z"), url: "https://moodle.test/event/90" },
      { id: 91, name: "Quiz opens", courseid: 7, modulename: "quiz", instance: 51,
        timestart: seconds("2026-09-03T02:00:00Z"), url: "https://moodle.test/event/91" },
    ] }),
  };

  const brief = await buildStudyBrief(client, { horizonDays: 7, includeOverdueDays: 2, nowMs: NOW });
  assert.equal(brief.summary.deadlines, 2);
  assert.equal(brief.summary.within_24_hours, 2);
  assert.equal(brief.deadlines[0].title, "Quiz opens");
  assert.deepEqual(brief.deadlines[1].sources, ["assignments", "calendar"]);
  assert.equal(brief.deadlines[1].instructions_preview, "Solve & explain");
  assert.equal(brief.undated_assignments[0].title, "Reading");
});

test("study brief keeps partial data and exposes a sanitized source failure", async () => {
  const token = "synthetic-token-for-redaction-test";
  const client = {
    listCourses: async () => { throw new Error(`failed token=${token}`); },
    listAssignments: async () => ({ courses: [] }),
    listQuizzes: async () => ({ quizzes: [] }),
    getUpcomingEvents: async () => ({ events: [{ id: 5, name: "German class", courseid: 12,
      timestart: seconds("2026-09-04T08:00:00Z") }] }),
  };

  const brief = await buildStudyBrief(client, { nowMs: NOW });
  assert.equal(brief.source_status.courses.ok, false);
  assert.equal(brief.source_status.courses.message, "Moodle source unavailable");
  assert.equal(JSON.stringify(brief).includes(token), false);
  assert.equal(brief.deadlines[0].title, "German class");
});

test("study brief distinguishes open overdue and recently closed assignments", async () => {
  const client = {
    listCourses: async () => [],
    listAssignments: async () => ({ courses: [{ id: 3, fullname: "ISDB", assignments: [
      { id: 1, name: "Open late task", duedate: seconds("2026-09-01T20:00:00Z"), cutoffdate: 0 },
      { id: 2, name: "Closed task", duedate: seconds("2026-09-01T19:00:00Z"), cutoffdate: seconds("2026-09-02T19:00:00Z") },
    ] }] }),
    listQuizzes: async () => ({ quizzes: [] }),
    getUpcomingEvents: async () => ({ events: [] }),
  };

  const brief = await buildStudyBrief(client, { nowMs: NOW });
  assert.equal(brief.deadlines[0].timing, "closed_recently");
  assert.equal(brief.deadlines[1].timing, "overdue_open");
  assert.equal(brief.summary.overdue_open, 1);
});

test("study brief merges a quiz close event but keeps a distinct quiz-open event", async () => {
  const close = seconds("2026-09-03T08:00:00Z");
  const client = {
    listCourses: async () => [{ id: 7, fullname: "Algorithm Theory", startdate: 1, enddate: 0 }],
    listAssignments: async () => ({ courses: [] }),
    listQuizzes: async () => ({ quizzes: [{ id: 51, course: 7, name: "Trees quiz",
      timeopen: seconds("2026-09-03T02:00:00Z"), timeclose: close, timelimit: 1800, attempts: 2 }] }),
    getUpcomingEvents: async () => ({ events: [
      { id: 100, name: "Trees quiz opens", courseid: 7, modulename: "quiz", instance: 51,
        timestart: seconds("2026-09-03T02:00:00Z"), url: "https://moodle.test/open" },
      { id: 101, name: "Trees quiz closes", courseid: 7, modulename: "quiz", instance: 51,
        timestart: close, url: "https://moodle.test/close" },
    ] }),
  };

  const brief = await buildStudyBrief(client, { nowMs: NOW });
  assert.equal(brief.summary.quiz_deadlines, 1);
  assert.equal(brief.deadlines.length, 2);
  assert.equal(brief.deadlines[0].title, "Trees quiz opens");
  assert.deepEqual(brief.deadlines[1].sources, ["quizzes", "calendar"]);
  assert.equal(brief.deadlines[1].url, "https://moodle.test/close");
  assert.equal(brief.deadlines[1].time_limit_seconds, 1800);
});

test("normalizes quiz availability and excludes closed quizzes by default", () => {
  const payload = { quizzes: [
    { id: 1, course: 7, name: "Closed", timeclose: seconds("2026-09-02T19:00:00Z") },
    { id: 2, course: 7, coursemodule: 22, name: "<b>Future quiz</b>", intro: "<p>Chapter 3</p>",
      timeopen: seconds("2026-09-04T08:00:00Z"), timeclose: seconds("2026-09-05T08:00:00Z"), attempts: 1 },
  ], warnings: [{ item: "quiz", itemid: 9, warningcode: "hidden", message: "<b>Unavailable</b>" }] };

  const normalized = normalizeQuizzes(payload, { nowMs: NOW });
  assert.equal(normalized.quizzes.length, 1);
  assert.equal(normalized.quizzes[0].name, "Future quiz");
  assert.equal(normalized.quizzes[0].availability, "not_open_yet");
  assert.equal(normalized.warnings[0].message, "Unavailable");
});
