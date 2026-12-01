import assert from "node:assert/strict";
import test from "node:test";
import { createMoodleGradesAdapter, normalizeCourseGrades } from "../src/adapters/moodle-grades.js";

test("normalizes visible Moodle grade items without storing profile or feedback bodies", () => {
  const items = normalizeCourseGrades({ id: 10, name: "Databases" }, {
    usergrades: [{
      courseid: 10,
      userid: 999,
      userfullname: "Must not be stored",
      gradeitems: [
        {
          id: 101,
          itemname: "Lab 1",
          itemtype: "mod",
          itemmodule: "assign",
          cmid: 501,
          gradeformatted: "9.0",
          graderaw: 9,
          grademin: 0,
          grademax: 10,
          percentageformatted: "90.00 %",
          lettergradeformatted: "A",
          weightformatted: "20.00 %",
          gradedatesubmitted: 1000,
          gradedategraded: 2000,
          gradeishidden: false,
          gradeislocked: 1,
          gradeisoverridden: 0,
          feedback: "Must not be stored",
        },
        { id: 102, itemname: "Hidden", gradeishidden: true },
        { itemname: "Missing provider id" },
      ],
    }],
  });

  assert.equal(items.length, 1);
  assert.equal(items[0].entityKey, "10:101");
  assert.deepEqual(items[0].payload, {
    id: 101,
    courseId: 10,
    courseName: "Databases",
    name: "Lab 1",
    itemType: "mod",
    activityType: "assign",
    courseModuleId: 501,
    gradeDisplay: "9.0",
    rawGrade: 9,
    minimum: 0,
    maximum: 10,
    percentageDisplay: "90.00 %",
    letterGradeDisplay: "A",
    weightDisplay: "20.00 %",
    submittedUnix: 1000,
    gradedUnix: 2000,
    locked: true,
    overridden: false,
  });
  assert.equal(JSON.stringify(items).includes("Must not be stored"), false);
  assert.equal(items[0].evidence.moodleFunction, "gradereport_user_get_grade_items");
});

test("grade normalization fails closed on an unexpected course or malformed report", () => {
  assert.throws(() => normalizeCourseGrades({ id: 10, name: "C" }, {
    usergrades: [{ courseid: 20, gradeitems: [] }],
  }), /unexpected course/);
  assert.throws(() => normalizeCourseGrades({ id: 10, name: "C" }, {
    usergrades: [{ courseid: 10 }],
  }), /lacks gradeitems/);
  assert.throws(() => normalizeCourseGrades({ id: 10, name: "C" }, {}), /lacks usergrades/);
});

test("grade adapter returns a complete empty scope for zero verified courses", async () => {
  let calls = 0;
  const adapter = createMoodleGradesAdapter({
    account: "moodle.example.test",
    courses: [],
    client: { async getGrades() { calls += 1; return { usergrades: [] }; } },
  });
  const result = await adapter.read();
  assert.equal(result.complete, true);
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.cursor.course_ids, []);
  assert.equal(calls, 0);
});

test("grade adapter enforces bounded concurrency", async () => {
  let active = 0;
  let maxActive = 0;
  const courses = Array.from({ length: 7 }, (_, index) => ({ id: index + 1, name: `C${index + 1}` }));
  const adapter = createMoodleGradesAdapter({
    account: "moodle.example.test",
    courses,
    concurrency: 2,
    client: {
      async getGrades(courseId) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return { usergrades: [{ courseid: courseId, gradeitems: [] }] };
      },
    },
  });
  const result = await adapter.read();
  assert.equal(result.items.length, 0);
  assert.ok(maxActive <= 2);
  assert.ok(maxActive >= 2);
});

test("grade adapter refuses unexpectedly large course scopes", () => {
  const courses = Array.from({ length: 31 }, (_, index) => ({ id: index + 1 }));
  assert.throws(() => createMoodleGradesAdapter({
    account: "moodle.example.test",
    courses,
    client: { getGrades() {} },
  }), RangeError);
});
