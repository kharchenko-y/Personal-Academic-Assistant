import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import * as z from "zod/v4";
import { MoodleClient, MoodleError, READ_ONLY_FUNCTIONS } from "./moodle-client.js";

const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const LOCAL_ALLOWED_HOSTS = Object.freeze(["localhost", "127.0.0.1", "[::1]"]);
const CAPABILITY_REQUIREMENTS = Object.freeze({
  profile: ["core_webservice_get_site_info"],
  courses: ["core_webservice_get_site_info", "core_enrol_get_users_courses"],
  course_contents: ["core_course_get_contents"],
  course_updates: ["core_course_get_updates_since"],
  activity_completion: ["core_webservice_get_site_info", "core_completion_get_activities_completion_status"],
  assignments: ["mod_assign_get_assignments"],
  assignment_status: ["mod_assign_get_submission_status"],
  quizzes: ["mod_quiz_get_quizzes_by_courses"],
  grades: ["gradereport_user_get_grade_items"],
  upcoming: ["core_calendar_get_calendar_upcoming"],
  study_brief: ["core_webservice_get_site_info", "core_enrol_get_users_courses", "mod_assign_get_assignments",
    "mod_quiz_get_quizzes_by_courses", "core_calendar_get_calendar_upcoming"],
  announcements: ["mod_forum_get_forums_by_courses", "mod_forum_get_forum_discussions"],
});

export function createServer(client) {
  const server = new McpServer({ name: "vu-moodle", version: "0.1.12" });

  tool(server, "vu_moodle_profile", "Verify the connected VU Moodle account and list supported web-service functions.", {},
    async () => compactSite(await client.getSiteInfo()));

  tool(server, "vu_moodle_readiness", "Compare the connected token's advertised Moodle functions with every read-only connector capability.", {},
    async () => summarizeCapabilities(await client.getSiteInfo()));

  tool(server, "vu_moodle_list_courses", "List courses visible to the connected VU student.", {
    include_past: z.boolean().optional().default(false),
  }, async ({ include_past: includePast }) => {
    const now = Date.now() / 1000;
    return (await client.listCourses())
      .filter((c) => includePast || !c.enddate || c.enddate >= now)
      .map(compactCourse);
  });

  tool(server, "vu_moodle_course_contents", "Read course sections, activities, links, and downloadable file metadata.", {
    course_id: z.number().int().positive(),
  }, async ({ course_id: courseId }) => (await client.getCourseContents(courseId)).map((section) => ({
    id: section.id,
    name: text(section.name),
    summary: text(section.summary),
    visible: section.visible,
    modules: (section.modules || []).map(compactModule),
  })));

  tool(server, "vu_moodle_course_updates", "List changes affecting the authenticated student in one course since a caller-provided checkpoint.", {
    course_id: z.number().int().positive(),
    since_unix: z.number().int().nonnegative(),
  }, async ({ course_id: courseId, since_unix: sinceUnix }) => {
    const checkedAt = Math.floor(Date.now() / 1000);
    if (sinceUnix > checkedAt) throw new MoodleError("since_unix cannot be in the future", "invalid_request");
    return normalizeCourseUpdates(await client.getCourseUpdates(courseId, sinceUnix), { courseId, sinceUnix, checkedAt });
  });

  tool(server, "vu_moodle_activity_completion", "Read Moodle's recorded completion state for the authenticated student's visible activities in one course.", {
    course_id: z.number().int().positive(),
    include_untracked: z.boolean().optional().default(false),
  }, async ({ course_id: courseId, include_untracked: includeUntracked }) =>
    normalizeActivityCompletion(await client.getActivityCompletion(courseId), { courseId, includeUntracked }));

  tool(server, "vu_moodle_assignments", "List assignment instructions and deadlines, optionally for selected courses.", {
    course_ids: z.array(z.number().int().positive()).max(50).optional().default([]),
    include_closed: z.boolean().optional().default(true),
  }, async ({ course_ids: courseIds, include_closed: includeClosed }) => {
    const now = Date.now() / 1000;
    const payload = await client.listAssignments(courseIds);
    return (payload.courses || []).map((course) => ({
      course_id: course.id,
      course_name: course.fullname || course.shortname,
      assignments: (course.assignments || [])
        .filter((a) => includeClosed || !a.cutoffdate || a.cutoffdate >= now)
        .map(compactAssignment),
    }));
  });

  tool(server, "vu_moodle_assignment_status", "Read submission, grading, and due-date status for one assignment.", {
    assignment_id: z.number().int().positive(),
  }, async ({ assignment_id: id }) => client.getAssignmentStatus(id));

  tool(server, "vu_moodle_quizzes", "List visible Moodle quizzes, their availability windows, time limits, and attempt settings.", {
    course_ids: z.array(z.number().int().positive()).max(50).optional().default([]),
    include_closed: z.boolean().optional().default(false),
  }, async ({ course_ids: courseIds, include_closed: includeClosed }) =>
    normalizeQuizzes(await client.listQuizzes(courseIds), { includeClosed }));

  tool(server, "vu_moodle_grades", "Read the authenticated student's visible grade items for one course without inferring pass or completion.", {
    course_id: z.number().int().positive(),
    include_hidden: z.boolean().optional().default(false),
  }, async ({ course_id: courseId, include_hidden: includeHidden }) =>
    normalizeGrades(await client.getGrades(courseId), { includeHidden }));

  tool(server, "vu_moodle_upcoming", "Read upcoming Moodle calendar events such as assignment and quiz deadlines.", {
    limit: z.number().int().min(1).max(100).optional().default(30),
  }, async ({ limit }) => {
    const payload = await client.getUpcomingEvents();
    return (payload.events || []).slice(0, limit).map(compactEvent);
  });

  tool(server, "vu_moodle_study_brief", "Build one read-only, chronological study brief from courses, assignments, and calendar events. Partial Moodle API failures are reported without discarding the available sources.", {
    horizon_days: z.number().int().min(1).max(30).optional().default(7),
    include_overdue_days: z.number().int().min(0).max(30).optional().default(7),
  }, async ({ horizon_days: horizonDays, include_overdue_days: includeOverdueDays }) =>
    buildStudyBrief(client, { horizonDays, includeOverdueDays }));

  tool(server, "vu_moodle_announcements", "Read latest course announcement/news forum posts.", {
    course_ids: z.array(z.number().int().positive()).min(1).max(50),
    per_course: z.number().int().min(1).max(20).optional().default(5),
  }, async ({ course_ids: courseIds, per_course: perCourse }) => {
    const forums = (await client.listForums(courseIds))
      .filter((f) => f.type === "news" || /announce|news|naujien/i.test(f.name));
    const results = [];
    for (const forum of forums) {
      const payload = await client.listDiscussions(forum.id, perCourse);
      results.push({ course_id: forum.course, forum_id: forum.id, forum_name: forum.name,
        discussions: (payload.discussions || []).slice(0, perCourse).map(compactDiscussion) });
    }
    return results;
  });

  server.registerTool("vu_moodle_fetch_file", {
    title: "Fetch a VU Moodle course file",
    description: "Download one VU Moodle file returned by vu_moodle_course_contents. Maximum size: 8 MB.",
    inputSchema: { file_url: z.string().url() },
    annotations,
  }, async ({ file_url: fileUrl }) => {
    try {
      const file = await client.downloadFile(fileUrl);
      return { content: [
        { type: "resource", resource: { uri: `moodle-file:///${encodeURIComponent(file.filename)}`, mimeType: file.mimeType,
          blob: Buffer.from(file.bytes).toString("base64") } },
        { type: "text", text: JSON.stringify({ filename: file.filename, mime_type: file.mimeType, bytes: file.bytes.length }) },
      ] };
    } catch (error) { return errorResult(error); }
  });

  return server;
}

function tool(server, name, description, inputSchema, handler) {
  server.registerTool(name, { title: name, description, inputSchema, annotations }, async (args) => {
    try {
      const result = await handler(args || {});
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: { result } };
    } catch (error) { return errorResult(error); }
  });
}

function errorResult(error) {
  const known = error instanceof MoodleError;
  return { isError: true, content: [{ type: "text", text: JSON.stringify({
    error: known ? error.code : "internal_error",
    message: known ? error.message : "The connector could not complete the request.",
  }) }] };
}

function compactSite(site) {
  return { site_name: site.sitename, site_url: site.siteurl, user_id: site.userid, full_name: site.fullname,
    language: site.lang, release: site.release, available_functions: (site.functions || []).map((f) => f.name) };
}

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

function compactCourse(c) {
  return { id: c.id, name: text(c.fullname || c.displayname), short_name: c.shortname, summary: text(c.summary),
    start: iso(c.startdate), end: iso(c.enddate), last_access: iso(c.lastaccess), progress: c.progress ?? null };
}

function compactModule(m) {
  return { id: m.id, instance_id: m.instance, type: m.modname, name: text(m.name), description: text(m.description),
    url: m.url, visible: m.visible, available: m.uservisible, completion: m.completiondata || null,
    dates: (m.dates || []).map((d) => ({ label: d.label, date: iso(d.timestamp) })),
    files: (m.contents || []).map((f) => ({ filename: f.filename, file_url: f.fileurl, mime_type: f.mimetype,
      bytes: f.filesize, modified: iso(f.timemodified) })) };
}

function compactAssignment(a) {
  return { id: a.id, course_module_id: a.cmid, name: text(a.name), instructions: text(a.intro),
    allows_submissions_from: iso(a.allowsubmissionsfromdate), due: iso(a.duedate), cutoff: iso(a.cutoffdate),
    modified: iso(a.timemodified), no_submissions: Boolean(a.nosubmissions),
    attachments: (a.introattachments || []).map((f) => ({ filename: f.filename, file_url: f.fileurl,
      mime_type: f.mimetype, bytes: f.filesize })) };
}

function compactEvent(e) {
  return { id: e.id, name: text(e.name), description: text(e.description), course_id: e.courseid,
    activity_type: e.modulename || null, instance_id: e.instance || null, start: iso(e.timestart),
    duration_seconds: e.timeduration || 0, url: e.url,
    action: e.action ? { name: text(e.action.name), url: e.action.url, actionable: e.action.actionable } : null };
}

function compactDiscussion(d) {
  return { id: d.discussion || d.id, name: text(d.name), subject: text(d.subject), message: text(d.message),
    author: d.userfullname || d.userfullnameformatted, created: iso(d.created), modified: iso(d.modified),
    url: d.discussionurl || d.url };
}

function compactQuiz(q, now) {
  let availability = "open";
  if (q.timeclose && q.timeclose < now) availability = "closed";
  else if (q.timeopen && q.timeopen > now) availability = "not_open_yet";
  return {
    id: q.id,
    course_id: q.course,
    course_module_id: q.coursemodule || null,
    name: text(q.name),
    description: text(q.intro),
    opens: iso(q.timeopen),
    closes: iso(q.timeclose),
    availability,
    time_limit_seconds: q.timelimit || 0,
    attempts_allowed: q.attempts || 0,
    grade_max: q.grade ?? null,
    grade_method: q.grademethod ?? null,
    questions_per_page: q.questionsperpage ?? null,
    shuffle_answers: Boolean(q.shuffleanswers),
  };
}

export function normalizeQuizzes(payload, { includeClosed = false, nowMs = Date.now() } = {}) {
  const now = Math.floor(nowMs / 1000);
  return {
    quizzes: (payload?.quizzes || [])
      .filter((quiz) => includeClosed || !quiz.timeclose || quiz.timeclose >= now)
      .map((quiz) => compactQuiz(quiz, now))
      .sort((left, right) => Date.parse(left.closes || "9999-12-31") - Date.parse(right.closes || "9999-12-31")),
    warnings: sanitizeWarnings(payload?.warnings),
  };
}

export function normalizeGrades(payload, { includeHidden = false } = {}) {
  const reports = (payload?.usergrades || []).map((report) => ({
    course_id: report.courseid ?? null,
    user_id: report.userid ?? null,
    user_name: text(report.userfullname),
    items: (report.gradeitems || [])
      .filter((item) => includeHidden || !item.gradeishidden)
      .map((item) => ({
        id: item.id ?? null,
        name: text(item.itemname),
        item_type: item.itemtype || null,
        activity_type: item.itemmodule || null,
        course_module_id: item.cmid ?? null,
        grade: item.gradeformatted || null,
        raw_grade: finiteNumber(item.graderaw),
        minimum: finiteNumber(item.grademin),
        maximum: finiteNumber(item.grademax),
        percentage: item.percentageformatted || null,
        letter_grade: item.lettergradeformatted || null,
        weight: item.weightformatted || null,
        submitted_at: iso(item.gradedatesubmitted),
        graded_at: iso(item.gradedategraded),
        hidden: Boolean(item.gradeishidden),
        locked: Boolean(item.gradeislocked),
        overridden: Boolean(item.gradeisoverridden),
        feedback: text(item.feedback),
      })),
  }));
  return { reports, warnings: sanitizeWarnings(payload?.warnings) };
}

export function normalizeCourseUpdates(payload, { courseId, sinceUnix, checkedAt = Math.floor(Date.now() / 1000) } = {}) {
  const changes = (payload?.instances || []).flatMap((instance) => (instance.updates || []).map((update) => ({
    context_level: instance.contextlevel || null,
    context_id: instance.id ?? null,
    name: text(update.name),
    changed_at: iso(update.timeupdated),
    changed_at_unix: finiteInteger(update.timeupdated),
    item_ids: Array.isArray(update.itemids)
      ? update.itemids.map(finiteInteger).filter((value) => value !== null)
      : [],
  }))).sort((left, right) => (left.changed_at_unix ?? 0) - (right.changed_at_unix ?? 0));
  return {
    course_id: courseId ?? null,
    since: { unix: sinceUnix ?? null, iso: iso(sinceUnix) },
    checked_at: { unix: checkedAt, iso: iso(checkedAt) },
    next_since_unix: checkedAt,
    change_count: changes.length,
    changes,
    warnings: sanitizeWarnings(payload?.warnings),
  };
}

export function normalizeActivityCompletion(payload, { courseId, includeUntracked = false } = {}) {
  const activities = (payload?.statuses || [])
    .filter((status) => status?.uservisible !== false)
    .map((status) => ({
      course_module_id: finiteInteger(status.cmid),
      activity_type: status.modname || null,
      instance_id: finiteInteger(status.instance),
      state: completionState(status.state),
      state_code: finiteInteger(status.state),
      completed_at: iso(status.timecompleted),
      tracking: trackingMode(status.tracking),
      tracking_code: finiteInteger(status.tracking),
      has_completion: status.hascompletion !== false && Number(status.tracking) !== 0,
      automatic: Boolean(status.isautomatic),
      overall_complete: Boolean(status.isoverallcomplete),
      affects_availability: Boolean(status.valueused),
      overridden: status.overrideby !== undefined && status.overrideby !== null,
      details: (status.details || []).map((detail) => ({
        rule: text(detail.rulename),
        met: Boolean(detail.rulevalue?.status),
        description: text(detail.rulevalue?.description),
      })),
    }))
    .filter((activity) => includeUntracked || activity.has_completion);
  return {
    course_id: courseId ?? null,
    summary: {
      tracked: activities.filter((activity) => activity.has_completion).length,
      complete: activities.filter((activity) => ["complete", "complete_pass", "complete_fail"].includes(activity.state)).length,
      incomplete: activities.filter((activity) => activity.state === "incomplete").length,
      passed: activities.filter((activity) => activity.state === "complete_pass").length,
      failed: activities.filter((activity) => activity.state === "complete_fail").length,
    },
    activities,
    warnings: sanitizeWarnings(payload?.warnings),
    note: "Completion and pass/fail labels reproduce Moodle's recorded state; the connector does not infer them.",
  };
}

function completionState(value) {
  return ({ 0: "incomplete", 1: "complete", 2: "complete_pass", 3: "complete_fail" })[Number(value)] || "unknown";
}

function trackingMode(value) {
  return ({ 0: "none", 1: "manual", 2: "automatic" })[Number(value)] || "unknown";
}

function sanitizeWarnings(warnings) {
  return (warnings || []).map((warning) => ({
    item: warning.item || null,
    item_id: warning.itemid ?? null,
    code: warning.warningcode || null,
    message: text(warning.message),
  }));
}

function iso(value) {
  if (!value) return null;
  const seconds = finiteNumber(value);
  return seconds === null ? null : new Date(seconds * 1000).toISOString();
}
function finiteNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
function finiteInteger(value) {
  const number = finiteNumber(value);
  return Number.isSafeInteger(number) ? number : null;
}
function text(value) {
  return String(value || "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/[ \t]+/g, " ").trim();
}

export async function buildStudyBrief(client, { horizonDays = 7, includeOverdueDays = 7, nowMs = Date.now() } = {}) {
  const now = Math.floor(nowMs / 1000);
  const windowEnd = now + horizonDays * 86_400;
  const overdueStart = now - includeOverdueDays * 86_400;
  const [coursesResult, assignmentsResult, quizzesResult, eventsResult] = await Promise.allSettled([
    client.listCourses(),
    client.listAssignments([]),
    client.listQuizzes([]),
    client.getUpcomingEvents(),
  ]);

  const sourceStatus = {
    courses: sourceResult(coursesResult),
    assignments: sourceResult(assignmentsResult),
    quizzes: sourceResult(quizzesResult),
    calendar: sourceResult(eventsResult),
  };
  const courses = coursesResult.status === "fulfilled"
    ? (coursesResult.value || []).filter((course) => !course.enddate || course.enddate >= now).map(compactCourse)
    : [];
  const courseNames = new Map(courses.map((course) => [course.id, course.name]));
  const calendarEvents = eventsResult.status === "fulfilled" ? (eventsResult.value?.events || []) : [];
  const assignmentEvents = new Map(calendarEvents
    .filter((event) => event.modulename === "assign" && event.instance)
    .map((event) => [`${event.courseid}:${event.instance}`, event]));

  const assignments = assignmentsResult.status === "fulfilled"
    ? (assignmentsResult.value?.courses || []).flatMap((course) => (course.assignments || []).map((assignment) => ({ course, assignment })))
    : [];
  const deadlines = [];
  const undatedAssignments = [];
  const mergedEventIds = new Set();

  for (const { course, assignment } of assignments) {
    const courseId = course.id;
    const courseName = text(course.fullname || course.shortname || courseNames.get(courseId));
    if (!assignment.duedate) {
      undatedAssignments.push({ assignment_id: assignment.id, course_id: courseId, course_name: courseName,
        title: text(assignment.name), instructions_preview: preview(assignment.intro) });
      continue;
    }
    if (assignment.duedate < overdueStart || assignment.duedate > windowEnd) continue;
    const matchingEvent = assignmentEvents.get(`${courseId}:${assignment.id}`);
    if (matchingEvent) mergedEventIds.add(matchingEvent.id);
    deadlines.push({
      kind: "assignment",
      assignment_id: assignment.id,
      course_id: courseId,
      course_name: courseName,
      title: text(assignment.name),
      due: iso(assignment.duedate),
      cutoff: iso(assignment.cutoffdate),
      timing: assignmentTiming(assignment, now),
      hours_until_due: hoursBetween(now, assignment.duedate),
      instructions_preview: preview(assignment.intro),
      url: matchingEvent?.url || null,
      sources: matchingEvent ? ["assignments", "calendar"] : ["assignments"],
    });
  }

  const quizzes = quizzesResult.status === "fulfilled" ? (quizzesResult.value?.quizzes || []) : [];
  for (const quiz of quizzes) {
    if (!quiz.timeclose || quiz.timeclose < overdueStart || quiz.timeclose > windowEnd) continue;
    const matchingEvent = calendarEvents.find((event) => event.modulename === "quiz" && event.instance === quiz.id
      && event.courseid === quiz.course && Math.abs(event.timestart - quiz.timeclose) <= 60);
    if (matchingEvent) mergedEventIds.add(matchingEvent.id);
    deadlines.push({
      kind: "quiz",
      quiz_id: quiz.id,
      course_id: quiz.course,
      course_name: courseNames.get(quiz.course) || null,
      title: text(quiz.name),
      opens: iso(quiz.timeopen),
      due: iso(quiz.timeclose),
      timing: quiz.timeclose < now ? "closed_recently"
        : quiz.timeclose - now <= 86_400 ? "within_24_hours" : "upcoming",
      availability: quiz.timeclose < now ? "closed" : quiz.timeopen && quiz.timeopen > now ? "not_open_yet" : "open",
      hours_until_due: hoursBetween(now, quiz.timeclose),
      time_limit_seconds: quiz.timelimit || 0,
      attempts_allowed: quiz.attempts || 0,
      url: matchingEvent?.url || null,
      sources: matchingEvent ? ["quizzes", "calendar"] : ["quizzes"],
    });
  }

  for (const event of calendarEvents) {
    if (mergedEventIds.has(event.id) || !event.timestart || event.timestart < now || event.timestart > windowEnd) continue;
    deadlines.push({
      kind: "calendar_event",
      event_id: event.id,
      course_id: event.courseid || null,
      course_name: courseNames.get(event.courseid) || null,
      title: text(event.name),
      start: iso(event.timestart),
      timing: event.timestart - now <= 86_400 ? "within_24_hours" : "upcoming",
      hours_until_start: hoursBetween(now, event.timestart),
      activity_type: event.modulename || null,
      duration_seconds: event.timeduration || 0,
      url: event.url || null,
      sources: ["calendar"],
    });
  }

  deadlines.sort((left, right) => Date.parse(left.due || left.start) - Date.parse(right.due || right.start));
  undatedAssignments.sort((left, right) => left.course_name.localeCompare(right.course_name) || left.title.localeCompare(right.title));
  return {
    generated_at: new Date(now * 1000).toISOString(),
    window: { from: new Date(overdueStart * 1000).toISOString(), to: new Date(windowEnd * 1000).toISOString(),
      horizon_days: horizonDays, include_overdue_days: includeOverdueDays },
    source_status: sourceStatus,
    summary: {
      current_courses: courses.length,
      deadlines: deadlines.length,
      overdue_open: deadlines.filter((item) => item.timing === "overdue_open").length,
      within_24_hours: deadlines.filter((item) => item.timing === "within_24_hours").length,
      quiz_deadlines: deadlines.filter((item) => item.kind === "quiz").length,
      undated_assignments: undatedAssignments.length,
    },
    courses,
    deadlines,
    undated_assignments: undatedAssignments.slice(0, 50),
  };
}

function sourceResult(result) {
  if (result.status === "fulfilled") return { ok: true };
  if (result.reason instanceof MoodleError) {
    return { ok: false, error: result.reason.code, message: sanitizeMessage(result.reason.message) };
  }
  return { ok: false, error: "unavailable", message: "Moodle source unavailable" };
}

function assignmentTiming(assignment, now) {
  if (assignment.cutoffdate && assignment.cutoffdate < now) return "closed_recently";
  if (assignment.duedate < now) return "overdue_open";
  return assignment.duedate - now <= 86_400 ? "within_24_hours" : "upcoming";
}

function hoursBetween(from, to) { return Math.round(((to - from) / 3600) * 10) / 10; }
function preview(value, limit = 500) {
  const clean = text(value);
  return clean.length > limit ? `${clean.slice(0, limit - 1).trimEnd()}…` : clean;
}
function sanitizeMessage(value) {
  return String(value || "Moodle source unavailable")
    .replace(/([?&](?:wstoken|token)=)[^&#\s]+/gi, "$1[REDACTED]")
    .replace(/\b[0-9a-f]{32}\b/gi, "[REDACTED]");
}

export function createApp({ client, connectorKey, allowedHosts = LOCAL_ALLOWED_HOSTS }) {
  if (!connectorKey || connectorKey.length < 24) throw new Error("CONNECTOR_API_KEY must be at least 24 characters");
  const app = createMcpExpressApp({ host: "0.0.0.0", allowedHosts: validateAllowedHosts(allowedHosts) });
  app.get("/healthz", (_req, res) => res.status(200).json({ ok: true, service: "vu-moodle", version: "0.1.12" }));
  app.all("/mcp", async (req, res) => {
    if (!authorized(req.headers.authorization, connectorKey)) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="vu-moodle"');
      return res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Authentication required" }, id: null });
    }
    if (req.method !== "POST") return res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
    const server = createServer(client);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => { transport.close(); server.close(); });
    try { await server.connect(transport); await transport.handleRequest(req, res, req.body); }
    catch (error) {
      console.error({ name: error?.name, message: error?.message });
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
    }
  });
  return app;
}

export function parseAllowedHosts(value) {
  if (value === undefined) return [...LOCAL_ALLOWED_HOSTS];
  return validateAllowedHosts(String(value).split(",").map((host) => host.trim()).filter(Boolean));
}

function validateAllowedHosts(hosts) {
  if (!Array.isArray(hosts) || hosts.length === 0 || hosts.length > 50) {
    throw new Error("ALLOWED_HOSTS must contain between 1 and 50 hostnames");
  }
  const normalized = hosts.map((rawHost) => {
    const host = String(rawHost).trim().toLowerCase();
    if (!host || host === "*" || host.includes("/") || host.includes("@")) {
      throw new Error(`Invalid ALLOWED_HOSTS entry: ${rawHost}`);
    }
    let parsed;
    try { parsed = new URL(`http://${host}`); }
    catch { throw new Error(`Invalid ALLOWED_HOSTS entry: ${rawHost}`); }
    if (parsed.port || parsed.hostname !== host) throw new Error(`Invalid ALLOWED_HOSTS entry: ${rawHost}`);
    return parsed.hostname;
  });
  return [...new Set(normalized)];
}

function authorized(header, key) {
  if (!header?.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(header.slice(7));
  const expected = Buffer.from(key);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function isMainModule(metaUrl, argvPath) {
  return Boolean(argvPath && metaUrl === pathToFileURL(argvPath).href);
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const client = new MoodleClient({ baseUrl: process.env.VU_MOODLE_BASE_URL || "https://emokymai.vu.lt", token: process.env.VU_MOODLE_TOKEN });
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535");
  createApp({ client, connectorKey: process.env.CONNECTOR_API_KEY,
    allowedHosts: parseAllowedHosts(process.env.ALLOWED_HOSTS) }).listen(port, "0.0.0.0",
    () => console.log(`VU Moodle MCP listening on port ${port}`));
}
