import assert from "node:assert/strict";
import test from "node:test";
import { MoodleClient, READ_ONLY_FUNCTIONS } from "../src/moodle-client.js";

test("listFeedbacks uses only mod_feedback_get_feedbacks_by_courses", async () => {
  let body;
  const client = new MoodleClient({
    baseUrl: "http://moodle.test",
    token: "secret-token",
    allowInsecure: true,
    cacheTtlMs: 0,
    fetchImpl: async (_url, init) => {
      body = init.body;
      return new Response(JSON.stringify({ feedbacks: [], warnings: [] }), {
        headers: { "content-type": "application/json" },
      });
    },
  });

  await client.listFeedbacks([811, 1204]);
  assert.equal(READ_ONLY_FUNCTIONS.has("mod_feedback_get_feedbacks_by_courses"), true);
  assert.equal(body.get("wsfunction"), "mod_feedback_get_feedbacks_by_courses");
  assert.equal(body.get("courseids[0]"), "811");
  assert.equal(body.get("courseids[1]"), "1204");
  assert.equal(body.get("wstoken"), "secret-token");
});

test("getFeedbackItems uses only mod_feedback_get_items and binds feedback/course ids", async () => {
  let body;
  const client = new MoodleClient({
    baseUrl: "http://moodle.test",
    token: "secret-token",
    allowInsecure: true,
    cacheTtlMs: 0,
    fetchImpl: async (_url, init) => {
      body = init.body;
      return new Response(JSON.stringify({ items: [], warnings: [] }), {
        headers: { "content-type": "application/json" },
      });
    },
  });

  await client.getFeedbackItems(44, 1204);
  assert.equal(READ_ONLY_FUNCTIONS.has("mod_feedback_get_items"), true);
  assert.equal(body.get("wsfunction"), "mod_feedback_get_items");
  assert.equal(body.get("feedbackid"), "44");
  assert.equal(body.get("courseid"), "1204");
  assert.equal(body.get("wstoken"), "secret-token");
});

test("Feedback authorization excludes view, submission, response, report and analysis surfaces", async () => {
  const client = new MoodleClient({
    baseUrl: "http://moodle.test",
    token: "secret-token",
    allowInsecure: true,
    fetchImpl: async () => assert.fail("blocked function must not reach network"),
  });

  for (const functionName of [
    "mod_feedback_view_feedback",
    "mod_feedback_launch_feedback",
    "mod_feedback_process_page",
    "mod_feedback_get_current_completed_tmp",
    "mod_feedback_get_page_items",
    "mod_feedback_get_analysis",
    "mod_feedback_get_unfinished_responses",
    "mod_feedback_get_finished_responses",
    "mod_feedback_get_non_respondents",
    "mod_feedback_get_responses_analysis",
    "mod_feedback_get_last_completed",
    "mod_feedback_questions_reorder",
  ]) {
    assert.equal(READ_ONLY_FUNCTIONS.has(functionName), false, functionName);
    await assert.rejects(
      () => client.call(functionName, {}),
      (error) => error.code === "read_only_violation",
      functionName,
    );
  }
});
