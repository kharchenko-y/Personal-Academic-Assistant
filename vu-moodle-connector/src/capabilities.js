import { READ_ONLY_FUNCTIONS } from "./moodle-client.js";

export const CAPABILITY_REQUIREMENTS = Object.freeze({
  profile: Object.freeze(["core_webservice_get_site_info"]),
  courses: Object.freeze(["core_webservice_get_site_info", "core_enrol_get_users_courses"]),
  course_contents: Object.freeze(["core_course_get_contents"]),
  course_updates: Object.freeze(["core_course_get_updates_since"]),
  activity_completion: Object.freeze(["core_webservice_get_site_info", "core_completion_get_activities_completion_status"]),
  assignments: Object.freeze(["mod_assign_get_assignments"]),
  assignment_status: Object.freeze(["mod_assign_get_submission_status"]),
  quizzes: Object.freeze(["mod_quiz_get_quizzes_by_courses"]),
  grades: Object.freeze(["gradereport_user_get_grade_items"]),
  upcoming: Object.freeze(["core_calendar_get_calendar_upcoming"]),
  study_brief: Object.freeze([
    "core_webservice_get_site_info",
    "core_enrol_get_users_courses",
    "mod_assign_get_assignments",
    "mod_quiz_get_quizzes_by_courses",
    "core_calendar_get_calendar_upcoming",
  ]),
  announcements: Object.freeze(["mod_forum_get_forums_by_courses", "mod_forum_get_forum_discussions"]),
});

export function summarizeCapabilities(site) {
  const advertised = Array.isArray(site?.functions)
    ? new Set(site.functions.map((entry) => typeof entry === "string" ? entry : entry?.name).filter(Boolean))
    : null;
  const requiredFunctions = [...READ_ONLY_FUNCTIONS].sort();
  const capabilities = Object.fromEntries(Object.entries(CAPABILITY_REQUIREMENTS).map(([name, required]) => {
    if (!advertised) return [name, { status: "unknown", missing_functions: [] }];
    const missing = required.filter((functionName) => !advertised.has(functionName));
    return [name, { status: missing.length === 0 ? "available" : "unavailable", missing_functions: missing }];
  }));

  if (!advertised) {
    return {
      status: "unknown",
      advertised_function_list: false,
      required_function_count: requiredFunctions.length,
      supported_functions: [],
      unavailable_functions: [],
      capabilities,
      note: "Moodle did not advertise the token's function list; availability must be confirmed by read-only calls.",
    };
  }

  const supported = requiredFunctions.filter((functionName) => advertised.has(functionName));
  const unavailable = requiredFunctions.filter((functionName) => !advertised.has(functionName));
  return {
    status: unavailable.length === 0 ? "ready" : "partial",
    advertised_function_list: true,
    required_function_count: requiredFunctions.length,
    supported_functions: supported,
    unavailable_functions: unavailable,
    capabilities,
  };
}
