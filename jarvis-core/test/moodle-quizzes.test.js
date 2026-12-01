import assert from "node:assert/strict";
import test from "node:test";
import { createMoodleQuizzesAdapter } from "../src/adapters/moodle-quizzes.js";

const nowMs = 2_000_000 * 1000;

test("quiz scope keeps only non-closed quizzes from verified active courses", async () => {
  const adapter = createMoodleQuizzesAdapter({
    account: "emokymai.vu.lt",
    now: () => nowMs,
    courses: [
      { id: 10, name: "Active", endUnix: 2_100_000 },
      { id: 20, name: "Past", endUnix: 1_900_000 },
    ],
    client: {
      async listQuizzes(courseIds) {
        assert.deepEqual(courseIds, [10]);
        return {
          quizzes: [
            { id: 1, course: 10, name: "Future", timeopen: 2_010_000, timeclose: 2_020_000, timelimit: 600, attempts: 2 },
            { id: 2, course: 10, name: "Closed", timeclose: 1_999_999 },
            { id: 3, course: 20, name: "Wrong course", timeclose: 2_020_000 },
            { id: 4, course: 10, name: "No close", timeclose: 0 },
          ],
        };
      },
    },
  });

  const result = await adapter.read();
  assert.equal(result.complete, true);
  assert.deepEqual(result.cursor.active_course_ids, [10]);
  assert.deepEqual(result.items.map((item) => item.payload.id), [1, 4]);
  assert.equal(result.items[0].payload.courseName, "Active");
  assert.equal(result.items[0].payload.timeLimitSeconds, 600);
});

test("quiz adapter returns a complete empty scope when verified courses are no longer active", async () => {
  let quizCalls = 0;
  const adapter = createMoodleQuizzesAdapter({
    account: "emokymai.vu.lt",
    now: () => nowMs,
    courses: [{ id: 20, name: "Past", endUnix: 1_900_000 }],
    client: {
      async listQuizzes() { quizCalls += 1; return { quizzes: [] }; },
    },
  });

  const result = await adapter.read();
  assert.equal(result.complete, true);
  assert.equal(result.items.length, 0);
  assert.equal(quizCalls, 0);
});

test("quiz adapter normalizes text and preserves unknown optional booleans", async () => {
  const adapter = createMoodleQuizzesAdapter({
    account: "emokymai.vu.lt",
    now: () => nowMs,
    courses: [{ id: 10, name: "Active", endUnix: null }],
    client: {
      async listQuizzes() {
        return { quizzes: [{
          id: 9,
          course: 10,
          name: "<b>Quiz &amp; Test</b>",
          intro: "<p>Hello<br>world</p>",
          timeopen: 0,
          timeclose: 2_100_000,
        }] };
      },
    },
  });

  const result = await adapter.read();
  assert.equal(result.items[0].payload.name, "Quiz & Test");
  assert.equal(result.items[0].payload.descriptionPreview, "Hello\nworld");
  assert.equal(result.items[0].payload.shuffleAnswers, null);
});
