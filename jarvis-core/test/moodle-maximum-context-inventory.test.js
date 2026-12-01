import assert from "node:assert/strict";
import test from "node:test";
import { buildMoodleMaximumContextInventory } from "../src/academic/moodle-maximum-context-inventory.js";
import { MOODLE_CANDIDATE_READ_SURFACES } from "../../vu-moodle-connector/src/candidate-surfaces.js";

test("old capability snapshot is unknown for discovery but keeps current local audit policy visible", () => {
  const model = buildMoodleMaximumContextInventory({
    advertisedFunctionList: true,
    supportedFunctions: ["core_webservice_get_site_info"],
    unavailableFunctions: ["core_calendar_get_calendar_upcoming"],
    capabilities: { profile: { status: "available" } },
  });
  assert.equal(model.version, "moodle-maximum-context-inventory-v2");
  assert.equal(model.snapshotAvailable, true);
  assert.equal(model.discoveryAvailable, false);
  assert.equal(model.summary.candidateSurfaces >= 15, true);
  assert.equal(model.summary.unknown, model.summary.candidateSurfaces);
  assert.equal(model.limitation.code, "capability_snapshot_predates_maximum_context_discovery");

  const expectedAuditedSafe = MOODLE_CANDIDATE_READ_SURFACES
    .filter((surface) => surface.auditStatus === "audited_safe_read").length;
  const expectedRejected = MOODLE_CANDIDATE_READ_SURFACES
    .filter((surface) => surface.auditStatus === "rejected_semantic_write_risk").length;
  const expectedAllowlisted = MOODLE_CANDIDATE_READ_SURFACES
    .filter((surface) => surface.connectorAuthorization === "allowlisted").length;

  assert.equal(model.summary.auditedSafeRead, expectedAuditedSafe);
  assert.equal(model.summary.rejectedSemanticWriteRisk, expectedRejected);
  assert.equal(model.summary.allowlisted, expectedAllowlisted);
  assert.equal(model.summary.runtimeVerified, 0);

  const replies = model.candidates.find((item) => item.id === "forum_replies");
  const wiki = model.candidates.find((item) => item.id === "wikis");
  const resources = model.candidates.find((item) => item.id === "resource_files");
  assert.equal(replies.discoveryStatus, "snapshot_predates_discovery");
  assert.equal(replies.auditStatus, "rejected_semantic_write_risk");
  assert.equal(replies.connectorAuthorization, "not_allowlisted");
  assert.equal(wiki.discoveryStatus, "snapshot_predates_discovery");
  assert.equal(wiki.auditStatus, "rejected_semantic_write_risk");
  assert.equal(wiki.connectorAuthorization, "not_allowlisted");
  assert.equal(resources.discoveryStatus, "snapshot_predates_discovery");
  assert.equal(resources.auditStatus, "audited_safe_read");
  assert.equal(resources.connectorAuthorization, "allowlisted");
});

test("complete snapshot keeps provider advertisement separate from local authorization", () => {
  const candidateReadSurfaces = MOODLE_CANDIDATE_READ_SURFACES.map((surface) => ({
    id: surface.id,
    discoveryStatus: surface.id === "forum_replies"
      ? "advertised"
      : surface.id === "resource_files"
        ? "not_advertised"
        : "unknown",
    advertisedFunctions: surface.id === "forum_replies" ? ["mod_forum_get_discussion_posts"] : [],
    missingFunctions: surface.id === "resource_files" ? ["mod_resource_get_resources_by_courses"] : [],
  }));
  const model = buildMoodleMaximumContextInventory({
    advertisedFunctionList: true,
    supportedFunctions: ["core_webservice_get_site_info"],
    unavailableFunctions: [],
    capabilities: {},
    candidateReadSurfaces,
  });
  const replies = model.candidates.find((item) => item.id === "forum_replies");
  const resources = model.candidates.find((item) => item.id === "resource_files");
  assert.equal(model.discoveryAvailable, true);
  assert.equal(replies.discoveryStatus, "advertised");
  assert.equal(replies.runtimeStatus, "untried");
  assert.equal(replies.auditStatus, "rejected_semantic_write_risk");
  assert.equal(replies.connectorAuthorization, "not_allowlisted");
  assert.equal(resources.discoveryStatus, "not_advertised");
  assert.equal(resources.auditStatus, "audited_safe_read");
  assert.equal(resources.connectorAuthorization, "allowlisted");
  assert.equal(resources.runtimeStatus, "untried");
  assert.equal(model.limitation, null);
});

test("partial candidate payload is incomplete evidence rather than partial proof", () => {
  const model = buildMoodleMaximumContextInventory({
    advertisedFunctionList: true,
    candidateReadSurfaces: [{
      id: "forum_replies",
      discoveryStatus: "advertised",
      advertisedFunctions: ["mod_forum_get_discussion_posts"],
      missingFunctions: [],
    }],
  });
  assert.equal(model.discoveryAvailable, false);
  assert.equal(model.summary.advertised, 0);
  assert.equal(model.summary.unknown, model.summary.candidateSurfaces);
  assert.equal(model.limitation.code, "capability_candidate_discovery_incomplete");
});

test("missing capability snapshot stays unknown instead of implying no candidates exist", () => {
  const model = buildMoodleMaximumContextInventory(null);
  assert.equal(model.snapshotAvailable, false);
  assert.equal(model.discoveryAvailable, false);
  assert.equal(model.summary.notAdvertised, 0);
  assert.equal(model.limitation.code, "capability_snapshot_uninitialized");
});
