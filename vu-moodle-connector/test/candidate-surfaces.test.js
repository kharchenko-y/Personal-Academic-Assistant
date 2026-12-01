import assert from "node:assert/strict";
import test from "node:test";
import {
  discoverCandidateReadSurfaces,
  MOODLE_CANDIDATE_READ_SURFACES,
} from "../src/candidate-surfaces.js";

test("candidate catalog is deterministic and authorization follows the audited connector allowlist", () => {
  assert.equal(MOODLE_CANDIDATE_READ_SURFACES.length >= 15, true);
  assert.equal(new Set(MOODLE_CANDIDATE_READ_SURFACES.map((item) => item.id)).size, MOODLE_CANDIDATE_READ_SURFACES.length);
  for (const surface of MOODLE_CANDIDATE_READ_SURFACES) {
    assert.equal(Array.isArray(surface.functions), true);
    assert.equal(surface.functions.length > 0, true);
    assert.equal(typeof surface.auditStatus, "string");
  }

  const byId = Object.fromEntries(MOODLE_CANDIDATE_READ_SURFACES.map((item) => [item.id, item]));
  for (const id of ["resource_files", "pages", "urls", "labels", "books", "h5p_activities", "scorm_packages", "feedback_forms", "databases", "choices"]) {
    assert.equal(byId[id].auditStatus, "audited_safe_read", id);
    assert.equal(byId[id].connectorAuthorization, "allowlisted", id);
  }
  assert.equal(byId.forum_replies.auditStatus, "rejected_semantic_write_risk");
  assert.equal(byId.forum_replies.connectorAuthorization, "not_allowlisted");
  assert.equal(byId.calendar_action_events.connectorAuthorization, "not_allowlisted");
});

test("advertisement discovery remains separate from audit and runtime verification", () => {
  const discovered = discoverCandidateReadSurfaces({
    functions: [
      { name: "mod_forum_get_discussion_posts" },
      { name: "mod_resource_get_resources_by_courses" },
    ],
  });
  const replies = discovered.find((item) => item.id === "forum_replies");
  const resources = discovered.find((item) => item.id === "resource_files");
  const pages = discovered.find((item) => item.id === "pages");

  assert.equal(replies.discoveryStatus, "advertised");
  assert.deepEqual(replies.advertisedFunctions, ["mod_forum_get_discussion_posts"]);
  assert.equal(replies.auditStatus, "rejected_semantic_write_risk");
  assert.equal(replies.connectorAuthorization, "not_allowlisted");
  assert.equal(replies.runtimeStatus, "untried");

  assert.equal(resources.discoveryStatus, "advertised");
  assert.equal(resources.auditStatus, "audited_safe_read");
  assert.equal(resources.connectorAuthorization, "allowlisted");
  assert.equal(resources.runtimeStatus, "untried");

  assert.equal(pages.discoveryStatus, "not_advertised");
  assert.equal(pages.connectorAuthorization, "allowlisted");
  assert.equal(pages.runtimeStatus, "untried");
});

test("multi-function surface distinguishes partial advertisement from full advertisement", () => {
  const partial = discoverCandidateReadSurfaces({
    functions: [{ name: "mod_wiki_get_wikis_by_courses" }],
  }).find((item) => item.id === "wikis");

  assert.equal(partial.discoveryStatus, "partial");
  assert.deepEqual(partial.advertisedFunctions, ["mod_wiki_get_wikis_by_courses"]);
  assert.equal(partial.missingFunctions.length, 3);
  assert.equal(partial.auditStatus, "rejected_semantic_write_risk");
  assert.equal(partial.connectorAuthorization, "not_allowlisted");

  const all = discoverCandidateReadSurfaces({
    functions: partial.functions.map((name) => ({ name })),
  }).find((item) => item.id === "wikis");
  assert.equal(all.discoveryStatus, "advertised");
  assert.equal(all.missingFunctions.length, 0);
  assert.equal(all.auditStatus, "rejected_semantic_write_risk");
  assert.equal(all.connectorAuthorization, "not_allowlisted");
});

test("missing advertised function list remains unknown rather than unavailable", () => {
  const discovered = discoverCandidateReadSurfaces({});
  assert.equal(discovered.every((item) => item.discoveryStatus === "unknown"), true);
  assert.equal(discovered.every((item) => item.missingFunctions.length === 0), true);
});

test("malformed advertised entries cannot become candidate evidence", () => {
  const replies = discoverCandidateReadSurfaces({
    functions: [
      { name: "mod_forum_get_discussion_posts" },
      { name: "../../write" },
      null,
      123,
    ],
  }).find((item) => item.id === "forum_replies");
  assert.equal(replies.discoveryStatus, "advertised");
});
