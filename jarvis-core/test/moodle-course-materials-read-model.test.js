import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMoodleCourseMaterialsReadModel,
  MOODLE_MATERIAL_SOURCES,
} from "../src/academic/moodle-course-materials-read-model.js";
import { MOODLE_CANDIDATE_READ_SURFACES } from "../../vu-moodle-connector/src/candidate-surfaces.js";

const ACCOUNT = "emokymai.vu.lt";
const NOW = Math.floor(Date.parse("2026-09-04T13:00:00Z") / 1000);

function candidates() {
  return MOODLE_CANDIDATE_READ_SURFACES.map((surface) => ({
    id: surface.id,
    discoveryStatus: "advertised",
    advertisedFunctions: [...surface.functions],
    missingFunctions: [],
  }));
}

function storeFixture({ projections = {}, checkpoints = {}, entities = {}, runs = {} } = {}) {
  return {
    getProjectionScope({ scope }) {
      if (scope === "source_capabilities") return { status: "verified", updatedAt: "2026-09-04T12:06:20.029Z" };
      return projections[scope] || { status: "uninitialized", updatedAt: null };
    },
    getCheckpoint({ scope }) {
      return checkpoints[scope] || null;
    },
    getCurrentEntities({ scope, entityType }) {
      if (scope === "source_capabilities" && entityType === "source_capability_snapshot") {
        return [{ payload: { advertisedFunctionList: true, candidateReadSurfaces: candidates() } }];
      }
      if (entityType === "academic_course_material") return entities[scope] || [];
      return [];
    },
    getLatestRunForScope({ scope }) {
      return runs[scope] || null;
    },
  };
}

test("uninitialized material surfaces stay incomplete rather than verified empty", () => {
  const model = buildMoodleCourseMaterialsReadModel({ store: storeFixture(), sourceAccount: ACCOUNT, nowUnix: NOW });
  assert.equal(model.state, "incomplete");
  assert.equal(model.summary.surfaces, 5);
  assert.equal(model.summary.verifiedSurfaces, 0);
  assert.equal(model.summary.uninitializedSurfaces, 5);
  assert.equal(model.summary.totalMaterials, 0);
  assert.equal(model.limitations.length, 5);
  assert.equal(Object.values(model.sources).every((source) => source.discoveryStatus === "advertised"), true);
  assert.equal(Object.values(model.sources).every((source) => source.connectorAuthorization === "allowlisted"), true);
});

test("five fresh verified surfaces produce one coherent material coverage model", () => {
  const projections = {};
  const checkpoints = {};
  const runs = {};
  for (const { scope } of Object.values(MOODLE_MATERIAL_SOURCES)) {
    projections[scope] = { status: "verified", updatedAt: "2026-09-04T12:30:00Z" };
    checkpoints[scope] = { updatedAt: "2026-09-04T12:30:00Z" };
    runs[scope] = {
      id: `run-${scope}`,
      status: "verified",
      startedAt: "2026-09-04T12:29:59Z",
      finishedAt: "2026-09-04T12:30:00Z",
      errorCode: null,
    };
  }
  const entities = {
    course_resources: [
      { payload: { materialType: "resource", courseId: 7, courseName: "WWW", name: "A" } },
      { payload: { materialType: "resource", courseId: 7, courseName: "WWW", name: "B" } },
    ],
    course_pages: [{ payload: { materialType: "page", courseId: 8, courseName: "Mobile", name: "P" } }],
  };

  const model = buildMoodleCourseMaterialsReadModel({
    store: storeFixture({ projections, checkpoints, entities, runs }),
    sourceAccount: ACCOUNT,
    nowUnix: NOW,
  });
  assert.equal(model.state, "fresh");
  assert.equal(model.summary.verifiedSurfaces, 5);
  assert.equal(model.summary.totalMaterials, 3);
  assert.equal(model.summary.coursesWithMaterials, 2);
  assert.equal(model.sources.resource_files.runtimeStatus, "verified");
  assert.equal(model.sources.resource_files.count, 2);
  assert.deepEqual(model.sources.resource_files.byCourse, [{ courseId: 7, courseName: "WWW", count: 2 }]);
  assert.deepEqual(model.limitations, []);
});

test("one denied surface makes coverage limited without poisoning healthy peers", () => {
  const runs = {
    course_pages: {
      id: "denied",
      status: "failed",
      startedAt: "2026-09-04T12:10:00Z",
      finishedAt: "2026-09-04T12:10:01Z",
      errorCode: "nopermissions",
    },
  };
  const model = buildMoodleCourseMaterialsReadModel({
    store: storeFixture({ runs }),
    sourceAccount: ACCOUNT,
    nowUnix: NOW,
  });
  assert.equal(model.state, "limited");
  assert.equal(model.summary.runtimeDeniedSurfaces, 1);
  assert.equal(model.sources.pages.runtimeStatus, "denied");
  assert.equal(model.sources.resource_files.runtimeStatus, "unproven");
  assert.equal(model.limitations.some((item) => item.source === "pages" && item.code === "material_surface_runtime_denied"), true);
});

test("verified material scope becomes expired after six hours without changing workload semantics", () => {
  const projections = {
    course_resources: { status: "verified", updatedAt: "2026-09-04T06:00:00Z" },
  };
  const checkpoints = {
    course_resources: { updatedAt: "2026-09-04T06:00:00Z" },
  };
  const model = buildMoodleCourseMaterialsReadModel({
    store: storeFixture({ projections, checkpoints }),
    sourceAccount: ACCOUNT,
    nowUnix: NOW,
  });
  assert.equal(model.sources.resource_files.freshness, "expired");
  assert.equal(model.limitations.some((item) => item.code === "material_surface_expired"), true);
});
