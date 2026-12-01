import assert from "node:assert/strict";
import test from "node:test";
import { READ_ONLY_FUNCTIONS } from "../../vu-moodle-connector/src/moodle-client.js";
import { createMoodleCapabilitiesAdapter } from "../src/adapters/moodle-capabilities.js";

test("capability snapshot records only technical source readiness", async () => {
  const adapter = createMoodleCapabilitiesAdapter({
    account: "moodle.example.test",
    now: () => 2_000_000_000_000,
    client: {
      async getSiteInfo() {
        return {
          siteurl: "https://moodle.example.test",
          release: "5.2.2",
          lang: "en",
          userid: 123,
          fullname: "Private Student Name",
          functions: [...READ_ONLY_FUNCTIONS].map((name) => ({ name })),
        };
      },
    },
  });

  const result = await adapter.read();
  assert.equal(result.complete, true);
  assert.deepEqual(result.cursor, { observed_unix: 2_000_000_000 });
  assert.equal(result.items.length, 1);
  const item = result.items[0];
  assert.equal(item.entityType, "source_capability_snapshot");
  assert.equal(item.entityKey, "moodle.example.test");
  assert.equal(item.payload.status, "ready");
  assert.equal(item.payload.advertisedFunctionList, true);
  assert.equal(item.payload.requiredFunctionCount, READ_ONLY_FUNCTIONS.size);
  assert.deepEqual(item.payload.unavailableFunctions, []);
  assert.equal(item.payload.capabilities.quizzes.status, "available");
  assert.equal(item.payload.capabilities.upcoming.status, "available");
  assert.equal(JSON.stringify(item).includes("Private Student Name"), false);
  assert.equal(JSON.stringify(item).includes("123"), false);
});

test("missing advertised functions produce partial capability state", async () => {
  const functions = [...READ_ONLY_FUNCTIONS]
    .filter((name) => name !== "mod_quiz_get_quizzes_by_courses" && name !== "core_calendar_get_calendar_upcoming")
    .map((name) => ({ name }));
  const adapter = createMoodleCapabilitiesAdapter({
    account: "moodle.example.test",
    client: { async getSiteInfo() { return { functions }; } },
  });
  const result = await adapter.read();
  const payload = result.items[0].payload;
  assert.equal(payload.status, "partial");
  assert.deepEqual(payload.unavailableFunctions.sort(), [
    "core_calendar_get_calendar_upcoming",
    "mod_quiz_get_quizzes_by_courses",
  ]);
  assert.equal(payload.capabilities.quizzes.status, "unavailable");
  assert.equal(payload.capabilities.upcoming.status, "unavailable");
  assert.equal(payload.capabilities.study_brief.status, "unavailable");
  assert.equal(payload.capabilities.assignments.status, "available");
});

test("omitted advertised function list remains unknown instead of unavailable", async () => {
  const adapter = createMoodleCapabilitiesAdapter({
    account: "moodle.example.test",
    client: { async getSiteInfo() { return { release: "5.x" }; } },
  });
  const result = await adapter.read();
  const payload = result.items[0].payload;
  assert.equal(payload.status, "unknown");
  assert.equal(payload.advertisedFunctionList, false);
  assert.deepEqual(payload.supportedFunctions, []);
  assert.deepEqual(payload.unavailableFunctions, []);
  assert.equal(payload.capabilities.quizzes.status, "unknown");
});
