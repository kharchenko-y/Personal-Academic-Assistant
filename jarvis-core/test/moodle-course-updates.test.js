import assert from "node:assert/strict";
import test from "node:test";
import {
  createMoodleCourseUpdatesAdapter,
  normalizeCourseUpdateResponse,
} from "../src/adapters/moodle-course-updates.js";

const nowUnix = 2_000_000_000;
const nowMs = nowUnix * 1000;

test("first rolling refresh backfills seven days and normalizes provider deltas", async () => {
  const calls = [];
  const adapter = createMoodleCourseUpdatesAdapter({
    account: "emokymai.vu.lt",
    courses: [{ id: 7, name: "Networks" }],
    now: () => nowMs,
    client: {
      async getCourseUpdates(courseId, sinceUnix) {
        calls.push({ courseId, sinceUnix });
        return {
          instances: [{
            contextlevel: "module",
            id: 42,
            updates: [{ name: "configuration", timeupdated: nowUnix - 100, itemids: [10, 9, "10"] }],
          }],
          warnings: [],
        };
      },
    },
  });

  const result = await adapter.read();
  assert.equal(result.complete, true);
  assert.deepEqual(calls, [{ courseId: 7, sinceUnix: nowUnix - 7 * 86_400 }]);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].payload.courseId, 7);
  assert.equal(result.items[0].payload.name, "configuration");
  assert.deepEqual(result.items[0].payload.itemIds, [9, 10]);
  assert.equal(result.cursor.course_since["7"], nowUnix);
});

test("later refresh merges retained changes, deduplicates overlap, and expires old items", async () => {
  const existing = normalizeCourseUpdateResponse({
    course: { id: 7, name: "Networks" },
    sinceUnix: nowUnix - 200,
    checkedAtUnix: nowUnix - 100,
    payload: {
      instances: [{ contextlevel: "course", id: 7, updates: [{ name: "configuration", timeupdated: nowUnix - 50 }] }],
      warnings: [],
    },
  })[0];
  const expired = {
    entityType: "academic_course_update",
    entityKey: "expired",
    payload: {
      updateKey: "expired",
      courseId: 7,
      courseName: "Networks",
      name: "old",
      changedAtUnix: nowUnix - 8 * 86_400,
      firstSeenUnix: nowUnix - 8 * 86_400,
    },
    evidence: {},
  };

  const adapter = createMoodleCourseUpdatesAdapter({
    account: "emokymai.vu.lt",
    courses: [{ id: 7, name: "Networks" }],
    retainedEntities: [existing, expired],
    now: () => nowMs,
    client: {
      async getCourseUpdates(courseId, sinceUnix) {
        assert.equal(courseId, 7);
        assert.equal(sinceUnix, nowUnix - 100);
        return {
          instances: [{
            contextlevel: "course",
            id: 7,
            updates: [
              { name: "configuration", timeupdated: nowUnix - 50 },
              { name: "items", timeupdated: nowUnix - 10, itemids: [1] },
            ],
          }],
          warnings: [],
        };
      },
    },
  });

  const result = await adapter.read({ checkpoint: { course_since: { 7: nowUnix - 100 } } });
  assert.equal(result.items.length, 2);
  assert.equal(result.items.filter((item) => item.payload.name === "configuration").length, 1);
  assert.equal(result.items.some((item) => item.entityKey === "expired"), false);
  assert.equal(result.items[0].payload.name, "items");
});

test("course-update refresh is bounded", async () => {
  let active = 0;
  let maxActive = 0;
  const courses = Array.from({ length: 7 }, (_, index) => ({ id: index + 1, name: `C${index + 1}` }));
  const adapter = createMoodleCourseUpdatesAdapter({
    account: "emokymai.vu.lt",
    courses,
    concurrency: 2,
    now: () => nowMs,
    client: {
      async getCourseUpdates() {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return { instances: [], warnings: [] };
      },
    },
  });
  const result = await adapter.read();
  assert.equal(result.items.length, 0);
  assert.ok(maxActive <= 2);
  assert.ok(maxActive >= 2);
});

test("Moodle missingcallback warnings become explicit coverage gaps", () => {
  const result = normalizeCourseUpdateResponse({
    course: { id: 7, name: "Networks" },
    sinceUnix: nowUnix - 100,
    checkedAtUnix: nowUnix,
    payload: {
      instances: [{
        contextlevel: "module",
        id: 42,
        updates: [{ name: "configuration", timeupdated: nowUnix - 5 }],
      }],
      warnings: [{
        item: "module",
        itemid: 99,
        warningcode: "missingcallback",
        message: "This module does not implement the check_updates_since callback: module",
      }],
    },
  });

  assert.equal(result.length, 2);
  const update = result.find((item) => item.entityType === "academic_course_update");
  const gap = result.find((item) => item.entityType === "academic_course_update_gap");
  assert.ok(update);
  assert.ok(gap);
  assert.equal(gap.payload.courseId, 7);
  assert.equal(gap.payload.courseModuleId, 99);
  assert.equal(gap.payload.warningCode, "missingcallback");
  assert.equal(gap.payload.message.includes("check_updates_since"), true);
});

test("unexpected provider warnings remain fail-closed with a safe error code", () => {
  assert.throws(() => normalizeCourseUpdateResponse({
    course: { id: 1, name: "C" },
    sinceUnix: 1,
    checkedAtUnix: 2,
    payload: { instances: [], warnings: [{ warningcode: "nonuservisible", itemid: 10 }] },
  }), (error) => {
    assert.equal(error.code, "course_update_provider_warning");
    return true;
  });
});

test("malformed course-update shapes and future checkpoints fail closed with diagnostic codes", async () => {
  assert.throws(() => normalizeCourseUpdateResponse({
    course: { id: 1, name: "C" },
    sinceUnix: 1,
    checkedAtUnix: 2,
    payload: { instances: {} },
  }), (error) => {
    assert.equal(error.code, "invalid_provider_shape");
    return true;
  });

  const adapter = createMoodleCourseUpdatesAdapter({
    account: "emokymai.vu.lt",
    courses: [{ id: 1, name: "C" }],
    now: () => nowMs,
    client: { async getCourseUpdates() { return { instances: [], warnings: [] }; } },
  });
  await assert.rejects(
    adapter.read({ checkpoint: { course_since: { 1: nowUnix + 1 } } }),
    (error) => {
      assert.equal(error.code, "invalid_course_update_checkpoint");
      return true;
    },
  );
});

test("zero verified courses produces a complete empty rolling scope without network", async () => {
  let calls = 0;
  const adapter = createMoodleCourseUpdatesAdapter({
    account: "emokymai.vu.lt",
    courses: [],
    now: () => nowMs,
    client: {
      async getCourseUpdates() {
        calls += 1;
        return { instances: [], warnings: [] };
      },
    },
  });
  const result = await adapter.read();
  assert.equal(result.complete, true);
  assert.equal(result.items.length, 0);
  assert.equal(calls, 0);
});
