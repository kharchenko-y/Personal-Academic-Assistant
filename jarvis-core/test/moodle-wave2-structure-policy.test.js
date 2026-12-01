import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyMoodleWave2StructureError,
  classifyMoodleWave2StructureResponse,
} from "../src/academic/moodle-wave2-structure-policy.js";

test("warning-free Choice options are authoritative structure", () => {
  const result = classifyMoodleWave2StructureResponse({
    surfaceId: "choices",
    response: { options: [{ id: 1, text: "A" }], warnings: [] },
  });
  assert.equal(result.status, "verified");
  assert.equal(result.authoritativeStructure, true);
  assert.equal(result.items.length, 1);
  assert.deepEqual(result.warningCodes, []);
});

test("Choice availability warnings preserve inventory but do not claim empty options", () => {
  const result = classifyMoodleWave2StructureResponse({
    surfaceId: "choices",
    response: {
      options: [],
      warnings: [
        { warningcode: 1, message: "not open yet" },
        { warningcode: 2, message: "preview only" },
      ],
    },
  });
  assert.equal(result.status, "limited");
  assert.equal(result.authoritativeStructure, false);
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.warningCodes, ["1", "2"]);
});

test("detail warnings never leak arbitrary warning messages", () => {
  const result = classifyMoodleWave2StructureResponse({
    surfaceId: "feedback_forms",
    response: { items: [], warnings: [{ warningcode: "nopermission", message: "secret provider text" }] },
  });
  assert.deepEqual(Object.keys(result).sort(), ["authoritativeStructure", "items", "status", "warningCodes"]);
  assert.deepEqual(result.warningCodes, ["nopermission"]);
  assert.equal(JSON.stringify(result).includes("secret provider text"), false);
});

test("warning without a usable code stays limited instead of becoming authoritative", () => {
  const result = classifyMoodleWave2StructureResponse({
    surfaceId: "databases",
    response: { fields: [], warnings: [{ message: "provider supplied no code" }] },
  });
  assert.equal(result.status, "limited");
  assert.equal(result.authoritativeStructure, false);
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.warningCodes, ["provider_warning"]);
  assert.equal(JSON.stringify(result).includes("provider supplied no code"), false);
});

test("known permission and availability errors become structure unavailable", () => {
  for (const code of ["nopermissions", "noaccess", "notavailable", "notopenyet", "expired", "NOPERMISSION"]) {
    const result = classifyMoodleWave2StructureError({ code });
    assert.equal(result.status, "unavailable", code);
    assert.equal(result.authoritativeStructure, false, code);
    assert.deepEqual(result.warningCodes, [code.toLowerCase()], code);
  }
});

test("unexpected detail failures remain fail-closed", () => {
  assert.equal(classifyMoodleWave2StructureError({ code: "invalid_response" }), null);
  assert.equal(classifyMoodleWave2StructureError(new Error("network")), null);
});

test("malformed structures and warning floods fail closed", () => {
  assert.throws(
    () => classifyMoodleWave2StructureResponse({ surfaceId: "choices", response: { options: null, warnings: [] } }),
    (error) => error.code === "invalid_wave2_structure_response",
  );
  assert.throws(
    () => classifyMoodleWave2StructureResponse({
      surfaceId: "databases",
      response: { fields: [], warnings: Array.from({ length: 17 }, () => ({ warningcode: "x" })) },
    }),
    (error) => error.code === "wave2_structure_warning_overflow",
  );
});
