const MAX_COURSES = 30;
const DEFAULT_CONCURRENCY = 2;

export function createMoodleGradesAdapter({
  client,
  account,
  courses,
  now = Date.now,
  concurrency = DEFAULT_CONCURRENCY,
}) {
  if (!client || typeof client.getGrades !== "function") throw new TypeError("Moodle client with grade reads is required");
  if (!account) throw new TypeError("Moodle account identifier is required");
  if (!Array.isArray(courses)) throw new TypeError("Verified course projection is required");
  if (courses.length > MAX_COURSES) throw new RangeError(`Grade refresh is limited to ${MAX_COURSES} courses`);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) throw new RangeError("Grade refresh concurrency must be between 1 and 4");

  const normalizedCourses = courses.map((course) => ({
    id: Number(course?.id),
    name: stringValue(course?.name || course?.fullName || course?.displayName || course?.shortName),
  }));
  if (normalizedCourses.some((course) => !Number.isInteger(course.id) || course.id <= 0)) throw new TypeError("Course projection contains an invalid provider id");

  return Object.freeze({
    sourceType: "vu_moodle",
    sourceAccount: account,
    readOnly: true,
    async read() {
      const observedUnix = Math.floor(now() / 1000);
      const responses = await mapLimit(normalizedCourses, concurrency, async (course) => ({ course, payload: await client.getGrades(course.id) }));
      const items = responses.flatMap(({ course, payload }) => normalizeCourseGrades(course, payload));
      return {
        complete: true,
        cursor: { observed_unix: observedUnix, course_ids: normalizedCourses.map((course) => course.id), source_scope: "active_courses" },
        items,
      };
    },
  });
}

export function normalizeCourseGrades(course, payload) {
  if (!Array.isArray(payload?.usergrades)) throw new TypeError("Moodle grade response lacks usergrades");
  const items = [];
  for (const report of payload.usergrades) {
    const reportCourseId = positiveIntegerOrNull(report?.courseid);
    if (reportCourseId !== null && reportCourseId !== course.id) throw new TypeError("Moodle grade response returned an unexpected course");
    if (!Array.isArray(report?.gradeitems)) throw new TypeError("Moodle grade report lacks gradeitems");
    for (const gradeItem of report.gradeitems) {
      if (isHidden(gradeItem?.gradeishidden)) continue;
      const gradeItemId = positiveIntegerOrNull(gradeItem?.id);
      if (gradeItemId === null) continue;
      items.push({
        entityType: "academic_grade_item",
        entityKey: `${course.id}:${gradeItemId}`,
        payload: {
          id: gradeItemId,
          courseId: course.id,
          courseName: course.name,
          name: stringOrNull(gradeItem?.itemname),
          itemType: stringOrNull(gradeItem?.itemtype),
          activityType: stringOrNull(gradeItem?.itemmodule),
          courseModuleId: positiveIntegerOrNull(gradeItem?.cmid),
          gradeDisplay: stringOrNull(gradeItem?.gradeformatted),
          rawGrade: finiteNumberOrNull(gradeItem?.graderaw),
          minimum: finiteNumberOrNull(gradeItem?.grademin),
          maximum: finiteNumberOrNull(gradeItem?.grademax),
          percentageDisplay: stringOrNull(gradeItem?.percentageformatted),
          letterGradeDisplay: stringOrNull(gradeItem?.lettergradeformatted),
          weightDisplay: stringOrNull(gradeItem?.weightformatted),
          submittedUnix: positiveIntegerOrNull(gradeItem?.gradedatesubmitted),
          gradedUnix: positiveIntegerOrNull(gradeItem?.gradedategraded),
          locked: booleanOrNull(gradeItem?.gradeislocked),
          overridden: booleanOrNull(gradeItem?.gradeisoverridden),
        },
        evidence: { connector: "vu-moodle-connector", connectorVersion: "0.1.12", moodleFunction: "gradereport_user_get_grade_items", courseId: course.id, gradeItemId },
      });
    }
  }
  return items;
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function runWorker() {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runWorker));
  return results;
}

function isHidden(value) { return value === true || value === 1 || value === "1"; }
function stringValue(value) { return typeof value === "string" ? value : ""; }
function stringOrNull(value) { if (typeof value !== "string") return null; const trimmed = value.trim(); return trimmed.length > 0 ? trimmed : null; }
function positiveIntegerOrNull(value) { const number = Number(value); return Number.isInteger(number) && number > 0 ? number : null; }
function finiteNumberOrNull(value) { if (value === null || value === undefined || value === "") return null; const number = Number(value); return Number.isFinite(number) ? number : null; }
function booleanOrNull(value) { if (typeof value === "boolean") return value; if (value === 0 || value === "0") return false; if (value === 1 || value === "1") return true; return null; }
