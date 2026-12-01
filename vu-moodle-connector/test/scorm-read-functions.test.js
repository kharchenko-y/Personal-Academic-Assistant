import assert from "node:assert/strict";
import test from "node:test";
import { MoodleClient, READ_ONLY_FUNCTIONS } from "../src/moodle-client.js";

test("listScorms uses only mod_scorm_get_scorms_by_courses", async () => {
  let body;
  const client = new MoodleClient({
    baseUrl: "http://moodle.test",
    token: "secret-token",
    allowInsecure: true,
    cacheTtlMs: 0,
    fetchImpl: async (_url, init) => {
      body = init.body;
      return new Response(JSON.stringify({ scorms: [], warnings: [] }), {
        headers: { "content-type": "application/json" },
      });
    },
  });

  await client.listScorms([811, 1204]);
  assert.equal(READ_ONLY_FUNCTIONS.has("mod_scorm_get_scorms_by_courses"), true);
  assert.equal(body.get("wsfunction"), "mod_scorm_get_scorms_by_courses");
  assert.equal(body.get("courseids[0]"), "811");
  assert.equal(body.get("courseids[1]"), "1204");
  assert.equal(body.get("wstoken"), "secret-token");
});

test("getScormScoes uses only mod_scorm_get_scorm_scoes and binds scormid", async () => {
  let body;
  const client = new MoodleClient({
    baseUrl: "http://moodle.test",
    token: "secret-token",
    allowInsecure: true,
    cacheTtlMs: 0,
    fetchImpl: async (_url, init) => {
      body = init.body;
      return new Response(JSON.stringify({ scoes: [], warnings: [] }), {
        headers: { "content-type": "application/json" },
      });
    },
  });

  await client.getScormScoes(44);
  assert.equal(READ_ONLY_FUNCTIONS.has("mod_scorm_get_scorm_scoes"), true);
  assert.equal(body.get("wsfunction"), "mod_scorm_get_scorm_scoes");
  assert.equal(body.get("scormid"), "44");
  assert.equal(body.get("wstoken"), "secret-token");
});

test("SCORM authorization does not broaden into user tracking calls", async () => {
  const client = new MoodleClient({
    baseUrl: "http://moodle.test",
    token: "secret-token",
    allowInsecure: true,
    fetchImpl: async () => assert.fail("blocked function must not reach network"),
  });

  for (const functionName of [
    "mod_scorm_get_scorm_attempt_count",
    "mod_scorm_get_scorm_user_data",
    "mod_scorm_get_scorm_sco_tracks",
  ]) {
    assert.equal(READ_ONLY_FUNCTIONS.has(functionName), false, functionName);
    await assert.rejects(
      () => client.call(functionName, {}),
      (error) => error.code === "read_only_violation",
      functionName,
    );
  }
});
