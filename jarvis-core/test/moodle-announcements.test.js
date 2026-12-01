import assert from "node:assert/strict";
import test from "node:test";
import {
  createMoodleAnnouncementsAdapter,
  normalizeDiscussions,
} from "../src/adapters/moodle-announcements.js";

test("normalizes recent announcement discussions without retaining full HTML bodies", () => {
  const forum = { id: 7, courseId: 3, courseName: "Networks", name: "Announcements" };
  const longBody = `<p>${"Important &amp; updated ".repeat(80)}</p>`;
  const items = normalizeDiscussions(forum, {
    discussions: [{
      discussion: 42,
      name: "Exam update",
      subject: "Exam update",
      message: longBody,
      userfullname: "Teacher Name",
      created: 100,
      modified: 200,
      discussionurl: "https://emokymai.vu.lt/mod/forum/discuss.php?d=42",
    }],
  }, 10);

  assert.equal(items.length, 1);
  assert.equal(items[0].entityKey, "3:7:42");
  assert.equal(items[0].payload.title, "Exam update");
  assert.equal(items[0].payload.authorDisplay, "Teacher Name");
  assert.ok(items[0].payload.messagePreview.length <= 500);
  assert.equal(items[0].payload.messagePreview.includes("<p>"), false);
  assert.equal(typeof items[0].payload.messageHash, "string");
  assert.equal(JSON.stringify(items[0]).includes(longBody), false);
});

test("adapter reads only announcement-like forums and enforces bounded concurrency", async () => {
  const calls = [];
  let active = 0;
  let maxActive = 0;
  const adapter = createMoodleAnnouncementsAdapter({
    account: "emokymai.vu.lt",
    courses: [
      { id: 1, name: "A" },
      { id: 2, name: "B" },
    ],
    perForum: 5,
    concurrency: 2,
    client: {
      async listForums(courseIds) {
        assert.deepEqual(courseIds, [1, 2]);
        return [
          { id: 10, course: 1, type: "news", name: "Announcements" },
          { id: 20, course: 2, type: "general", name: "Course news" },
          { id: 30, course: 2, type: "general", name: "Student chat" },
          { id: 40, course: 999, type: "news", name: "Outside" },
        ];
      },
      async listDiscussions(forumId, perPage) {
        calls.push([forumId, perPage]);
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return { discussions: [{ discussion: forumId + 1, subject: `S${forumId}`, message: "Body" }] };
      },
    },
  });

  const result = await adapter.read();
  assert.equal(result.complete, true);
  assert.deepEqual(result.cursor.forum_ids, [10, 20]);
  assert.equal(result.cursor.per_forum_limit, 5);
  assert.equal(result.items.length, 2);
  assert.deepEqual(calls.sort((a, b) => a[0] - b[0]), [[10, 5], [20, 5]]);
  assert.ok(maxActive <= 2);
  assert.ok(maxActive >= 2);
});

test("zero verified courses produces a complete empty announcement scope without network", async () => {
  let calls = 0;
  const adapter = createMoodleAnnouncementsAdapter({
    account: "emokymai.vu.lt",
    courses: [],
    client: {
      async listForums() { calls += 1; return []; },
      async listDiscussions() { calls += 1; return { discussions: [] }; },
    },
  });
  const result = await adapter.read();
  assert.equal(result.complete, true);
  assert.equal(result.items.length, 0);
  assert.equal(calls, 0);
});

test("malformed forum and discussion responses fail closed", () => {
  assert.throws(() => normalizeDiscussions(
    { id: 1, courseId: 2, courseName: "C", name: "Announcements" },
    { discussions: [{ subject: "Missing id" }] },
  ), /valid id/);
  assert.throws(() => normalizeDiscussions(
    { id: 1, courseId: 2, courseName: "C", name: "Announcements" },
    {},
  ), /lacks discussions/);
});
