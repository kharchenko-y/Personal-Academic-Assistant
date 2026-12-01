import assert from "node:assert/strict";
import test from "node:test";
import { deriveCourseUpdateFact, summarizeCourseUpdates } from "../src/academic/course-updates.js";

const nowUnix = Math.floor(Date.parse("2026-09-04T00:00:00Z") / 1000);

test("untimed provider update keeps its query interval instead of inventing a timestamp", () => {
  const fact = deriveCourseUpdateFact({
    payload: {
      updateKey: "u1",
      courseId: 7,
      name: "contentfiles",
      changedAtUnix: null,
      firstSeenUnix: nowUnix,
    },
    evidence: {
      querySinceUnix: nowUnix - 7 * 86_400,
      checkedAtUnix: nowUnix,
    },
  });

  assert.equal(fact.changedAtUnix, null);
  assert.equal(fact.timingPrecision, "query_interval");
  assert.equal(fact.observedSinceUnix, nowUnix - 7 * 86_400);
  assert.equal(fact.observedUntilUnix, nowUnix);
});

test("only exact provider timestamps count toward within-24h and within-7d summaries", () => {
  const updates = [
    { courseId: 1, name: "configuration", changedAtUnix: nowUnix - 3_600 },
    { courseId: 1, name: "contentfiles", changedAtUnix: null, firstSeenUnix: nowUnix },
    { courseId: 2, name: "configuration", changedAtUnix: nowUnix - 3 * 86_400 },
    { courseId: 2, name: "old", changedAtUnix: nowUnix - 8 * 86_400 },
    { courseId: 3, name: "future", changedAtUnix: nowUnix + 60 },
  ];
  const coverageGaps = [
    { courseId: 1, warningCode: "missingcallback" },
    { courseId: 2, warningCode: "missingcallback" },
  ];

  const summary = summarizeCourseUpdates({ updates, coverageGaps, nowUnix });

  assert.equal(summary.total, 5);
  assert.equal(summary.coursesWithUpdates, 3);
  assert.equal(summary.providerTimed, 4);
  assert.equal(summary.untimedSignals, 1);
  assert.equal(summary.within24Hours, 1);
  assert.equal(summary.within7Days, 2);
  assert.equal(summary.coverageGaps, 2);
  assert.equal(summary.coursesWithCoverageGaps, 2);
  assert.deepEqual(summary.updateKinds[0], {
    name: "configuration",
    total: 2,
    providerTimed: 2,
    untimedSignals: 0,
    courses: 2,
  });
});
