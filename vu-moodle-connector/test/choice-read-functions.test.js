import assert from "node:assert/strict";
import test from "node:test";
import { MoodleClient, READ_ONLY_FUNCTIONS } from "../src/moodle-client.js";

test("listChoices uses only mod_choice_get_choices_by_courses", async () => {
  let body;
  const client = new MoodleClient({
    baseUrl: "http://moodle.test",
    token: "secret-token",
    allowInsecure: true,
    cacheTtlMs: 0,
    fetchImpl: async (_url, init) => {
      body = init.body;
      return new Response(JSON.stringify({ choices: [], warnings: [] }), {
        headers: { "content-type": "application/json" },
      });
    },
  });

  await client.listChoices([811, 1204]);
  assert.equal(READ_ONLY_FUNCTIONS.has("mod_choice_get_choices_by_courses"), true);
  assert.equal(body.get("wsfunction"), "mod_choice_get_choices_by_courses");
  assert.equal(body.get("courseids[0]"), "811");
  assert.equal(body.get("courseids[1]"), "1204");
  assert.equal(body.get("wstoken"), "secret-token");
});

test("getChoiceOptions uses only mod_choice_get_choice_options and binds choiceid", async () => {
  let body;
  const client = new MoodleClient({
    baseUrl: "http://moodle.test",
    token: "secret-token",
    allowInsecure: true,
    cacheTtlMs: 0,
    fetchImpl: async (_url, init) => {
      body = init.body;
      return new Response(JSON.stringify({ options: [], warnings: [] }), {
        headers: { "content-type": "application/json" },
      });
    },
  });

  await client.getChoiceOptions(44);
  assert.equal(READ_ONLY_FUNCTIONS.has("mod_choice_get_choice_options"), true);
  assert.equal(body.get("wsfunction"), "mod_choice_get_choice_options");
  assert.equal(body.get("choiceid"), "44");
  assert.equal(body.get("wstoken"), "secret-token");
});

test("Choice authorization excludes results, view and all response mutations", async () => {
  const client = new MoodleClient({
    baseUrl: "http://moodle.test",
    token: "secret-token",
    allowInsecure: true,
    fetchImpl: async () => assert.fail("blocked function must not reach network"),
  });

  for (const functionName of [
    "mod_choice_get_choice_results",
    "mod_choice_view_choice",
    "mod_choice_submit_choice_response",
    "mod_choice_delete_choice_responses",
  ]) {
    assert.equal(READ_ONLY_FUNCTIONS.has(functionName), false, functionName);
    await assert.rejects(
      () => client.call(functionName, {}),
      (error) => error.code === "read_only_violation",
      functionName,
    );
  }
});
