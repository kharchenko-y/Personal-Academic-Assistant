import assert from "node:assert/strict";
import test from "node:test";
import { buildMoodleCourseContext } from "../src/academic/moodle-course-context.js";
import { MOODLE_MATERIAL_SOURCES } from "../src/academic/moodle-course-materials-read-model.js";
import { MOODLE_CANDIDATE_READ_SURFACES } from "../../vu-moodle-connector/src/candidate-surfaces.js";

const ACCOUNT = "emokymai.vu.lt";
const NOW = Math.floor(Date.parse("2026-09-04T13:30:00Z") / 1000);

function candidates() {
  return MOODLE_CANDIDATE_READ_SURFACES.map((surface) => ({
    id: surface.id,
    discoveryStatus: "advertised",
    advertisedFunctions: [...surface.functions],
    missingFunctions: [],
  }));
}

function verifiedMaterialFixture() {
  const projections = { active_courses: { status: "verified", updatedAt: "2026-09-04T13:20:00Z" } };
  const checkpoints = {};
  const runs = {};
  for (const { scope } of Object.values(MOODLE_MATERIAL_SOURCES)) {
    projections[scope] = { status: "verified", updatedAt: "2026-09-04T13:20:00Z" };
    checkpoints[scope] = { updatedAt: "2026-09-04T13:20:00Z" };
    runs[scope] = {
      id: `run-${scope}`,
      status: "verified",
      startedAt: "2026-09-04T13:19:59Z",
      finishedAt: "2026-09-04T13:20:00Z",
      errorCode: null,
    };
  }

  const entities = {
    active_courses: [
      { payload: { id: 1, name: "Course A", shortName: "A" } },
      { payload: { id: 2, name: "Course B", shortName: "B" } },
      { payload: { id: 3, name: "Course C", shortName: "C" } },
    ],
    course_resources: [
      { payload: { materialType: "resource", courseId: 1, courseName: "Course A", name: "R1" } },
      { payload: { materialType: "resource", courseId: 1, courseName: "Course A", name: "R2" } },
    ],
    course_urls: [
      { payload: { materialType: "url", courseId: 2, courseName: "Course B", name: "U1" } },
    ],
  };

  return { projections, checkpoints, runs, entities };
}

function storeFixture(fixture = {}) {
  const { projections = {}, checkpoints = {}, runs = {}, entities = {} } = fixture;
  return {
    getProjectionScope({ scope }) {
      if (scope === "source_capabilities") return { status: "verified", updatedAt: "2026-09-04T13:20:00Z" };
      return projections[scope] || { status: "uninitialized", updatedAt: null };
    },
    getCheckpoint({ scope }) {
      return checkpoints[scope] || null;
    },
    getCurrentEntities({ scope, entityType }) {
      if (scope === "source_capabilities" && entityType === "source_capability_snapshot") {
        return [{ payload: { advertisedFunctionList: true, candidateReadSurfaces: candidates() } }];
      }
      if (scope === "active_courses" && entityType === "academic_course") return entities.active_courses || [];
      if (entityType === "academic_course_material") return entities[scope] || [];
      return [];
    },
    getLatestRunForScope({ scope }) {
      return runs[scope] || null;
    },
  };
}

test("course context aggregates verified material surfaces by course and preserves verified emptiness", () => {
  const model = buildMoodleCourseContext({
    store: storeFixture(verifiedMaterialFixture()),
    sourceAccount: ACCOUNT,
    nowUnix: NOW,
  });

  assert.equal(model.state, "fresh");
  assert.equal(model.summary.activeCourses, 3);
  assert.equal(model.summary.coursesWithMaterials, 2);
  assert.equal(model.summary.coursesVerifiedEmptyAcrossWave, 1);
  assert.equal(model.summary.totalMaterials, 3);

  const a = model.courses.find((course) => course.courseId === 1);
  const b = model.courses.find((course) => course.courseId === 2);
  const c = model.courses.find((course) => course.courseId === 3);

  assert.equal(a.totalMaterials, 2);
  assert.equal(a.surfaces.resource_files.count, 2);
  assert.equal(a.surfaces.urls.count, 0);
  assert.equal(b.totalMaterials, 1);
  assert.equal(b.surfaces.urls.count, 1);
  assert.equal(c.totalMaterials, 0);
  assert.equal(c.verifiedEmptyAcrossWave, true);
  assert.equal(Object.values(c.surfaces).every((surface) => surface.coverageVerified), true);
});

test("course context refuses to fabricate course rows when active courses are uninitialized", () => {
  const model = buildMoodleCourseContext({
    store: storeFixture(),
    sourceAccount: ACCOUNT,
    nowUnix: NOW,
  });

  assert.equal(model.state, "incomplete");
  assert.equal(model.summary.activeCourses, 0);
  assert.equal(model.courses.length, 0);
  assert.equal(model.limitations.some((item) => item.code === "active_courses_unavailable"), true);
});
