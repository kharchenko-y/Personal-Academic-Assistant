import assert from "node:assert/strict";
import test from "node:test";
import { READ_ONLY_FUNCTIONS } from "../src/moodle-client.js";
import { summarizeCapabilities } from "../src/server.js";

test("reports complete readiness when every read-only function is advertised", () => {
  const report = summarizeCapabilities({ functions: [...READ_ONLY_FUNCTIONS].map((name) => ({ name })) });
  assert.equal(report.status, "ready");
  assert.equal(report.required_function_count, READ_ONLY_FUNCTIONS.size);
  assert.equal(report.supported_functions.length, READ_ONLY_FUNCTIONS.size);
  assert.deepEqual(report.unavailable_functions, []);
  assert.equal(report.capabilities.study_brief.status, "available");
  assert.equal(report.capabilities.grades.status, "available");
  assert.equal(report.capabilities.course_updates.status, "available");
  assert.equal(report.capabilities.activity_completion.status, "available");
});

test("maps missing Moodle functions to affected connector capabilities", () => {
  const advertised = [...READ_ONLY_FUNCTIONS].filter((name) => name !== "mod_quiz_get_quizzes_by_courses");
  const report = summarizeCapabilities({ functions: advertised });
  assert.equal(report.status, "partial");
  assert.deepEqual(report.unavailable_functions, ["mod_quiz_get_quizzes_by_courses"]);
  assert.equal(report.capabilities.quizzes.status, "unavailable");
  assert.equal(report.capabilities.study_brief.status, "unavailable");
  assert.equal(report.capabilities.assignments.status, "available");
});

test("does not claim functions are unavailable when Moodle omits the advertised list", () => {
  const report = summarizeCapabilities({ sitename: "VU Moodle" });
  assert.equal(report.status, "unknown");
  assert.equal(report.advertised_function_list, false);
  assert.deepEqual(report.unavailable_functions, []);
  assert.equal(report.capabilities.quizzes.status, "unknown");
  assert.match(report.note, /must be confirmed by read-only calls/);
});
