import assert from "node:assert/strict";
import test from "node:test";
import { normalizeGrades } from "../src/server.js";

test("normalizes visible course grades without inferring pass or completion", () => {
  const payload = { usergrades: [{ courseid: 7, userid: 17, userfullname: "Student", gradeitems: [
    { id: 1, itemname: "<b>Course total</b>", itemtype: "course", gradeformatted: "8.50",
      graderaw: 8.5, grademin: 0, grademax: 10, percentageformatted: "85.00 %", feedback: "<p>Good work</p>" },
    { id: 2, itemname: "Hidden quiz", itemtype: "mod", itemmodule: "quiz", gradeishidden: true,
      gradeformatted: "-" },
  ] }], warnings: [] };

  const normalized = normalizeGrades(payload);
  assert.equal(normalized.reports[0].items.length, 1);
  assert.equal(normalized.reports[0].items[0].name, "Course total");
  assert.equal(normalized.reports[0].items[0].percentage, "85.00 %");
  assert.equal(normalized.reports[0].items[0].feedback, "Good work");
  assert.equal(Object.hasOwn(normalized.reports[0].items[0], "passed"), false);
  assert.equal(Object.hasOwn(normalized.reports[0].items[0], "completed"), false);
});

test("includes hidden grade items only when explicitly requested", () => {
  const payload = { usergrades: [{ gradeitems: [{ id: 2, itemname: "Hidden", gradeishidden: true }] }] };
  assert.equal(normalizeGrades(payload).reports[0].items.length, 0);
  assert.equal(normalizeGrades(payload, { includeHidden: true }).reports[0].items[0].hidden, true);
});

test("normalizes unavailable numeric grade values to null", () => {
  const payload = { usergrades: [{ gradeitems: [{ id: 1, graderaw: "", grademin: null, grademax: "not-a-number" }] }] };
  const item = normalizeGrades(payload).reports[0].items[0];
  assert.equal(item.raw_grade, null);
  assert.equal(item.minimum, null);
  assert.equal(item.maximum, null);
});
