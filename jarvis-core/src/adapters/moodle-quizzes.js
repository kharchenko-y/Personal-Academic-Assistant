import { createHash } from "node:crypto";

const MAX_PREVIEW = 800;

export function createMoodleQuizzesAdapter({ client, account, courses, now = Date.now }) {
  if (!client || typeof client.listQuizzes !== "function") {
    throw new TypeError("Moodle client with quiz reads is required");
  }
  if (!account) throw new TypeError("Moodle account identifier is required");
  if (!Array.isArray(courses)) throw new TypeError("Verified active-course projection is required");

  return Object.freeze({
    sourceType: "vu_moodle",
    sourceAccount: account,
    readOnly: true,
    async read() {
      const currentUnix = Math.floor(now() / 1000);
      const activeCourses = courses.filter((course) => !course.endUnix || course.endUnix >= currentUnix);
      const courseIds = activeCourses.map((course) => Number(course.id));
      const courseNames = new Map(activeCourses.map((course) => [String(course.id), course.name || course.shortName || ""]));
      const activeCourseIds = new Set(courseIds.map(String));
      const result = courseIds.length > 0 ? await client.listQuizzes(courseIds) : { quizzes: [] };
      const items = [];

      for (const quiz of result?.quizzes || []) {
        if (!activeCourseIds.has(String(quiz.course))) continue;
        if (quiz.timeclose && quiz.timeclose < currentUnix) continue;
        const description = normalizeText(quiz.intro);
        items.push({
          entityType: "academic_quiz",
          entityKey: String(quiz.id),
          payload: {
            id: quiz.id,
            courseId: quiz.course,
            courseName: courseNames.get(String(quiz.course)) || "",
            courseModuleId: quiz.coursemodule || null,
            name: normalizeText(quiz.name),
            descriptionPreview: preview(description),
            descriptionHash: sha256(description),
            opensUnix: quiz.timeopen || null,
            closesUnix: quiz.timeclose || null,
            timeLimitSeconds: integerOrNull(quiz.timelimit),
            attemptsAllowed: integerOrNull(quiz.attempts),
            gradeMax: finiteNumberOrNull(quiz.grade),
            gradeMethod: integerOrNull(quiz.grademethod),
            questionsPerPage: integerOrNull(quiz.questionsperpage),
            shuffleAnswers: booleanOrNull(quiz.shuffleanswers),
          },
          evidence: {
            connector: "vu-moodle-connector",
            connectorVersion: "0.1.12",
            moodleFunction: "mod_quiz_get_quizzes_by_courses",
            courseId: quiz.course,
            quizId: quiz.id,
          },
        });
      }

      return {
        complete: true,
        cursor: { observed_unix: currentUnix, active_course_ids: courseIds },
        items,
      };
    },
  });
}

function normalizeText(value) {
  return String(value || "")
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<\/p\s*>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s+/g, "\n")
    .trim();
}

function preview(value) {
  return value.length <= MAX_PREVIEW ? value : `${value.slice(0, MAX_PREVIEW - 1).trimEnd()}…`;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function integerOrNull(value) {
  return Number.isInteger(value) ? value : null;
}

function finiteNumberOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

function booleanOrNull(value) {
  if (typeof value === "boolean") return value;
  if (value === 0 || value === 1) return Boolean(value);
  return null;
}
