import assert from "node:assert/strict";
import test from "node:test";
import { normalizeActivityCompletion } from "../src/server.js";

test("normalizes Moodle-recorded completion states and summary", () => {
  const payload = { statuses: [
    { cmid: 10, modname: "resource", instance: 1, state: 1, tracking: 1, hascompletion: true,
      timecompleted: 100, isoverallcomplete: true },
    { cmid: 11, modname: "quiz", instance: 2, state: 2, tracking: 2, hascompletion: true,
      isautomatic: true, details: [{ rulename: "grade", rulevalue: { status: 1, description: "Passing grade" } }] },
    { cmid: 12, modname: "assign", instance: 3, state: 0, tracking: 2, hascompletion: true },
  ] };
  const result = normalizeActivityCompletion(payload, { courseId: 7 });
  assert.deepEqual(result.summary, { tracked: 3, complete: 2, incomplete: 1, passed: 1, failed: 0 });
  assert.equal(result.activities[1].state, "complete_pass");
  assert.equal(result.activities[1].tracking, "automatic");
  assert.deepEqual(result.activities[1].details[0], { rule: "grade", met: true, description: "Passing grade" });
  assert.match(result.note, /Moodle's recorded state/);
});

test("excludes invisible and untracked activities by default", () => {
  const payload = { statuses: [
    { cmid: 1, state: 1, tracking: 1, uservisible: false },
    { cmid: 2, state: 0, tracking: 0, hascompletion: false },
    { cmid: 3, state: 3, tracking: 2, hascompletion: true, overrideby: 99 },
  ] };
  const result = normalizeActivityCompletion(payload);
  assert.equal(result.activities.length, 1);
  assert.equal(result.activities[0].state, "complete_fail");
  assert.equal(result.activities[0].overridden, true);
  assert.equal(Object.hasOwn(result.activities[0], "override_by"), false);
});

test("can include untracked activities without counting them as tracked", () => {
  const payload = { statuses: [{ cmid: 2, state: 0, tracking: 0, hascompletion: false }] };
  const result = normalizeActivityCompletion(payload, { includeUntracked: true });
  assert.equal(result.activities.length, 1);
  assert.equal(result.activities[0].tracking, "none");
  assert.equal(result.summary.tracked, 0);
});
