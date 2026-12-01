import assert from "node:assert/strict";
import test from "node:test";
import { detectAssignmentDeadlineConflict } from "../src/academic/source-conflicts.js";

function unix(iso) {
  return Math.floor(Date.parse(iso) / 1000);
}

test("detects a strong month contradiction between title and structured due", () => {
  const conflict = detectAssignmentDeadlineConflict({
    name: "Practice Reflection until 21st of December",
    dueUnix: unix("2026-09-21T20:59:00Z"),
    cutoffUnix: null,
  });
  assert.equal(conflict.kind, "title_structured_deadline_conflict");
  assert.equal(conflict.confidence, "high");
  assert.equal(conflict.providerFactPreserved, true);
  assert.deepEqual(conflict.titleHint, { day: 21, month: 12, text: "until 21st of December" });
  assert.equal(conflict.structured.field, "due");
  assert.equal(conflict.structured.iso, "2026-09-21T20:59:00.000Z");
});

test("matching explicit title date does not produce a conflict", () => {
  assert.equal(detectAssignmentDeadlineConflict({
    name: "Reflection until the 21st of September",
    dueUnix: unix("2026-09-21T20:59:00Z"),
  }), null);
});

test("ambiguous titles without an explicit until-date are ignored", () => {
  assert.equal(detectAssignmentDeadlineConflict({
    name: "December reflection",
    dueUnix: unix("2026-09-21T20:59:00Z"),
  }), null);
});

test("cutoff is checked when structured due is absent", () => {
  const conflict = detectAssignmentDeadlineConflict({
    name: "Submit until 24th September",
    dueUnix: null,
    cutoffUnix: unix("2026-10-08T20:59:00Z"),
  });
  assert.equal(conflict.structured.field, "cutoff");
  assert.equal(conflict.titleHint.month, 9);
});
