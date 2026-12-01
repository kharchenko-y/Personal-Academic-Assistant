import assert from "node:assert/strict";
import test from "node:test";
import { MoodleClient, READ_ONLY_FUNCTIONS } from "../src/moodle-client.js";

const CASES = [
  ["listResources", "mod_resource_get_resources_by_courses"],
  ["listPages", "mod_page_get_pages_by_courses"],
  ["listUrls", "mod_url_get_urls_by_courses"],
  ["listLabels", "mod_label_get_labels_by_courses"],
  ["listBooks", "mod_book_get_books_by_courses"],
];

for (const [method, functionName] of CASES) {
  test(`${method} uses only its audited read-only Moodle function`, async () => {
    let body;
    const client = new MoodleClient({
      baseUrl: "http://moodle.test",
      token: "secret-token",
      allowInsecure: true,
      cacheTtlMs: 0,
      fetchImpl: async (_url, init) => {
        body = init.body;
        return new Response(JSON.stringify({}), { headers: { "content-type": "application/json" } });
      },
    });

    await client[method]([7, 9]);
    assert.equal(READ_ONLY_FUNCTIONS.has(functionName), true);
    assert.equal(body.get("wsfunction"), functionName);
    assert.equal(body.get("courseids[0]"), "7");
    assert.equal(body.get("courseids[1]"), "9");
    assert.equal(body.get("wstoken"), "secret-token");
  });
}

test("forum reply function stays outside the strict connector allowlist", async () => {
  const client = new MoodleClient({
    baseUrl: "http://moodle.test",
    token: "secret-token",
    allowInsecure: true,
    fetchImpl: async () => assert.fail("blocked function must not reach network"),
  });

  assert.equal(READ_ONLY_FUNCTIONS.has("mod_forum_get_discussion_posts"), false);
  await assert.rejects(
    () => client.call("mod_forum_get_discussion_posts", { discussionid: 1 }),
    (error) => error.code === "read_only_violation",
  );
});
