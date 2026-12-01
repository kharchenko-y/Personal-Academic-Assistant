import assert from "node:assert/strict";
import test from "node:test";
import { buildTeamsCoverage, normalizeTeamsBridgeHealth } from "../src/academic/teams-coverage.js";

const nowUnix = Math.floor(Date.parse("2026-09-04T12:00:00Z") / 1000);

function health(bridge, overrides = {}) {
  return {
    bridge,
    status: "healthy",
    checkedAtUnix: nowUnix,
    lastSuccessUnix: nowUnix,
    ...overrides,
  };
}

test("no bridge is not connected and cannot prove absence", () => {
  const model = buildTeamsCoverage([], { nowUnix });
  assert.equal(model.state, "not_connected");
  assert.equal(model.canClaimNoNewChannelMessages, false);
  assert.equal(model.limitations.some((item) => item.code === "teams_not_connected"), true);
});

test("one healthy notification bridge remains limited and cannot prove no messages", () => {
  const model = buildTeamsCoverage([health("windows_notification")], { nowUnix });
  assert.equal(model.state, "limited");
  assert.equal(model.capabilities.channel_messages.status, "single_path");
  assert.equal(model.canClaimNoNewChannelMessages, false);
});

test("mail plus Windows becomes multipath but still cannot claim complete channel coverage", () => {
  const model = buildTeamsCoverage([
    health("windows_notification"),
    health("mail_bridge"),
  ], { nowUnix });
  assert.equal(model.state, "multi_path");
  assert.equal(model.capabilities.channel_messages.status, "multi_path");
  assert.deepEqual(model.capabilities.channel_messages.healthyBridges, ["mail_bridge", "windows_notification"]);
  assert.equal(model.canClaimNoNewChannelMessages, false);
  assert.equal(model.limitations.some((item) => item.code === "teams_channel_absence_unproven"), true);
});

test("authoritative complete Graph scope may prove channel-message absence for its scope", () => {
  const model = buildTeamsCoverage([
    health("graph", { scopeComplete: true }),
  ], { nowUnix });
  assert.equal(model.capabilities.channel_messages.status, "verified_for_scope");
  assert.equal(model.canClaimNoNewChannelMessages, true);
});

test("synced files may be authoritative for files without proving messages", () => {
  const model = buildTeamsCoverage([
    health("synced_file", { scopeComplete: true }),
  ], { nowUnix });
  assert.equal(model.capabilities.files.status, "verified_for_scope");
  assert.equal(model.capabilities.channel_messages.status, "uncovered");
  assert.equal(model.canClaimNoNewChannelMessages, false);
});

test("degraded bridge remains visible and does not silently inherit health from peers", () => {
  const model = buildTeamsCoverage([
    health("mail_bridge"),
    health("ui_shadow", { status: "failed", lastSuccessUnix: nowUnix - 300, errorCode: "selector_changed" }),
  ], { nowUnix });
  assert.equal(model.state, "limited");
  assert.equal(model.limitations.some((item) => item.code === "selector_changed"), true);
});

test("partial bridge cannot claim complete scope and duplicate bridges fail closed", () => {
  assert.throws(() => normalizeTeamsBridgeHealth(health("mail_bridge", { scopeComplete: true })),
    (error) => error.code === "invalid_teams_bridge_health");
  assert.throws(() => buildTeamsCoverage([
    health("mail_bridge"),
    health("mail_bridge"),
  ], { nowUnix }), (error) => error.code === "duplicate_teams_bridge_health");
});
