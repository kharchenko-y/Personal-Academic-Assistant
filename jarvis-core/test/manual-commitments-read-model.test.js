import assert from "node:assert/strict";
import test from "node:test";
import { buildLocalManualCommitmentsReadModel } from "../src/academic/manual-commitments-read-model.js";

const nowUnix = Math.floor(Date.parse("2026-09-04T09:00:00Z") / 1000);

function storeFixture({ status = "verified" } = {}) {
  const payloads = [
    {
      id: "resit-atds",
      title: "ATDS resit",
      domain: "academic",
      kind: "resit",
      obligation: "required",
      status: "active",
      courseName: "ATDS",
      location: null,
      sourceLabel: "user confirmed",
      confirmedAtUnix: nowUnix - 86_400,
      allDay: false,
      pointInTime: false,
      startsUnix: nowUnix + 7 * 86_400,
      endsUnix: nowUnix + 7 * 86_400 + 5_400,
      startDate: null,
      endDateExclusive: null,
    },
    {
      id: "optional-event",
      title: "Optional university event",
      domain: "academic",
      kind: "event",
      obligation: "optional",
      status: "active",
      courseName: null,
      location: null,
      sourceLabel: null,
      confirmedAtUnix: nowUnix - 3_600,
      allDay: false,
      pointInTime: true,
      startsUnix: nowUnix + 3_600,
      endsUnix: nowUnix + 3_600,
      startDate: null,
      endDateExclusive: null,
    },
  ];
  return {
    getProjectionScope() {
      return status === "uninitialized"
        ? { status: "uninitialized", updatedAt: null, lastCompleteRunId: null }
        : { status, updatedAt: new Date((nowUnix - 60) * 1000).toISOString(), lastCompleteRunId: "run-1" };
    },
    getCheckpoint() {
      return status === "uninitialized" ? null : { updatedAt: new Date((nowUnix - 60) * 1000).toISOString() };
    },
    getCurrentEntities() {
      return status === "uninitialized" ? [] : payloads.map((payload, index) => ({ entityKey: String(index + 1), payload }));
    },
  };
}

test("verified manual source separates required and optional active commitments", () => {
  const model = buildLocalManualCommitmentsReadModel({ store: storeFixture(), account: "instance", nowUnix });
  assert.equal(model.status, "verified");
  assert.equal(model.active.length, 2);
  assert.deepEqual(model.required.map((item) => item.id), ["resit-atds"]);
  assert.deepEqual(model.optional.map((item) => item.id), ["optional-event"]);
  assert.equal(model.unknownObligation.length, 0);
  assert.equal(model.limitations.length, 0);
});

test("uninitialized manual source stays unknown rather than verified empty", () => {
  const model = buildLocalManualCommitmentsReadModel({
    store: storeFixture({ status: "uninitialized" }),
    account: "instance",
    nowUnix,
  });
  assert.equal(model.status, "uninitialized");
  assert.equal(model.active.length, 0);
  assert.equal(model.limitations.some((item) => item.code === "manual_commitments_uninitialized"), true);
});

test("stale manual source keeps last-known commitments with a limitation", () => {
  const model = buildLocalManualCommitmentsReadModel({ store: storeFixture({ status: "stale" }), account: "instance", nowUnix });
  assert.equal(model.active.length, 2);
  assert.equal(model.required.length, 1);
  assert.equal(model.optional.length, 1);
  assert.equal(model.limitations.some((item) => item.code === "manual_commitments_stale"), true);
});
