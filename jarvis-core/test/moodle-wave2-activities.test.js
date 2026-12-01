import assert from "node:assert/strict";
import test from "node:test";
import { createMoodleWave2ActivityAdapter } from "../src/adapters/moodle-wave2-activities.js";

const ACCOUNT = "emokymai.vu.lt";
const COURSES = [{ id: 1204, name: "Creation" }];
const NOW = () => Date.parse("2026-09-04T14:00:00Z");

async function read(surfaceId, client) {
  return createMoodleWave2ActivityAdapter({ client, account: ACCOUNT, courses: COURSES, surfaceId, now: NOW }).read();
}

test("H5P discovery stores bounded course context without attempt/result data", async () => {
  const result = await read("h5p_activities", {
    async listH5pActivities(ids) {
      assert.deepEqual(ids, [1204]);
      return {
        h5pactivities: [{ id: 7, course: 1204, coursemodule: 70, name: "Interactive intro", intro: "<p>Hello <b>world</b></p>", timemodified: 10, enabletracking: 1, grademethod: 2, grade: 10, displayoptions: 3, contenthash: "abc123", attempts: [{ userid: 999 }], results: [{ score: 1 }] }],
        warnings: [],
      };
    },
  });
  const payload = result.items[0].payload;
  assert.equal(result.complete, true);
  assert.equal(payload.activityType, "h5p");
  assert.equal(payload.introPreview, "Hello world");
  assert.equal(payload.configuration.trackingEnabled, true);
  assert.equal(payload.configuration.gradeMethod, 2);
  assert.equal(payload.configuration.maxGrade, 10);
  assert.equal(payload.configuration.displayOptions, 3);
  assert.equal(payload.configuration.contentHash, "abc123");
  assert.deepEqual(payload.structureCoverage, { status: "not_applicable", authoritativeStructure: true, warningCodes: [] });
  assert.equal("attempts" in payload, false);
  assert.equal("results" in payload, false);
});

test("SCORM structure preserves tree references but drops launch and arbitrary extradata", async () => {
  const result = await read("scorm_packages", {
    async listScorms() { return { scorms: [{ id: 8, course: 1204, name: "SCORM", version: "SCORM_12" }], warnings: [] }; },
    async getScormScoes(id) {
      assert.equal(id, 8);
      return { scoes: [{ id: 81, scorm: 8, parent: "ORG-ROOT", identifier: "SCO-1", title: "Chapter 1", scormtype: "sco", sortorder: 3, launch: "javascript:evil()", extradata: [{ element: "secret", value: "do-not-store" }] }], warnings: [] };
    },
  });
  const payload = result.items[0].payload;
  const structure = payload.structure;
  assert.equal(payload.structureCoverage.status, "verified");
  assert.equal(structure[0].parentRef, "ORG-ROOT");
  assert.equal(structure[0].identifierRef, "SCO-1");
  assert.equal(structure[0].title, "Chapter 1");
  assert.equal("launch" in structure[0], false);
  assert.equal("extradata" in structure[0], false);
});

test("Feedback structure keeps question shape without response payload and decodes anonymity enum", async () => {
  const result = await read("feedback_forms", {
    async listFeedbacks() {
      return { feedbacks: [{ id: 9, course: 1204, name: "Course feedback", timeopen: 100, timeclose: 200, anonymous: 2, multiple_submit: 1 }], warnings: [] };
    },
    async getFeedbackItems(id, courseId) {
      assert.equal(id, 9);
      assert.equal(courseId, 1204);
      return { items: [{ id: 91, typ: "textfield", name: "What worked?", label: "", required: 1, response: "private answer" }], warnings: [] };
    },
  });
  const payload = result.items[0].payload;
  const item = payload.structure[0];
  assert.equal(item.type, "textfield");
  assert.equal(item.labelPreview, "What worked?");
  assert.equal(item.required, true);
  assert.equal(payload.configuration.anonymous, false);
  assert.equal(payload.configuration.multipleSubmit, true);
  assert.equal("response" in item, false);
});

test("Feedback anonymous enum decodes 1=yes and rejects unknown values", async () => {
  const yes = await read("feedback_forms", {
    async listFeedbacks() { return { feedbacks: [{ id: 16, course: 1204, name: "Anonymous", anonymous: 1 }], warnings: [] }; },
    async getFeedbackItems() { return { items: [], warnings: [] }; },
  });
  assert.equal(yes.items[0].payload.configuration.anonymous, true);
  await assert.rejects(
    () => read("feedback_forms", {
      async listFeedbacks() { return { feedbacks: [{ id: 17, course: 1204, name: "Bad enum", anonymous: 3 }], warnings: [] }; },
      async getFeedbackItems() { return { items: [], warnings: [] }; },
    }),
    (error) => error.code === "invalid_wave2_item",
  );
});

test("Database activity stores field schema without entries", async () => {
  const result = await read("databases", {
    async listDatabases() { return { databases: [{ id: 10, course: 1204, name: "References", requiredentries: 1 }], warnings: [] }; },
    async getDatabaseFields(id) {
      assert.equal(id, 10);
      return { fields: [{ id: 101, dataid: 10, name: "URL", type: "url", description: "<p>Reference link</p>", required: 1, entries: [{ userid: 1 }] }], warnings: [] };
    },
  });
  const field = result.items[0].payload.structure[0];
  assert.equal(field.name, "URL");
  assert.equal(field.type, "url");
  assert.equal(field.descriptionPreview, "Reference link");
  assert.equal(field.required, true);
  assert.equal("entries" in field, false);
});

test("Choice structure drops aggregate counts and authenticated-user checked state", async () => {
  const result = await read("choices", {
    async listChoices() { return { choices: [{ id: 11, course: 1204, name: "Pick a topic", allowupdate: 1, allowmultiple: 0 }], warnings: [] }; },
    async getChoiceOptions(id) {
      assert.equal(id, 11);
      return { options: [{ id: 111, text: "Security", maxanswers: 5, displaylayout: 0, countanswers: 4, checked: 1, disabled: 0 }], warnings: [] };
    },
  });
  const option = result.items[0].payload.structure[0];
  assert.deepEqual(option, { id: 111, text: "Security", maxAnswers: 5, displayLayout: false });
  assert.equal("countanswers" in option, false);
  assert.equal("checked" in option, false);
});

test("Choice warning preserves inventory without claiming empty options", async () => {
  const result = await read("choices", {
    async listChoices() { return { choices: [{ id: 12, course: 1204, name: "Future choice" }], warnings: [] }; },
    async getChoiceOptions() { return { options: [], warnings: [{ warningcode: 1, message: "not open yet" }] }; },
  });
  const payload = result.items[0].payload;
  assert.equal(payload.name, "Future choice");
  assert.deepEqual(payload.structure, []);
  assert.deepEqual(payload.structureCoverage, { status: "limited", authoritativeStructure: false, warningCodes: ["1"] });
});

test("known detail permission failure preserves inventory with unavailable structure", async () => {
  const result = await read("feedback_forms", {
    async listFeedbacks() { return { feedbacks: [{ id: 13, course: 1204, name: "Protected feedback" }], warnings: [] }; },
    async getFeedbackItems() { const error = new Error("provider detail must not be persisted"); error.code = "nopermissions"; throw error; },
  });
  const payload = result.items[0].payload;
  assert.deepEqual(payload.structure, []);
  assert.deepEqual(payload.structureCoverage, { status: "unavailable", authoritativeStructure: false, warningCodes: ["nopermissions"] });
  assert.equal(JSON.stringify(payload).includes("provider detail"), false);
});

test("warning-free empty detail is authoritative verified-empty structure", async () => {
  const result = await read("databases", {
    async listDatabases() { return { databases: [{ id: 14, course: 1204, name: "Empty schema" }], warnings: [] }; },
    async getDatabaseFields() { return { fields: [], warnings: [] }; },
  });
  assert.deepEqual(result.items[0].payload.structureCoverage, { status: "verified", authoritativeStructure: true, warningCodes: [] });
});

test("unexpected detail failure still fails authoritative activity refresh", async () => {
  await assert.rejects(
    () => read("scorm_packages", {
      async listScorms() { return { scorms: [{ id: 15, course: 1204, name: "Broken detail" }], warnings: [] }; },
      async getScormScoes() { const error = new Error("network failure"); error.code = "network_error"; throw error; },
    }),
    (error) => error.code === "network_error",
  );
});

test("provider inventory warnings fail closed", async () => {
  await assert.rejects(
    () => read("h5p_activities", {
      async listH5pActivities() { return { h5pactivities: [], warnings: [{ warningcode: "partial" }] }; },
    }),
    (error) => error.code === "wave2_provider_warning",
  );
});

test("unexpected provider course id fails closed", async () => {
  await assert.rejects(
    () => read("h5p_activities", {
      async listH5pActivities() { return { h5pactivities: [{ id: 1, course: 999, name: "Wrong course" }], warnings: [] }; },
    }),
    (error) => error.code === "unexpected_wave2_course",
  );
});
