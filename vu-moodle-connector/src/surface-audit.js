const AUDITS = {
  forum_replies: {
    status: "rejected_semantic_write_risk",
    providerDeclaredType: "read",
    functions: ["mod_forum_get_discussion_posts"],
    reviewedAgainst: "Moodle 5.2 stable mod/forum/db/services.php + mod/forum/externallib.php",
    note: "Moodle declares the function as read, but get_discussion_posts may mark returned posts as read when forum tracking is enabled. Jarvis must not allowlist it under the strict no-provider-write policy.",
  },
  calendar_action_events: {
    status: "audited_safe_read_with_parameter_contract",
    providerDeclaredType: "read",
    functions: ["core_calendar_get_action_events_by_timesort"],
    reviewedAgainst: "Moodle 5.2.2+ lib/db/services.php + calendar/externallib.php + calendar/classes/local/api.php + calendar/classes/local/event/data_access/event_vault.php + calendar/classes/local/event/container.php + calendar/classes/external/events_exporter.php + calendar/classes/external/event_exporter.php + calendar/classes/external/event_exporter_base.php",
    note: "Moodle core declares read + readonlysession=true and no durable provider mutation was found. Bind userid to current/null, use an explicit timesort window, limit 1..50, limittononsuspendedevents=true, no search filter, and derive aftereventid only from the previous provider page lastid. This covers visible actionable events only, not the whole Calendar. Strip sesskey-bearing editurl and executable/navigation URLs before logs or persistence; third-party component callbacks remain a provider-runtime caveat.",
  },
  calendar_upcoming_view: {
    status: "audited_safe_read_limited_coverage",
    providerDeclaredType: "read",
    functions: ["core_calendar_get_calendar_upcoming_view"],
    reviewedAgainst: "Moodle 5.2.2+ lib/db/services.php + calendar/externallib.php + calendar/lib.php + calendar/classes/external/calendar_upcoming_exporter.php + calendar/classes/external/calendar_event_exporter.php + calendar/classes/external/event_exporter_base.php",
    note: "Moodle core declares read + readonlysession=true and no durable provider mutation was found, but this is a UI summary bounded by calendar_lookahead and calendar_maxevents configuration/user preferences (defaults 21 days and 10 events; maxevents preference 1..20) which the WS signature cannot override. Never treat an empty or short result as complete Calendar coverage. Strip sesskey-bearing editurl and UI action/navigation URLs before logs or persistence; third-party component callbacks remain a provider-runtime caveat.",
  },
  resource_files: {
    status: "audited_safe_read",
    providerDeclaredType: "read",
    functions: ["mod_resource_get_resources_by_courses"],
    reviewedAgainst: "Moodle 5.2 stable mod/resource/db/services.php + mod/resource/classes/external.php",
    note: "Getter validates visible courses, enumerates visible Resource instances and content file metadata; it does not call the Resource view/event/completion path.",
  },
  pages: {
    status: "audited_safe_read",
    providerDeclaredType: "read",
    functions: ["mod_page_get_pages_by_courses"],
    reviewedAgainst: "Moodle 5.2 stable mod/page/db/services.php + mod/page/classes/external.php",
    note: "Getter validates visible courses and formats Page content/files; it does not call page_view or trigger completion/view events.",
  },
  urls: {
    status: "audited_safe_read",
    providerDeclaredType: "read",
    functions: ["mod_url_get_urls_by_courses"],
    reviewedAgainst: "Moodle 5.2 stable mod/url/db/services.php + mod/url/classes/external.php",
    note: "Getter validates visible courses and returns URL activity metadata; it does not call url_view or trigger completion/view events.",
  },
  labels: {
    status: "audited_safe_read",
    providerDeclaredType: "read",
    functions: ["mod_label_get_labels_by_courses"],
    reviewedAgainst: "Moodle 5.2 stable mod/label/db/services.php + mod/label/classes/external.php",
    note: "Getter validates visible courses and returns formatted Label content without a view/event mutation path.",
  },
  books: {
    status: "audited_safe_read",
    providerDeclaredType: "read",
    functions: ["mod_book_get_books_by_courses"],
    reviewedAgainst: "Moodle 5.2 stable mod/book/db/services.php + mod/book/classes/external.php",
    note: "Getter validates visible courses and returns Book instance metadata; unlike view_book it does not trigger module/chapter viewed events.",
  },
  wikis: {
    status: "rejected_semantic_write_risk",
    providerDeclaredType: "read",
    functions: ["mod_wiki_get_wikis_by_courses", "mod_wiki_get_subwikis", "mod_wiki_get_subwiki_pages", "mod_wiki_get_page_contents"],
    reviewedAgainst: "Moodle 5.2 stable mod/wiki/db/services.php + mod/wiki/classes/external.php",
    note: "The current Wiki bundle is not safe under Jarvis strict read-only semantics: get_subwiki_pages may refresh stale rendered page cache via wiki_refresh_cachedcontent(), causing provider-side persistence. Split inventory and page-content functions before reconsidering authorization.",
  },
  glossaries: {
    status: "audited_safe_read",
    providerDeclaredType: "read",
    functions: ["mod_glossary_get_glossaries_by_courses", "mod_glossary_get_entries_by_search", "mod_glossary_get_entry_by_id"],
    reviewedAgainst: "Moodle 5.2 stable mod/glossary/db/services.php + mod/glossary/classes/external.php + mod/glossary/lib.php",
    note: "Inventory and entry getter/search paths are separated from view_glossary/view_entry event logging. Results may include author, rating and attachment metadata, so normalization must minimize person/profile fields and avoid moderation-only scopes.",
  },
  lessons: {
    status: "audited_safe_read_with_parameter_contract",
    providerDeclaredType: "read",
    functions: ["mod_lesson_get_lessons_by_courses", "mod_lesson_get_pages", "mod_lesson_get_page_data"],
    reviewedAgainst: "Moodle 5.2 stable mod/lesson/db/services.php + mod/lesson/classes/external.php",
    note: "Lesson getters validate access and existing attempt restrictions without launching an attempt. Jarvis must keep review=false for page-data reads and never cross into view_lesson, launch_attempt, process_page or finish_attempt.",
  },
  choices: {
    status: "audited_safe_read",
    providerDeclaredType: "read",
    functions: ["mod_choice_get_choices_by_courses", "mod_choice_get_choice_options"],
    reviewedAgainst: "Moodle 5.2 stable mod/choice/db/services.php + mod/choice/classes/external.php",
    note: "Choice option reads are side-effect free, but the response includes aggregate answer counts and the authenticated user's checked state. Keep get_choice_results outside the surface because it may expose named participant responses depending on course settings/permissions.",
  },
  feedback_forms: {
    status: "audited_safe_read",
    providerDeclaredType: "read",
    functions: ["mod_feedback_get_feedbacks_by_courses", "mod_feedback_get_items"],
    reviewedAgainst: "Moodle 5.2 stable mod/feedback/db/services.php + mod/feedback/classes/external.php",
    note: "Inventory and question-structure reads are separated from view/launch/process/submission paths. Do not automatically broaden this surface to unfinished/finished responses, analysis, reports or non-respondent data.",
  },
  h5p_activities: {
    status: "audited_safe_read",
    providerDeclaredType: "read",
    functions: ["mod_h5pactivity_get_h5pactivities_by_courses"],
    reviewedAgainst: "Moodle 5.2 stable mod/h5pactivity/db/services.php + mod/h5pactivity/classes/external/get_h5pactivities_by_courses.php",
    note: "Getter enumerates visible H5P activities and exports summaries/global save-state settings without launching attempts or firing viewed/log events. Attempts/results remain a separate privacy review.",
  },
  scorm_packages: {
    status: "audited_safe_read",
    providerDeclaredType: "read",
    functions: ["mod_scorm_get_scorms_by_courses", "mod_scorm_get_scorm_scoes"],
    reviewedAgainst: "Moodle 5.2 stable mod/scorm/db/services.php + mod/scorm/classes/external.php",
    note: "Structural SCO reads validate availability and do not launch a SCO or write tracking records. Keep user tracking reads outside this surface; launch and arbitrary extradata fields are untrusted provider metadata.",
  },
  databases: {
    status: "audited_safe_read",
    providerDeclaredType: "read",
    functions: ["mod_data_get_databases_by_courses", "mod_data_get_fields"],
    reviewedAgainst: "Moodle 5.2 stable mod/data/db/services.php + mod/data/classes/external.php",
    note: "Inventory and field-schema reads are the bounded surface. Entry/search APIs can expose user-generated or personal data and require a separate content/privacy review; database view and entry mutations remain excluded.",
  },
  workshops: {
    status: "audited_safe_read_with_parameter_contract",
    providerDeclaredType: "read",
    functions: ["mod_workshop_get_workshops_by_courses", "mod_workshop_get_user_plan"],
    reviewedAgainst: "Moodle 5.2 stable mod/workshop/db/services.php + mod/workshop/classes/external.php",
    note: "Bind get_user_plan to userid=0/current user only. Returned task/action URLs and HTTP methods are untrusted data and must never be followed automatically; peer submissions, assessments and grade reports remain outside this surface.",
  },
  course_competencies: {
    status: "audited_safe_read",
    providerDeclaredType: "read",
    functions: ["core_competency_list_course_competencies"],
    reviewedAgainst: "Moodle 5.2 stable lib/db/services.php + competency/classes/external.php + competency/classes/api.php",
    note: "Lists competencies visible in the course and delegates to the competency read API. User competency, evidence and plan APIs remain outside this surface unless separately privacy-audited.",
  },
};

export const MOODLE_SURFACE_AUDITS = Object.freeze(Object.fromEntries(
  Object.entries(AUDITS).map(([id, audit]) => [id, Object.freeze({
    ...audit,
    functions: Object.freeze([...audit.functions]),
  })]),
));

export function getMoodleSurfaceAudit(surfaceId) {
  const audit = MOODLE_SURFACE_AUDITS[surfaceId];
  if (audit) return audit;
  return Object.freeze({
    status: "not_audited",
    providerDeclaredType: null,
    functions: Object.freeze([]),
    reviewedAgainst: null,
    note: "This maximum-context surface has not yet completed a Jarvis side-effect and privacy audit.",
  });
}
