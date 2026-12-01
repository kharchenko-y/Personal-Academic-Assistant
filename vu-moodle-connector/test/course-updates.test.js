import assert from "node:assert/strict";
import test from "node:test";
import { normalizeCourseUpdates } from "../src/server.js";

test("flattens and chronologically orders course changes", () => {
  const payload = { instances: [
    { contextlevel: "module", id: 42, updates: [{ name: "configuration", timeupdated: 200, itemids: [9, "10"] }] },
    { contextlevel: "course", id: 7, updates: [{ name: "configuration", timeupdated: 100 }] },
  ], warnings: [] };
  const result = normalizeCourseUpdates(payload, { courseId: 7, sinceUnix: 50, checkedAt: 250 });
  assert.equal(result.course_id, 7);
  assert.equal(result.change_count, 2);
  assert.equal(result.changes[0].context_level, "course");
  assert.deepEqual(result.changes[1].item_ids, [9, 10]);
  assert.equal(result.next_since_unix, 250);
});

test("preserves an exact next checkpoint when there are no changes", () => {
  const result = normalizeCourseUpdates({}, { courseId: 3, sinceUnix: 100, checkedAt: 150 });
  assert.equal(result.change_count, 0);
  assert.deepEqual(result.changes, []);
  assert.deepEqual(result.checked_at, { unix: 150, iso: "1970-01-01T00:02:30.000Z" });
  assert.equal(result.next_since_unix, 150);
});

test("drops malformed item identifiers instead of guessing", () => {
  const payload = { instances: [{ updates: [{ name: "items", timeupdated: "bad", itemids: [1, "bad", 2.5, null] }] }] };
  const change = normalizeCourseUpdates(payload, { checkedAt: 10 }).changes[0];
  assert.equal(change.changed_at, null);
  assert.equal(change.changed_at_unix, null);
  assert.deepEqual(change.item_ids, [1]);
});
