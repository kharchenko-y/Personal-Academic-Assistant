import { buildMoodleCourseMaterialsReadModel, MOODLE_MATERIAL_SOURCES } from "./moodle-course-materials-read-model.js";

export function buildMoodleCourseContext({ store, sourceAccount, nowUnix }) {
  if (!store || typeof store.getProjectionScope !== "function" || typeof store.getCurrentEntities !== "function") {
    throw new TypeError("Jarvis store with projection reads is required");
  }
  if (!sourceAccount) throw new TypeError("Moodle source account is required");
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");

  const materials = buildMoodleCourseMaterialsReadModel({ store, sourceAccount, nowUnix });
  const courseIdentity = { sourceType: "vu_moodle", sourceAccount, scope: "active_courses" };
  const courseProjection = store.getProjectionScope(courseIdentity);
  const courseReadable = courseProjection?.status === "verified" || courseProjection?.status === "stale";
  const courses = courseReadable
    ? store.getCurrentEntities({ ...courseIdentity, entityType: "academic_course" })
      .map((entity) => entity.payload)
      .filter((course) => Number.isInteger(course?.id))
      .sort((left, right) => left.id - right.id)
    : [];

  const courseContexts = courses.map((course) => {
    const surfaces = {};
    let totalMaterials = 0;
    let surfacesWithContent = 0;

    for (const [surfaceId, spec] of Object.entries(MOODLE_MATERIAL_SOURCES)) {
      const source = materials.sources[surfaceId];
      const count = source.byCourse.find((item) => item.courseId === course.id)?.count || 0;
      totalMaterials += count;
      if (count > 0) surfacesWithContent += 1;
      surfaces[surfaceId] = Object.freeze({
        label: spec.label,
        count,
        projectionStatus: source.projectionStatus,
        freshness: source.freshness,
        runtimeStatus: source.runtimeStatus,
        coverageVerified: source.projectionStatus === "verified",
      });
    }

    return Object.freeze({
      courseId: course.id,
      courseName: course.name || "",
      shortName: course.shortName || "",
      totalMaterials,
      surfacesWithContent,
      verifiedEmptyAcrossWave: totalMaterials === 0 && materials.summary.verifiedSurfaces === Object.keys(MOODLE_MATERIAL_SOURCES).length,
      materialCoverageState: materials.state,
      surfaces: Object.freeze(surfaces),
    });
  });

  const limitations = [...materials.limitations];
  if (!courseReadable) {
    limitations.unshift(Object.freeze({
      source: "active_courses",
      code: "active_courses_unavailable",
      message: "Active-course projection is not verified/stale-readable, so course-centric material context cannot be assembled.",
    }));
  } else if (courseProjection.status === "stale") {
    limitations.unshift(Object.freeze({
      source: "active_courses",
      code: "active_courses_stale",
      message: "Course-centric material context uses last-known active-course facts after a failed or incomplete course refresh.",
    }));
  }

  return Object.freeze({
    version: "moodle-course-context-v1",
    evaluatedAtUnix: nowUnix,
    state: !courseReadable ? "incomplete" : materials.state,
    sourceAccount,
    courseProjectionStatus: courseProjection?.status || "uninitialized",
    materialCoverage: Object.freeze({
      state: materials.state,
      verifiedSurfaces: materials.summary.verifiedSurfaces,
      totalSurfaces: materials.summary.surfaces,
      totalMaterials: materials.summary.totalMaterials,
      limitations: materials.limitations,
    }),
    courses: Object.freeze(courseContexts),
    summary: Object.freeze({
      activeCourses: courseContexts.length,
      coursesWithMaterials: courseContexts.filter((course) => course.totalMaterials > 0).length,
      coursesVerifiedEmptyAcrossWave: courseContexts.filter((course) => course.verifiedEmptyAcrossWave).length,
      totalMaterials: courseContexts.reduce((sum, course) => sum + course.totalMaterials, 0),
    }),
    limitations: Object.freeze(limitations),
  });
}
