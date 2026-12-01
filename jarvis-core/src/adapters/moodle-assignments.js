import { createHash } from "node:crypto";

const MAX_PREVIEW = 800;

export function createMoodleAssignmentsAdapter({ client, account, courses, now = Date.now }) {
  if (!client || typeof client.listAssignments !== "function") {
    throw new TypeError("Moodle client with assignment reads is required");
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
      if (courseIds.some((id) => !Number.isInteger(id) || id <= 0)) {
        throw new MoodleAssignmentError("Verified course projection contains an invalid course id", "invalid_assignment_course_scope");
      }
      const activeCourseIds = new Set(courseIds.map(String));
      const courseNames = new Map(activeCourses.map((course) => [String(course.id), course.name || course.shortName || ""]));
      const result = courseIds.length > 0 ? await client.listAssignments(courseIds) : { courses: [] };
      if (!result || !Array.isArray(result.courses)) {
        throw new MoodleAssignmentError("Moodle assignment response is malformed", "invalid_assignment_provider_shape");
      }
      const items = [];

      for (const course of result.courses) {
        if (!course || !activeCourseIds.has(String(course.id))) continue;
        if (!Array.isArray(course.assignments)) {
          throw new MoodleAssignmentError(`Assignment course ${course.id} has no assignments array`, "invalid_assignment_provider_shape");
        }
        for (const assignment of course.assignments) {
          if (!assignment || !Number.isInteger(Number(assignment.id)) || Number(assignment.id) <= 0) {
            throw new MoodleAssignmentError("Assignment response contains an item without a stable id", "invalid_assignment_provider_shape");
          }
          if (assignment.cutoffdate && assignment.cutoffdate < currentUnix) continue;
          const instructions = normalizeText(assignment.intro);
          items.push({
            entityType: "academic_assignment",
            entityKey: String(assignment.id),
            payload: {
              id: assignment.id,
              courseId: course.id,
              courseName: courseNames.get(String(course.id)) || course.fullname || course.shortname || "",
              courseModuleId: assignment.cmid || null,
              name: normalizeText(assignment.name),
              instructionsPreview: preview(instructions),
              instructionsHash: sha256(instructions),
              allowsSubmissionsFromUnix: assignment.allowsubmissionsfromdate || null,
              dueUnix: assignment.duedate || null,
              cutoffUnix: assignment.cutoffdate || null,
              modifiedUnix: assignment.timemodified || null,
              noSubmissions: Boolean(assignment.nosubmissions),
              attachments: Array.isArray(assignment.introattachments)
                ? assignment.introattachments.map((file) => ({
                    filename: file?.filename || "",
                    fileUrl: sanitizeUrl(file?.fileurl),
                    mimeType: file?.mimetype || null,
                    bytes: Number.isFinite(file?.filesize) ? file.filesize : null,
                  }))
                : [],
            },
            evidence: {
              connector: "vu-moodle-connector",
              connectorVersion: "0.1.12",
              moodleFunction: "mod_assign_get_assignments",
              courseId: course.id,
              assignmentId: assignment.id,
            },
          });
        }
      }

      return {
        complete: true,
        cursor: { observed_unix: currentUnix, active_course_ids: courseIds },
        items,
      };
    },
  });
}

export class MoodleAssignmentError extends Error {
  constructor(message, code = "moodle_assignment_error") {
    super(message);
    this.name = "MoodleAssignmentError";
    this.code = code;
  }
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

function sanitizeUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/token|key|auth|secret|session/i.test(key)) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return null;
  }
}
