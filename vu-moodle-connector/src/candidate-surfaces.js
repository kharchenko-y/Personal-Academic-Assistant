import { READ_ONLY_FUNCTIONS } from "./moodle-client.js";
import { getMoodleSurfaceAudit } from "./surface-audit.js";

const SURFACES = [
  {
    id: "forum_replies",
    priority: "critical",
    domain: "communication",
    functions: ["mod_forum_get_discussion_posts"],
    value: "Read replies inside visible course discussions so announcements/questions are not reduced to discussion headers.",
  },
  {
    id: "calendar_action_events",
    priority: "critical",
    domain: "schedule",
    functions: ["core_calendar_get_action_events_by_timesort"],
    value: "Alternative student-facing action-event feed when the currently audited upcoming function is unavailable.",
  },
  {
    id: "calendar_upcoming_view",
    priority: "high",
    domain: "schedule",
    functions: ["core_calendar_get_calendar_upcoming_view"],
    value: "Alternative Moodle upcoming-calendar view for calendar-only course events.",
  },
  {
    id: "resource_files",
    priority: "high",
    domain: "course_content",
    functions: ["mod_resource_get_resources_by_courses"],
    value: "Enumerate visible Resource activities and their file metadata independently of generic course contents.",
  },
  {
    id: "pages",
    priority: "high",
    domain: "course_content",
    functions: ["mod_page_get_pages_by_courses"],
    value: "Read visible Page activity metadata/content exposed by the official mobile service.",
  },
  {
    id: "urls",
    priority: "high",
    domain: "course_content",
    functions: ["mod_url_get_urls_by_courses"],
    value: "Read visible external URL activities and link metadata.",
  },
  {
    id: "labels",
    priority: "high",
    domain: "course_content",
    functions: ["mod_label_get_labels_by_courses"],
    value: "Preserve instructional text embedded as Label activities rather than treating it as navigation-only metadata.",
  },
  {
    id: "books",
    priority: "high",
    domain: "course_content",
    functions: ["mod_book_get_books_by_courses"],
    value: "Discover visible Book activities for later chapter/content acquisition where provider functions permit it.",
  },
  {
    id: "wikis",
    priority: "medium",
    domain: "course_content",
    functions: ["mod_wiki_get_wikis_by_courses", "mod_wiki_get_subwikis", "mod_wiki_get_subwiki_pages", "mod_wiki_get_page_contents"],
    value: "Read course wiki structure and page contents when used by a course.",
  },
  {
    id: "glossaries",
    priority: "medium",
    domain: "course_content",
    functions: ["mod_glossary_get_glossaries_by_courses", "mod_glossary_get_entries_by_search", "mod_glossary_get_entry_by_id"],
    value: "Read glossary activities and entries used as course reference material.",
  },
  {
    id: "lessons",
    priority: "medium",
    domain: "course_content",
    functions: ["mod_lesson_get_lessons_by_courses", "mod_lesson_get_pages", "mod_lesson_get_page_data"],
    value: "Read Lesson structure and content pages without performing lesson attempts.",
  },
  {
    id: "choices",
    priority: "medium",
    domain: "activity",
    functions: ["mod_choice_get_choices_by_courses", "mod_choice_get_choice_options"],
    value: "Read visible Choice activities and options without submitting a response.",
  },
  {
    id: "feedback_forms",
    priority: "medium",
    domain: "activity",
    functions: ["mod_feedback_get_feedbacks_by_courses", "mod_feedback_get_items"],
    value: "Read visible Feedback activity structure without submitting or exposing other users' responses.",
  },
  {
    id: "h5p_activities",
    priority: "medium",
    domain: "activity",
    functions: ["mod_h5pactivity_get_h5pactivities_by_courses"],
    value: "Discover H5P activities; attempt/result reads require a separate privacy and permission review.",
  },
  {
    id: "scorm_packages",
    priority: "medium",
    domain: "activity",
    functions: ["mod_scorm_get_scorms_by_courses", "mod_scorm_get_scorm_scoes"],
    value: "Discover SCORM packages and their visible SCO structure without altering attempt state.",
  },
  {
    id: "databases",
    priority: "medium",
    domain: "course_content",
    functions: ["mod_data_get_databases_by_courses", "mod_data_get_fields"],
    value: "Discover Database activities and field schemas; entry reads require a separate content/privacy review.",
  },
  {
    id: "workshops",
    priority: "medium",
    domain: "activity",
    functions: ["mod_workshop_get_workshops_by_courses", "mod_workshop_get_user_plan"],
    value: "Read visible Workshop activity metadata and the authenticated user's plan without grading or submission writes.",
  },
  {
    id: "course_competencies",
    priority: "low",
    domain: "course_structure",
    functions: ["core_competency_list_course_competencies"],
    value: "Read formal course competencies when the course actually uses competency tracking.",
  },
];

export const MOODLE_CANDIDATE_READ_SURFACES = Object.freeze(SURFACES.map((surface) => {
  const audit = getMoodleSurfaceAudit(surface.id);
  return Object.freeze({
    ...surface,
    functions: Object.freeze([...surface.functions]),
    auditStatus: audit.status,
    auditNote: audit.note,
    reviewedAgainst: audit.reviewedAgainst,
    connectorAuthorization: surface.functions.every((name) => READ_ONLY_FUNCTIONS.has(name))
      ? "allowlisted"
      : "not_allowlisted",
  });
}));

export function discoverCandidateReadSurfaces(site) {
  const advertised = Array.isArray(site?.functions)
    ? new Set(site.functions.map((entry) => typeof entry === "string" ? entry : entry?.name).filter(validFunctionName))
    : null;

  return Object.freeze(MOODLE_CANDIDATE_READ_SURFACES.map((surface) => {
    const advertisedFunctions = advertised
      ? surface.functions.filter((name) => advertised.has(name))
      : [];
    const missingFunctions = advertised
      ? surface.functions.filter((name) => !advertised.has(name))
      : [];
    return Object.freeze({
      id: surface.id,
      priority: surface.priority,
      domain: surface.domain,
      functions: surface.functions,
      discoveryStatus: advertised === null
        ? "unknown"
        : missingFunctions.length === 0
          ? "advertised"
          : advertisedFunctions.length > 0
            ? "partial"
            : "not_advertised",
      advertisedFunctions: Object.freeze(advertisedFunctions),
      missingFunctions: Object.freeze(missingFunctions),
      auditStatus: surface.auditStatus,
      auditNote: surface.auditNote,
      reviewedAgainst: surface.reviewedAgainst,
      connectorAuthorization: surface.connectorAuthorization,
      runtimeStatus: "untried",
      value: surface.value,
    });
  }));
}

function validFunctionName(value) {
  return typeof value === "string" && /^[a-z][a-z0-9_]{2,127}$/.test(value);
}
