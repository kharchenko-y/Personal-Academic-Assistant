import assert from "node:assert/strict";
import test from "node:test";
import { MoodleClient, MoodleError } from "../src/moodle-client.js";

const CASES = [
  ["listResources", "mod_resource_get_resources_by_courses", "resources"],
  ["listPages", "mod_page_get_pages_by_courses", "pages"],
  ["listUrls", "mod_url_get_urls_by_courses", "urls"],
  ["listLabels", "mod_label_get_labels_by_courses", "labels"],
  ["listBooks", "mod_book_get_books_by_courses", "books"],
];

for (const [method, functionName, responseKey] of CASES) {
  test(`${method} uses exactly the audited read-only Moodle function`, async () => {
    let captured;
    const client = fakeClient(async (_url, init) => {
      captured = init.body;
      return json({ [responseKey]: [], warnings: [] });
    });

    const result = await client[method]([7, 9]);
    assert.deepEqual(result, { [responseKey]: [], warnings: [] });
    assert.equal(captured.get("wsfunction"), functionName);
    assert.equal(captured.get("courseids[0]"), "7");
    assert.equal(captured.get("courseids[1]"), "9");
    assert.equal(captured.has("userid"), false);
  });
}

test("forum reply function remains blocked despite Moodle declaring it read", async () => {
  const client = fakeClient(async () => assert.fail("provider must not be called"));
  await assert.rejects(
    () => client.call("mod_forum_get_discussion_posts", { discussionid: 123 }),
    (error) => error instanceof MoodleError && error.code === "read_only_violation",
  );
});

test("calendar alternatives remain blocked until their implementation audit completes", async () => {
  const client = fakeClient(async () => assert.fail("provider must not be called"));
  for (const functionName of [
    "core_calendar_get_action_events_by_timesort",
    "core_calendar_get_calendar_upcoming_view",
  ]) {
    await assert.rejects(
      () => client.call(functionName),
      (error) => error instanceof MoodleError && error.code === "read_only_violation",
    );
  }
});

function fakeClient(fetchImpl) {
  return new MoodleClient({
    baseUrl: "http://moodle.test",
    token: "secret-token",
    allowInsecure: true,
    fetchImpl,
  });
}

function json(value) {
  return new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
}
