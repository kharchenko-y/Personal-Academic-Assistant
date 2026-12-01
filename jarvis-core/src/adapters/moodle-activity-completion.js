const MAX_COURSES = 30;
const DEFAULT_CONCURRENCY = 2;

export function createMoodleActivityCompletionAdapter({
  client,
  account,
  courses,
  now = Date.now,
  concurrency = DEFAULT_CONCURRENCY,
}) {
  if (!client || typeof client.getActivityCompletion !== "function") {
    throw new TypeError("Moodle client with activity completion reads is required");
  }
  if (!account) throw new TypeError("Moodle account identifier is required");
  if (!Array.isArray(courses)) throw new TypeError("Verified course projection is required");
  if (courses.length > MAX_COURSES) throw new RangeError(`Activity completion refresh is limited to ${MAX_COURSES} courses`);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
    throw new RangeError("Activity completion concurrency must be between 1 and 4");
  }

  const normalizedCourses = courses.map((course) => ({
    id: Number(course?.id),
    name: stringValue(course?.name || course?.fullName || course?.displayName || course?.shortName),
    completionEnabled: booleanOrNull(course?.completionEnabled),
  }));
  if (normalizedCourses.some((course) => !Number.isInteger(course.id) || course.id <= 0)) {
    throw new TypeError("Course projection contains an invalid provider id");
  }
  const eligibleCourses = normalizedCourses.filter((course) => course.completionEnabled !== false);

  return Object.freeze({
    sourceType: "vu_moodle",
    sourceAccount: account,
    readOnly: true,
    async read() {
      const observedUnix = Math.floor(now() / 1000);
      const responses = await mapLimit(eligibleCourses, concurrency, async (course) => ({
        course,
        payload: await client.getActivityCompletion(course.id),
      }));
      const items = responses.flatMap(({ course, payload }) => normalizeCourseCompletion(course, payload));
      return {
        complete: true,
        cursor: {
          observed_unix: observedUnix,
          course_ids: eligibleCourses.map((course) => course.id),
          skipped_completion_disabled_course_ids: normalizedCourses
            .filter((course) => course.completionEnabled === false)
            .map((course) => course.id),
          source_scope: "active_courses",
        },
        items,
      };
    },
  });
}

export function normalizeCourseCompletion(course, payload) {
  if (!Array.isArray(payload?.statuses)) {
    throw new TypeError("Moodle activity completion response lacks statuses");
  }

  return payload.statuses
    .filter((status) => status?.uservisible !== false)
    .filter((status) => status?.hascompletion !== false && Number(status?.tracking) !== 0)
    .map((status) => {
      const courseModuleId = positiveIntegerOrNull(status?.cmid);
      if (courseModuleId === null) {
        throw new TypeError("Tracked Moodle activity completion item lacks a valid course module id");
      }
      return {
        entityType: "academic_activity_completion",
        entityKey: `${course.id}:${courseModuleId}`,
        payload: {
          courseId: course.id,
          courseName: course.name,
          courseModuleId,
          activityType: stringOrNull(status?.modname),
          instanceId: positiveIntegerOrNull(status?.instance),
          state: completionState(status?.state),
          stateCode: integerOrNull(status?.state),
          completedUnix: positiveIntegerOrNull(status?.timecompleted),
          tracking: trackingMode(status?.tracking),
          trackingCode: integerOrNull(status?.tracking),
          automatic: booleanOrNull(status?.isautomatic),
          overallComplete: booleanOrNull(status?.isoverallcomplete),
          affectsAvailability: booleanOrNull(status?.valueused),
          overridden: status?.overrideby !== undefined && status?.overrideby !== null,
        },
        evidence: {
          connector: "vu-moodle-connector",
          connectorVersion: "0.1.12",
          moodleFunction: "core_completion_get_activities_completion_status",
          courseId: course.id,
          courseModuleId,
        },
      };
    });
}

function completionState(value) {
  return ({ 0: "incomplete", 1: "complete", 2: "complete_pass", 3: "complete_fail" })[Number(value)] || "unknown";
}

function trackingMode(value) {
  return ({ 0: "none", 1: "manual", 2: "automatic" })[Number(value)] || "unknown";
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function runWorker() {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runWorker));
  return results;
}

function stringValue(value) {
  return typeof value === "string" ? value : "";
}

function stringOrNull(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function positiveIntegerOrNull(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function integerOrNull(value) {
  const number = Number(value);
  return Number.isInteger(number) ? number : null;
}

function booleanOrNull(value) {
  if (typeof value === "boolean") return value;
  if (value === 0 || value === "0") return false;
  if (value === 1 || value === "1") return true;
  return null;
}
