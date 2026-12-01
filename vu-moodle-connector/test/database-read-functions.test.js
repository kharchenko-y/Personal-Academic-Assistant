import assert from "node:assert/strict";
import test from "node:test";
import { MoodleClient, READ_ONLY_FUNCTIONS } from "../src/moodle-client.js";

test("listDatabases uses only mod_data_get_databases_by_courses", async () => {
  let body;
  const client = new MoodleClient({
    baseUrl: "http://moodle.test",
    token: "secret-token",
    allowInsecure: true,
    cacheTtlMs: 0,
    fetchImpl: async (_url, init) => {
      body = init.body;
      return new Response(JSON.stringify({ databases: [], warnings: [] }), {
        headers: { "content-type": "application/json" },
      });
    },
  });

  await client.listDatabases([811, 1204]);
  assert.equal(READ_ONLY_FUNCTIONS.has("mod_data_get_databases_by_courses"), true);
  assert.equal(body.get("wsfunction"), "mod_data_get_databases_by_courses");
  assert.equal(body.get("courseids[0]"), "811");
  assert.equal(body.get("courseids[1]"), "1204");
  assert.equal(body.get("wstoken"), "secret-token");
});

test("getDatabaseFields uses only mod_data_get_fields and binds databaseid", async () => {
  let body;
  const client = new MoodleClient({
    baseUrl: "http://moodle.test",
    token: "secret-token",
    allowInsecure: true,
    cacheTtlMs: 0,
    fetchImpl: async (_url, init) => {
      body = init.body;
      return new Response(JSON.stringify({ fields: [], warnings: [] }), {
        headers: { "content-type": "application/json" },
      });
    },
  });

  await client.getDatabaseFields(44);
  assert.equal(READ_ONLY_FUNCTIONS.has("mod_data_get_fields"), true);
  assert.equal(body.get("wsfunction"), "mod_data_get_fields");
  assert.equal(body.get("databaseid"), "44");
  assert.equal(body.get("wstoken"), "secret-token");
});

test("Database authorization excludes view, entry content/search and all mutations", async () => {
  const client = new MoodleClient({
    baseUrl: "http://moodle.test",
    token: "secret-token",
    allowInsecure: true,
    fetchImpl: async () => assert.fail("blocked function must not reach network"),
  });

  for (const functionName of [
    "mod_data_view_database",
    "mod_data_get_data_access_information",
    "mod_data_get_entries",
    "mod_data_get_entry",
    "mod_data_search_entries",
    "mod_data_approve_entry",
    "mod_data_delete_entry",
    "mod_data_add_entry",
    "mod_data_update_entry",
    "mod_data_delete_saved_preset",
    "mod_data_get_mapping_information",
  ]) {
    assert.equal(READ_ONLY_FUNCTIONS.has(functionName), false, functionName);
    await assert.rejects(
      () => client.call(functionName, {}),
      (error) => error.code === "read_only_violation",
      functionName,
    );
  }
});
