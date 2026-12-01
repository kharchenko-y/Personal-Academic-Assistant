import assert from "node:assert/strict";
import test from "node:test";
import {
  createMoodleActivityCompletionAdapter,
  normalizeCourseCompletion,
} from "../src/adapters/moodle-activity-completion.js";

test("normalizes only visible tracked Moodle completion facts", () => {
  const items = normalizeCourseCompletion({ id: 7, name: "Networks" }, { statuses: [
    { cmid: 10, modname: "resource", instance: 1, state: 1, tracking: 1, hascompletion: true,
      timecompleted: 100, isoverallcomplete: true },
    { cmid: 11, modname: "quiz", instance: 2, state: 2, tracking: 2, hascompletion: true,
      isautomatic: true },
    { cmid: 12, modname: "assign", instance: 3, state: 0, tracking: 2, hascompletion: true,
      uservisible: false },
    { cmid: 13, state: 0, tracking: 0, hascompletion: false },
  ] });

  assert.equal(items.length, 2);
  assert.equal(items[0].entityKey, "7:10");
  assert.equal(items[0].payload.state, "complete");
  assert.equal(items[0].payload.tracking, "manual");
  assert.equal(items[0].payload.completedUnix, 100);
  assert.equal(items[1].payload.state, "complete_pass");
  assert.equal(items[1].payload.automatic, true);
  assert.equal(JSON.stringify(items).includes("details"), false);
});

test("malformed tracked completion items fail closed", () => {
  assert.throws(() => normalizeCourseCompletion({ id: 7, name: "Networks" }, {
    statuses: [{ state: 1, tracking: 1, hascompletion: true }],
  }), /valid course module id/);
  assert.throws(() => normalizeCourseCompletion({ id: 7, name: "Networks" }, {}), /lacks statuses/);
});

test("activity completion adapter uses verified courses and bounded concurrency", async () => {
  let active = 0;
  let maxActive = 0;
  const courses = Array.from({ length: 7 }, (_, index) => ({ id: index + 1, name: `C${index + 1}` }));
  const adapter = createMoodleActivityCompletionAdapter({
    account: "emokymai.vu.lt",
    courses,
    concurrency: 2,
    client: {
      async getActivityCompletion(courseId) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return { statuses: [{ cmid: courseId * 10, state: 0, tracking: 2, hascompletion: true }] };
      },
    },
  });

  const result = await adapter.read();
  assert.equal(result.complete, true);
  assert.equal(result.items.length, 7);
  assert.deepEqual(result.cursor.course_ids, [1, 2, 3, 4, 5, 6, 7]);
  assert.ok(maxActive <= 2);
  assert.ok(maxActive >= 2);
});

test("courses with completion explicitly disabled are skipped without provider calls", async () => {
  const calls = [];
  const adapter = createMoodleActivityCompletionAdapter({
    account: "emokymai.vu.lt",
    courses: [
      { id: 1, name: "Enabled", completionEnabled: true },
      { id: 2, name: "Disabled", completionEnabled: false },
      { id: 3, name: "Unknown", completionEnabled: null },
    ],
    client: {
      async getActivityCompletion(courseId) {
        calls.push(courseId);
        return { statuses: [] };
      },
    },
  });
  const result = await adapter.read();
  assert.deepEqual(calls, [1, 3]);
  assert.deepEqual(result.cursor.course_ids, [1, 3]);
  assert.deepEqual(result.cursor.skipped_completion_disabled_course_ids, [2]);
});

test("activity completion adapter returns a complete empty scope for zero verified courses", async () => {
  let calls = 0;
  const adapter = createMoodleActivityCompletionAdapter({
    account: "emokymai.vu.lt",
    courses: [],
    client: {
      async getActivityCompletion() {
        calls += 1;
        return { statuses: [] };
      },
    },
  });
  const result = await adapter.read();
  assert.equal(result.complete, true);
  assert.equal(result.items.length, 0);
  assert.equal(calls, 0);
});
