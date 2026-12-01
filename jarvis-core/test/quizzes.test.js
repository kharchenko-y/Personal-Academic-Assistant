import assert from "node:assert/strict";
import test from "node:test";
import { quizTiming, summarizeQuizTimings } from "../src/academic/quizzes.js";

const now = 1_000_000;

test("quiz timing distinguishes open future closing-soon and no-close states", () => {
  assert.equal(quizTiming({ closesUnix: now - 1 }, now), "closed_since_refresh");
  assert.equal(quizTiming({ opensUnix: now + 100, closesUnix: now + 1000 }, now), "not_open_yet");
  assert.equal(quizTiming({ opensUnix: now - 100, closesUnix: now + 1000 }, now), "closing_within_24h");
  assert.equal(quizTiming({ opensUnix: now - 100, closesUnix: now + 200_000 }, now), "open");
  assert.equal(quizTiming({ opensUnix: now - 100, closesUnix: null }, now), "open_no_close");
});

test("quiz timing summary counts every category", () => {
  assert.deepEqual(summarizeQuizTimings([
    { timing: "open" },
    { timing: "closing_within_24h" },
    { timing: "not_open_yet" },
    { timing: "open_no_close" },
    { timing: "closed_since_refresh" },
  ]), {
    total: 5,
    open: 1,
    closingWithin24Hours: 1,
    notOpenYet: 1,
    openWithoutClose: 1,
    closedSinceRefresh: 1,
  });
});
