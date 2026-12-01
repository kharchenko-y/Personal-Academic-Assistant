import assert from "node:assert/strict";
import test from "node:test";
import {
  createMoodleSubmissionStatesAdapter,
  normalizeSubmissionState,
} from "../src/adapters/moodle-submission-states.js";

test("normalizes provider-recorded submission state from Moodle lastattempt without retaining plugin bodies", () => {
  const item = normalizeSubmissionState({
    id: 42,
    courseId: 7,
    courseName: "Networks",
    name: "Lab 1",
  }, {
    lastattempt: {
      submission: {
        id: 100,
        status: "submitted",
        attemptnumber: 2,
        timecreated: 1000,
        timemodified: 2000,
        plugins: [{ type: "file", files: [{ filename: "secret.txt" }] }],
      },
      submissionsenabled: true,
      locked: false,
      graded: true,
      gradingstatus: "graded",
      canedit: false,
      caneditowner: false,
      cansubmit: false,
      extensionduedate: 3000,
      submissiondata: "must-not-be-retained",
    },
    feedback: {
      gradefordisplay: "9.0",
      gradeddate: 2500,
      feedbackdata: "must-not-be-retained",
    },
    warnings: [{ warningcode: "example", message: "detail" }],
  });

  assert.deepEqual(item.payload, {
    assignmentId: 42,
    courseId: 7,
    courseName: "Networks",
    assignmentName: "Lab 1",
    submissionKind: "individual",
    providerStatus: "submitted",
    completionState: "graded",
    attemptNumber: 2,
    createdUnix: 1000,
    modifiedUnix: 2000,
    submissionsEnabled: true,
    locked: false,
    graded: true,
    gradingStatus: "graded",
    canEdit: false,
    canEditOwner: false,
    canSubmit: false,
    extensionDueUnix: 3000,
    gradeDisplay: "9.0",
    gradedUnix: 2500,
    warningCodes: ["example"],
  });
  assert.equal(item.evidence.responseSection, "lastattempt");
  assert.equal(JSON.stringify(item).includes("secret.txt"), false);
  assert.equal(JSON.stringify(item).includes("must-not-be-retained"), false);
});

test("preserves Moodle submission lifecycle states conservatively", () => {
  for (const [providerStatus, expected] of [
    ["new", "not_submitted"],
    ["draft", "draft"],
    ["reopened", "reopened"],
    ["submitted", "submitted"],
    [null, "unknown"],
  ]) {
    const item = normalizeSubmissionState({ id: 1, courseId: 2, courseName: "C", name: "A" }, {
      lastattempt: { submission: providerStatus ? { status: providerStatus } : null, graded: false },
    });
    assert.equal(item.payload.completionState, expected);
  }
});

test("graded status is represented separately from raw submission status", () => {
  const item = normalizeSubmissionState({ id: 1, courseId: 2, courseName: "C", name: "A" }, {
    lastattempt: { submission: { status: "submitted" }, graded: true, gradingstatus: "graded" },
  });
  assert.equal(item.payload.providerStatus, "submitted");
  assert.equal(item.payload.completionState, "graded");
});

test("missing graded flag remains unknown instead of becoming false", () => {
  const item = normalizeSubmissionState({ id: 1, courseId: 2, courseName: "C", name: "A" }, {
    lastattempt: {},
  });
  assert.equal(item.payload.graded, null);
  assert.equal(item.payload.completionState, "unknown");
});

test("unrecognized Moodle submission response fails closed", () => {
  assert.throws(
    () => normalizeSubmissionState({ id: 1, courseId: 2, courseName: "C", name: "A" }, { status: {} }),
    /lacks lastattempt/,
  );
});

test("adapter skips assignments that explicitly require no submission", async () => {
  const calls = [];
  const adapter = createMoodleSubmissionStatesAdapter({
    account: "moodle.example.test",
    assignments: [
      { id: 1, courseId: 10, courseName: "A", name: "Submit me", noSubmissions: false },
      { id: 2, courseId: 10, courseName: "A", name: "Offline", noSubmissions: true },
    ],
    client: {
      async getAssignmentStatus(id) {
        calls.push(id);
        return { lastattempt: { submission: { status: "new" }, graded: false } };
      },
    },
  });
  const result = await adapter.read();
  assert.deepEqual(calls, [1]);
  assert.equal(result.complete, true);
  assert.deepEqual(result.cursor.assignment_ids, [1]);
  assert.equal(result.items.length, 1);
});

test("adapter enforces bounded concurrency", async () => {
  let active = 0;
  let maxActive = 0;
  const assignments = Array.from({ length: 9 }, (_, index) => ({
    id: index + 1,
    courseId: 1,
    courseName: "C",
    name: `A${index + 1}`,
    noSubmissions: false,
  }));
  const adapter = createMoodleSubmissionStatesAdapter({
    account: "moodle.example.test",
    assignments,
    concurrency: 3,
    client: {
      async getAssignmentStatus() {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return { lastattempt: { submission: { status: "new" }, graded: false } };
      },
    },
  });
  const result = await adapter.read();
  assert.equal(result.items.length, 9);
  assert.ok(maxActive <= 3);
  assert.ok(maxActive >= 2);
});

test("adapter refuses an unexpectedly large submission-status scope", () => {
  const assignments = Array.from({ length: 201 }, (_, index) => ({ id: index + 1 }));
  assert.throws(() => createMoodleSubmissionStatesAdapter({
    account: "moodle.example.test",
    assignments,
    client: { getAssignmentStatus() {} },
  }), RangeError);
});

test("adapter accepts a real-sized course load above the former 50-assignment cap", async () => {
  // Regression: 51 assignments (2026-11-12) failed every scheduled refresh.
  for (const length of [51, 200]) {
    let calls = 0;
    const adapter = createMoodleSubmissionStatesAdapter({
      account: "moodle.example.test",
      assignments: Array.from({ length }, (_, index) => ({ id: index + 1 })),
      client: { async getAssignmentStatus() { calls += 1; return { lastattempt: { submission: { status: "new" }, graded: false } }; } },
      now: () => 1_800_000_000_000,
    });
    const result = await adapter.read();
    assert.equal(result.items.length, length);
    assert.equal(calls, length, "exactly one status read per assignment");
  }
});

test("assignments without submissions do not count toward the cap", () => {
  const assignments = [
    ...Array.from({ length: 200 }, (_, index) => ({ id: index + 1 })),
    ...Array.from({ length: 30 }, (_, index) => ({ id: 1_000 + index, noSubmissions: true })),
  ];
  assert.doesNotThrow(() => createMoodleSubmissionStatesAdapter({
    account: "moodle.example.test",
    assignments,
    client: { getAssignmentStatus() {} },
  }));
});
