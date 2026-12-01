import assert from "node:assert/strict";
import test from "node:test";
import { createMoodleAssignmentsAdapter, MoodleAssignmentError } from "../src/adapters/moodle-assignments.js";

test("assignment scope uses verified local courses and includes only non-cutoff-closed assignments", async () => {
  const nowMs = 2_000_000 * 1000;
  let requestedCourseIds;
  let courseReads = 0;
  const client = {
    async listCourses() {
      courseReads += 1;
      throw new Error("assignment refresh must not reread courses");
    },
    async listAssignments(courseIds) {
      requestedCourseIds = courseIds;
      return {
        courses: [
          {
            id: 10,
            fullname: "Provider Networks Name",
            assignments: [
              {
                id: 101,
                cmid: 1001,
                name: "Future lab",
                intro: "<p>Build &amp; submit</p>",
                allowsubmissionsfromdate: 1_990_000,
                duedate: 2_050_000,
                cutoffdate: 2_060_000,
                timemodified: 1_995_000,
                nosubmissions: 0,
                introattachments: [{
                  filename: "brief.pdf",
                  fileurl: "https://emokymai.vu.lt/webservice/pluginfile.php/1/brief.pdf?wstoken=secret&session=hidden",
                  mimetype: "application/pdf",
                  filesize: 1234,
                }],
              },
              {
                id: 102,
                name: "Overdue but open",
                intro: "Still accepted",
                duedate: 1_990_000,
                cutoffdate: 0,
              },
              {
                id: 103,
                name: "Closed",
                intro: "Too late",
                duedate: 1_980_000,
                cutoffdate: 1_999_999,
              },
            ],
          },
          {
            id: 20,
            fullname: "Unexpected old provider course",
            assignments: [{ id: 201, name: "Old task", cutoffdate: 0 }],
          },
        ],
      };
    },
  };

  const adapter = createMoodleAssignmentsAdapter({
    client,
    account: "emokymai.vu.lt",
    courses: [
      { id: 10, name: "Networks", endUnix: 2_100_000 },
      { id: 20, name: "Old Course", endUnix: 1_900_000 },
    ],
    now: () => nowMs,
  });
  const result = await adapter.read();

  assert.equal(courseReads, 0);
  assert.deepEqual(requestedCourseIds, [10]);
  assert.equal(result.complete, true);
  assert.deepEqual(result.cursor.active_course_ids, [10]);
  assert.deepEqual(result.items.map((item) => item.entityKey), ["101", "102"]);

  const future = result.items[0];
  assert.equal(future.entityType, "academic_assignment");
  assert.equal(future.payload.courseId, 10);
  assert.equal(future.payload.courseName, "Networks");
  assert.equal(future.payload.instructionsPreview, "Build & submit");
  assert.equal(future.payload.instructionsHash.length, 64);
  assert.equal(future.payload.attachments[0].fileUrl.includes("secret"), false);
  assert.equal(future.payload.attachments[0].fileUrl.includes("hidden"), false);
  assert.equal(future.evidence.moodleFunction, "mod_assign_get_assignments");
});

test("assignment adapter returns a complete empty scope for zero verified active courses without provider calls", async () => {
  let assignmentCalls = 0;
  const adapter = createMoodleAssignmentsAdapter({
    account: "emokymai.vu.lt",
    courses: [{ id: 1, name: "Ended", endUnix: 1_000_000 }],
    now: () => 2_000_000 * 1000,
    client: {
      async listAssignments() { assignmentCalls += 1; return { courses: [] }; },
    },
  });

  const result = await adapter.read();
  assert.equal(result.complete, true);
  assert.deepEqual(result.items, []);
  assert.equal(assignmentCalls, 0);
});

test("malformed assignment provider response fails closed instead of becoming verified empty", async () => {
  const adapter = createMoodleAssignmentsAdapter({
    account: "emokymai.vu.lt",
    courses: [{ id: 10, name: "Networks", endUnix: null }],
    client: {
      async listAssignments() { return { unexpected: [] }; },
    },
  });

  await assert.rejects(adapter.read(), (error) => {
    assert.equal(error instanceof MoodleAssignmentError, true);
    assert.equal(error.code, "invalid_assignment_provider_shape");
    return true;
  });
});
