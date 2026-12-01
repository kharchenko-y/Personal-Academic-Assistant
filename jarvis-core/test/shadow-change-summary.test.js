import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAcademicShadowChangeSummary,
  ShadowChangeSummaryError,
} from "../src/academic/shadow-change-summary.js";

test("derives mutually exclusive new changed restored and removed counts", () => {
  const result = buildAcademicShadowChangeSummary([
    {
      source: "assignments",
      scope: "active_assignments",
      status: "verified",
      runId: "run-1",
      stats: { inserted: 5, duplicates: 30, changed: 2, restored: 1, removed: 3 },
    },
    {
      source: "submissions",
      scope: "assignment_submission_states",
      status: "verified",
      runId: "run-2",
      stats: { inserted: 0, duplicates: 35, changed: 0, restored: 0, removed: 0 },
    },
  ]);

  assert.deepEqual(result.summary, {
    verifiedSources: 2,
    sourcesWithMaterialChanges: 1,
    newEntities: 2,
    changedEntities: 2,
    restoredEntities: 1,
    removedEntities: 3,
    unchangedOrDuplicate: 65,
    materialChanges: 8,
  });
  assert.deepEqual(result.sources[0], {
    source: "assignments",
    scope: "active_assignments",
    status: "verified",
    runId: "run-1",
    newEntities: 2,
    changedEntities: 2,
    restoredEntities: 1,
    removedEntities: 3,
    unchangedOrDuplicate: 30,
    materialChanges: 8,
    hadMaterialChange: true,
    statsAvailable: true,
  });
});

test("nonexecuted and failed sources never invent change counts", () => {
  const result = buildAcademicShadowChangeSummary([
    { source: "courses", status: "skipped", runId: null, stats: null },
    { source: "grades", status: "blocked", runId: null, stats: null },
    { source: "assignments", status: "failed", runId: "failed-run", stats: null },
  ]);

  assert.equal(result.summary.verifiedSources, 0);
  assert.equal(result.summary.materialChanges, 0);
  assert.equal(result.sources.every((item) => item.statsAvailable === false), true);
});

test("verified source without stats fails closed", () => {
  assert.throws(() => buildAcademicShadowChangeSummary([
    { source: "assignments", status: "verified", runId: "run-1", stats: null },
  ]), (error) => {
    assert.equal(error instanceof ShadowChangeSummaryError, true);
    assert.equal(error.code, "missing_shadow_ingestion_stats");
    return true;
  });
});

test("impossible inserted versus changed/restored counters fail closed", () => {
  assert.throws(() => buildAcademicShadowChangeSummary([
    {
      source: "courseUpdates",
      status: "verified",
      runId: "run-1",
      stats: { inserted: 1, duplicates: 10, changed: 1, restored: 1, removed: 0 },
    },
  ]), (error) => {
    assert.equal(error instanceof ShadowChangeSummaryError, true);
    assert.equal(error.code, "invalid_shadow_ingestion_stats");
    return true;
  });
});
