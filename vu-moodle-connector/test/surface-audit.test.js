import assert from "node:assert/strict";
import test from "node:test";
import { READ_ONLY_FUNCTIONS } from "../src/moodle-client.js";
import { getMoodleSurfaceAudit, MOODLE_SURFACE_AUDITS } from "../src/surface-audit.js";

test("provider-declared reads with semantic writes remain rejected and blocked", () => {
  const forum = getMoodleSurfaceAudit("forum_replies");
  assert.equal(forum.providerDeclaredType, "read");
  assert.equal(forum.status, "rejected_semantic_write_risk");
  assert.equal(forum.functions.includes("mod_forum_get_discussion_posts"), true);
  assert.equal(READ_ONLY_FUNCTIONS.has("mod_forum_get_discussion_posts"), false);
  assert.match(forum.note, /mark returned posts as read/i);

  const wiki = getMoodleSurfaceAudit("wikis");
  assert.equal(wiki.providerDeclaredType, "read");
  assert.equal(wiki.status, "rejected_semantic_write_risk");
  assert.match(wiki.note, /wiki_refresh_cachedcontent/i);
  for (const functionName of wiki.functions) assert.equal(READ_ONLY_FUNCTIONS.has(functionName), false, functionName);
});

test("first course-content wave is audited safe and already connector-authorized", () => {
  for (const id of ["resource_files", "pages", "urls", "labels", "books"]) {
    const audit = getMoodleSurfaceAudit(id);
    assert.equal(audit.status, "audited_safe_read", id);
    assert.equal(audit.providerDeclaredType, "read", id);
    assert.equal(audit.functions.length, 1, id);
    assert.equal(audit.reviewedAgainst.includes("Moodle 5.2 stable"), true, id);
    assert.equal(READ_ONLY_FUNCTIONS.has(audit.functions[0]), true, id);
  }
});

test("H5P, SCORM, Feedback, Database and Choice structure reads are connector-authorized", () => {
  const h5p = getMoodleSurfaceAudit("h5p_activities");
  assert.equal(h5p.status, "audited_safe_read");
  assert.deepEqual(h5p.functions, ["mod_h5pactivity_get_h5pactivities_by_courses"]);
  assert.equal(READ_ONLY_FUNCTIONS.has("mod_h5pactivity_get_h5pactivities_by_courses"), true);
  assert.match(h5p.note, /Attempts\/results remain a separate privacy review/i);

  const scorm = getMoodleSurfaceAudit("scorm_packages");
  assert.equal(scorm.status, "audited_safe_read");
  assert.equal(scorm.providerDeclaredType, "read");
  assert.deepEqual(scorm.functions, [
    "mod_scorm_get_scorms_by_courses",
    "mod_scorm_get_scorm_scoes",
  ]);
  for (const functionName of scorm.functions) {
    assert.equal(READ_ONLY_FUNCTIONS.has(functionName), true, functionName);
  }
  assert.match(scorm.note, /Keep user tracking reads outside this surface/i);

  const feedback = getMoodleSurfaceAudit("feedback_forms");
  assert.equal(feedback.status, "audited_safe_read");
  assert.equal(feedback.providerDeclaredType, "read");
  assert.deepEqual(feedback.functions, [
    "mod_feedback_get_feedbacks_by_courses",
    "mod_feedback_get_items",
  ]);
  for (const functionName of feedback.functions) {
    assert.equal(READ_ONLY_FUNCTIONS.has(functionName), true, functionName);
  }
  assert.match(feedback.note, /Do not automatically broaden/i);
  assert.match(feedback.note, /responses|analysis|reports|non-respondents/i);

  const databases = getMoodleSurfaceAudit("databases");
  assert.equal(databases.status, "audited_safe_read");
  assert.equal(databases.providerDeclaredType, "read");
  assert.deepEqual(databases.functions, [
    "mod_data_get_databases_by_courses",
    "mod_data_get_fields",
  ]);
  for (const functionName of databases.functions) {
    assert.equal(READ_ONLY_FUNCTIONS.has(functionName), true, functionName);
  }
  assert.match(databases.note, /Entry\/search APIs can expose user-generated or personal data/i);

  const choices = getMoodleSurfaceAudit("choices");
  assert.equal(choices.status, "audited_safe_read");
  assert.equal(choices.providerDeclaredType, "read");
  assert.deepEqual(choices.functions, [
    "mod_choice_get_choices_by_courses",
    "mod_choice_get_choice_options",
  ]);
  for (const functionName of choices.functions) {
    assert.equal(READ_ONLY_FUNCTIONS.has(functionName), true, `choices:${functionName}`);
  }
  assert.match(choices.note, /aggregate answer counts/i);
  assert.match(choices.note, /authenticated user's checked state/i);
  assert.match(choices.note, /get_choice_results outside/i);
});

test("other newly audited remaining surfaces stay blocked until a separate authorization change", () => {
  for (const id of [
    "glossaries",
    "course_competencies",
  ]) {
    const audit = getMoodleSurfaceAudit(id);
    assert.equal(audit.status, "audited_safe_read", id);
    assert.equal(audit.providerDeclaredType, "read", id);
    assert.equal(audit.reviewedAgainst.includes("Moodle 5.2 stable"), true, id);
    for (const functionName of audit.functions) {
      assert.equal(READ_ONLY_FUNCTIONS.has(functionName), false, `${id}:${functionName}`);
    }
  }
});

test("parameter-constrained reads are explicit and remain blocked", () => {
  for (const id of ["lessons", "workshops"]) {
    const audit = getMoodleSurfaceAudit(id);
    assert.equal(audit.status, "audited_safe_read_with_parameter_contract", id);
    assert.equal(audit.providerDeclaredType, "read", id);
    for (const functionName of audit.functions) {
      assert.equal(READ_ONLY_FUNCTIONS.has(functionName), false, `${id}:${functionName}`);
    }
  }
  assert.match(getMoodleSurfaceAudit("lessons").note, /review=false/i);
  assert.match(getMoodleSurfaceAudit("workshops").note, /userid=0/i);
});

test("calendar action-event feed is audited with a strict read contract and stays blocked", () => {
  const audit = getMoodleSurfaceAudit("calendar_action_events");
  assert.equal(audit.status, "audited_safe_read_with_parameter_contract");
  assert.equal(audit.providerDeclaredType, "read");
  assert.deepEqual(audit.functions, ["core_calendar_get_action_events_by_timesort"]);
  assert.equal(READ_ONLY_FUNCTIONS.has("core_calendar_get_action_events_by_timesort"), false);
  assert.match(audit.note, /userid.*current\/null/i);
  assert.match(audit.note, /limittononsuspendedevents=true/i);
  assert.match(audit.note, /previous provider page lastid/i);
  assert.match(audit.note, /visible actionable events only/i);
  assert.match(audit.note, /sesskey-bearing editurl/i);
});

test("calendar upcoming view is safe to read but explicitly non-authoritative and stays blocked", () => {
  const audit = getMoodleSurfaceAudit("calendar_upcoming_view");
  assert.equal(audit.status, "audited_safe_read_limited_coverage");
  assert.equal(audit.providerDeclaredType, "read");
  assert.deepEqual(audit.functions, ["core_calendar_get_calendar_upcoming_view"]);
  assert.equal(READ_ONLY_FUNCTIONS.has("core_calendar_get_calendar_upcoming_view"), false);
  assert.match(audit.note, /calendar_lookahead/i);
  assert.match(audit.note, /calendar_maxevents/i);
  assert.match(audit.note, /Never treat an empty or short result as complete Calendar coverage/i);
  assert.match(audit.note, /sesskey-bearing editurl/i);
});

test("unknown surface remains explicitly not audited", () => {
  const audit = getMoodleSurfaceAudit("future_surface");
  assert.equal(audit.status, "not_audited");
  assert.equal(audit.providerDeclaredType, null);
  assert.deepEqual(audit.functions, []);
});

test("audit registry ids are unique and every recorded function is syntactically bounded", () => {
  const ids = Object.keys(MOODLE_SURFACE_AUDITS);
  assert.equal(new Set(ids).size, ids.length);
  for (const audit of Object.values(MOODLE_SURFACE_AUDITS)) {
    for (const functionName of audit.functions) {
      assert.match(functionName, /^[a-z][a-z0-9_]{2,127}$/);
    }
  }
});
