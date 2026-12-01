import assert from "node:assert/strict";
import test from "node:test";
import {
  inspectAcademicShadowSourceRuns,
  ShadowRunInspectionError,
} from "../src/academic/shadow-run-inspector.js";

function store(rows) {
  return {
    getRun(id) { return rows[id] || null; },
  };
}

test("reconstructs change summary from persisted automation run stats", () => {
  const result = inspectAcademicShadowSourceRuns({
    store: store({
      a: {
        id: "a",
        source_type: "vu_moodle",
        scope: "active_assignments",
        operation_mode: "read_only",
        status: "verified",
        started_at: "2026-09-04T07:42:06Z",
        finished_at: "2026-09-04T07:42:07Z",
        error_code: null,
        stats_json: JSON.stringify({ inserted: 2, duplicates: 33, changed: 1, restored: 0, removed: 0 }),
      },
      b: {
        id: "b",
        source_type: "vu_moodle",
        scope: "recent_course_updates",
        operation_mode: "read_only",
        status: "verified",
        started_at: "2026-09-04T07:42:10Z",
        finished_at: "2026-09-04T07:42:11Z",
        error_code: null,
        stats_json: JSON.stringify({ inserted: 4, duplicates: 111, changed: 0, restored: 0, removed: 0 }),
      },
    }),
    runIds: ["a", "b"],
  });

  assert.equal(result.runCount, 2);
  assert.equal(result.runs[0].source, "assignments");
  assert.equal(result.runs[1].source, "courseUpdates");
  assert.deepEqual(result.changes.summary, {
    verifiedSources: 2,
    sourcesWithMaterialChanges: 2,
    newEntities: 5,
    changedEntities: 1,
    restoredEntities: 0,
    removedEntities: 0,
    unchangedOrDuplicate: 144,
    materialChanges: 6,
  });
});

test("missing and duplicate run ids fail closed", () => {
  const mock = store({
    a: {
      id: "a",
      scope: "active_assignments",
      status: "verified",
      stats_json: JSON.stringify({ inserted: 0, duplicates: 35, changed: 0, restored: 0, removed: 0 }),
    },
  });

  assert.throws(() => inspectAcademicShadowSourceRuns({ store: mock, runIds: ["missing"] }), (error) => {
    assert.equal(error instanceof ShadowRunInspectionError, true);
    assert.equal(error.code, "shadow_source_run_not_found");
    return true;
  });
  assert.throws(() => inspectAcademicShadowSourceRuns({ store: mock, runIds: ["a", "a"] }), (error) => {
    assert.equal(error instanceof ShadowRunInspectionError, true);
    assert.equal(error.code, "duplicate_shadow_source_run_id");
    return true;
  });
});
