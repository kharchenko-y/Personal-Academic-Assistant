export function createMoodleCoursesAdapter({ client, account, now = Date.now }) {
  if (!client || typeof client.listCourses !== "function") throw new TypeError("Moodle client is required");
  if (!account) throw new TypeError("Moodle account identifier is required");

  return Object.freeze({
    sourceType: "vu_moodle",
    sourceAccount: account,
    readOnly: true,
    async read() {
      const currentUnix = Math.floor(now() / 1000);
      const courses = (await client.listCourses())
        .filter((course) => !course.enddate || course.enddate >= currentUnix);
      return {
        complete: true,
        cursor: { observed_unix: currentUnix },
        items: courses.map((course) => ({
          entityType: "academic_course",
          entityKey: String(course.id),
          payload: {
            id: course.id,
            name: course.fullname || course.displayname || "",
            shortName: course.shortname || "",
            startUnix: course.startdate || null,
            endUnix: course.enddate || null,
            lastAccessUnix: course.lastaccess || null,
            progress: course.progress ?? null,
            completionEnabled: booleanOrNull(course.enablecompletion),
            completionHasCriteria: booleanOrNull(course.completionhascriteria),
            completionUserTracked: booleanOrNull(course.completionusertracked),
            completed: booleanOrNull(course.completed),
          },
          evidence: {
            connector: "vu-moodle-connector",
            connectorVersion: "0.1.12",
            moodleFunction: "core_enrol_get_users_courses",
            courseId: course.id,
          },
        })),
      };
    },
  });
}

function booleanOrNull(value) {
  if (typeof value === "boolean") return value;
  if (value === 0 || value === "0") return false;
  if (value === 1 || value === "1") return true;
  return null;
}
