import assert from "node:assert/strict";
import test from "node:test";
import { canonicalJson, sha256 } from "../src/canonical.js";
import { buildGmailAcquisitionHeartbeat } from "../src/academic/gmail-readonly-health.js";
import {
  buildGmailReceiptEvidence,
  normalizeGmailDeliveryReceipt,
} from "../src/academic/gmail-readonly-receipts.js";
import { buildLocalMorningShadowReadModel } from "../src/academic/morning-shadow-read-model.js";
import { buildAcademicRefreshV2 } from "../src/academic/academic-refresh.js";

const nowUnix = 2_000_000_000;
const freshIso = new Date((nowUnix - 60) * 1000).toISOString();
const gmailRunId = "gmail-run-1";
const gmailQueryPlanFingerprint = "a".repeat(64);
const gmailQueryContractFingerprint = "c".repeat(64);

function gmailFixture({ contentLimited = 0 } = {}) {
  const checkpointUnix = nowUnix - 60;
  const bootstrapStart = checkpointUnix - 7 * 86_400;
  const health = buildGmailAcquisitionHeartbeat({
    checkedAtUnix: nowUnix - 30,
    credentialsState: "present",
    forwardingState: "unknown",
    poll: {
      version: "gmail-readonly-poll-v1",
      pollSucceeded: true,
      scopeComplete: true,
      zeroMatchingMessages: false,
      paginationTruncated: false,
      responseTruncated: false,
      bodyCoverageLimited: contentLimited > 0,
      contentLimitedMessages: contentLimited,
      contentCoverage: contentLimited > 0 ? "limited" : "complete",
      pollStartedUnix: checkpointUnix,
      previousCheckpointUnix: checkpointUnix - 86_400,
      nextCheckpointUnix: checkpointUnix,
      checkpointAdvanced: true,
      matchedMessages: 2,
      acquiredMessages: 2,
      duplicateProviderIds: 0,
      queryFamilyIds: ["academic"],
      queryPlanFingerprint: gmailQueryPlanFingerprint,
      errorCode: null,
    },
  });
  const rows = [
    durableGmailRow({
      entityType: "gmail_acquisition_health",
      entityKey: "gmail-readonly-health",
      payload: health,
      evidence: {
        provider: "gmail",
        contract: health.version,
        queryPlanFingerprint: health.queryPlanFingerprint,
        coverageClaim: "gmail_query_scope_only",
        contentTrust: "untrusted",
        instructionAuthority: "none",
        externalWriteAuthorized: false,
        absenceClaimAllowed: false,
        teamsAbsenceClaimAllowed: false,
      },
    }),
  ];
  for (let index = 0; index < 2; index += 1) {
    const envelope = {
      version: "transient-email-envelope-v1",
      provider: "gmail",
      durability: "transient_only",
      providerMessageId: `must-never-be-exposed-${index}`,
      receivedUnix: checkpointUnix - 120 - index,
      contentTrust: "untrusted",
      instructionAuthority: "none",
      externalWriteAuthorized: false,
      recognitionAuthority: "none",
    };
    const payload = normalizeGmailDeliveryReceipt({ account: "default", envelope });
    rows.push(durableGmailRow({
      entityType: "gmail_delivery_receipt",
      entityKey: `receipt:${payload.deliveryKey}`,
      payload,
      evidence: buildGmailReceiptEvidence({
        envelope,
        plan: {
          planFingerprint: gmailQueryPlanFingerprint,
          windowStartUnix: bootstrapStart,
          windowEndUnix: checkpointUnix,
        },
      }),
    }));
  }
  return {
    projection: {
      status: "verified",
      updatedAt: freshIso,
      lastCompleteRunId: gmailRunId,
    },
    checkpoint: {
      updatedAt: freshIso,
      lastCompleteRunId: gmailRunId,
      cursor: {
        version: "gmail-readonly-receipts-cursor-v2",
        gmail_checkpoint_unix: checkpointUnix,
        query_contract_fingerprint: gmailQueryContractFingerprint,
        bootstrap_window_start_unix: bootstrapStart,
        bootstrap_window_end_unix: checkpointUnix,
        coverage_claim: "gmail_query_scope_only",
        absence_claim_allowed: false,
        teams_absence_claim_allowed: false,
      },
    },
    rows,
  };
}

function durableGmailRow({ entityType, entityKey, payload, evidence }) {
  return {
    entityType,
    entityKey,
    contentHash: sha256(canonicalJson(payload)),
    payload,
    evidence,
    lastRunId: gmailRunId,
    verificationStatus: "verified",
  };
}

function storeFixture({ gmailContentLimited = 0 } = {}) {
  const academicPayloads = {
    academic_course: [{ id: 1, name: "Course", endUnix: null }],
    academic_assignment: [{ id: 10, courseId: 1, courseName: "Course", name: "Task", dueUnix: nowUnix + 86_400 }],
    academic_submission_state: [{ assignmentId: 10, completionState: "not_submitted", providerStatus: "new" }],
    academic_quiz: [],
    academic_activity_completion: [],
    academic_announcement: [],
    academic_course_update: [],
    academic_course_update_gap: [],
    source_capability_snapshot: [{
      capabilities: {
        courses: { status: "available", missing_functions: [] },
        assignments: { status: "available", missing_functions: [] },
        assignment_status: { status: "available", missing_functions: [] },
        quizzes: { status: "available", missing_functions: [] },
        grades: { status: "available", missing_functions: [] },
        activity_completion: { status: "available", missing_functions: [] },
        announcements: { status: "available", missing_functions: [] },
        course_updates: { status: "available", missing_functions: [] },
        upcoming: { status: "unavailable", missing_functions: ["core_calendar_get_calendar_upcoming"] },
      },
    }],
  };
  const calendars = [
    { id: "primary", name: "Main", primary: true, timeZone: "Europe/Vilnius" },
    { id: "deadlines", name: "VU Moodle Deadlines", primary: false, timeZone: "Europe/Vilnius" },
  ];
  const occurrences = [
    {
      providerKey: "primary:lecture:single",
      calendarId: "primary",
      calendarName: "Main",
      eventId: "lecture",
      summary: "Lecture",
      status: "confirmed",
      transparency: "opaque",
      selfResponseStatus: "accepted",
      allDay: false,
      pointInTime: false,
      startsUnix: nowUnix + 3_600,
      endsUnix: nowUnix + 7_200,
    },
    {
      providerKey: "deadlines:point:single",
      calendarId: "deadlines",
      calendarName: "VU Moodle Deadlines",
      eventId: "point",
      summary: "Participation",
      status: "confirmed",
      transparency: "opaque",
      selfResponseStatus: null,
      allDay: false,
      pointInTime: true,
      startsUnix: nowUnix + 10_800,
      endsUnix: nowUnix + 10_800,
    },
  ];
  const manualCommitments = [{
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
  }];
  const gmail = gmailFixture({ contentLimited: gmailContentLimited });

  return {
    getProjectionScope({ sourceType }) {
      if (sourceType === "gmail") return gmail.projection;
      return { status: "verified", updatedAt: freshIso, sourceType };
    },
    getCheckpoint({ sourceType } = {}) {
      if (sourceType === "gmail") return gmail.checkpoint;
      return { updatedAt: freshIso };
    },
    getCurrentEntities({ sourceType, entityType }) {
      if (sourceType === "gmail") {
        return gmail.rows.filter((row) => entityType === undefined || entityType === null || row.entityType === entityType);
      }
      let values = [];
      if (sourceType === "vu_moodle") values = academicPayloads[entityType] || [];
      if (sourceType === "google_calendar" && entityType === "calendar_source") values = calendars;
      if (sourceType === "google_calendar" && entityType === "calendar_occurrence") values = occurrences;
      if (sourceType === "manual_academic" && entityType === "manual_commitment") values = manualCommitments;
      return values.map((payload, index) => ({ entityKey: String(index + 1), payload, evidence: {} }));
    },
    getLatestRunForScope({ scope }) {
      if (scope === "active_grade_items") {
        return { id: "grade-denied", status: "failed", startedAt: freshIso, finishedAt: freshIso, errorCode: "nopermissions" };
      }
      return { id: `verified-${scope}`, status: "verified", startedAt: freshIso, finishedAt: freshIso, errorCode: null };
    },
  };
}

test("cross-source morning model keeps source semantics independent and exposes bounded health", () => {
  const model = buildLocalMorningShadowReadModel({
    store: storeFixture(),
    moodleAccount: "emokymai.vu.lt",
    calendarAccount: "default",
    manualAccount: "instance",
    nowUnix,
    horizonDays: 14,
  });

  assert.equal(model.version, "morning-shadow-read-model-v5");
  assert.equal(model.morning.version, "morning-shadow-v5");
  assert.equal(model.academic.brief.summary.actionRequired, 1);
  assert.equal(model.calendar.freshness.state, "fresh");
  assert.equal(model.manual.status, "verified");
  assert.equal(model.morning.summary.actionRequired, 1);
  assert.equal(model.morning.schedule.totalTimed, 1);
  assert.equal(model.morning.schedule.timed[0].eventId, "lecture");
  assert.equal(model.morning.referenceSchedule.totalTimed, 1);
  assert.equal(model.morning.referenceSchedule.timed[0].eventId, "point");
  assert.equal(model.morning.referenceSchedule.timed[0].calendarRole, "reference");
  assert.equal(model.morning.calendarRolePolicyId, "calendar-role-v1");
  assert.equal(model.morning.summary.manualRequired, 1);
  assert.deepEqual(model.morning.manualCommitments.required.map((item) => item.id), ["resit-atds"]);
  assert.equal(model.crossSourceAcademic.version, "calendar-academic-correlation-v1");
  assert.equal(model.crossSourceAcademic.summary.knownFacts, 2);
  assert.equal(model.crossSourceAcademic.summary.linkedOccurrences, 0);
  assert.equal(model.morning.crossSourceAcademic.summary.unlinkedOccurrences, 2);
  assert.equal(model.morning.summary.crossSourceConflicts, 0);
  assert.equal(model.morning.summary.crossSourceUnresolved, 2);
  assert.deepEqual(model.morning.crossSourceAcademic.unresolvedReasons, { no_exact_title_match: 2 });
  assert.equal(model.morning.crossSourceAcademic.autoResolveAuthorized, false);
  assert.equal(model.morning.crossSourceAcademic.externalWriteAuthorized, false);
  assert.equal(model.sourceHealth.overallHealth, "degraded");
  assert.equal(model.morning.overallHealth, "degraded");
  assert.equal(model.morning.sourceHealth.moodle.status, "fresh_verified");
  assert.ok(model.morning.sourceHealth.moodle.limitations.length > 0);
  assert.equal(model.morning.sourceHealth.calendar.status, "fresh_verified");
  assert.equal(model.morning.sourceHealth.manual.status, "fresh_verified");
  assert.equal(model.morning.sourceHealth.gmail.status, "not_connected");
  assert.equal(model.morning.sourceHealth.moodle.lastVerifiedAtUnix, nowUnix - 60);
  assert.equal(model.morning.sourceHealth.moodle.absenceClaimAllowed, false);
});

test("verified Gmail World State enters Morning Shadow as health only, never semantic actions", () => {
  const model = buildLocalMorningShadowReadModel({
    store: storeFixture(),
    moodleAccount: "emokymai.vu.lt",
    gmailAccount: "default",
    calendarAccount: null,
    manualAccount: null,
    nowUnix,
  });

  assert.equal(model.gmail.version, "gmail-readonly-read-model-v1");
  assert.equal(model.gmail.durableStateValid, true);
  assert.equal(model.gmail.receiptCount, 2);
  assert.equal(model.gmail.freshness.state, "fresh");
  assert.equal(model.gmail.semanticContentAvailable, false);
  assert.equal(model.gmail.semanticRecognitionAuthorized, false);
  assert.equal(model.gmail.absenceClaimAllowed, false);
  assert.equal(model.gmail.teamsAbsenceClaimAllowed, false);
  assert.equal(model.morning.sourceHealth.gmail.status, "fresh_verified");
  assert.equal(model.morning.sourceHealth.gmail.coverageClaim, "gmail_query_scope_only");
  assert.equal(model.morning.sourceHealth.gmail.absenceClaimAllowed, false);
  assert.equal(model.morning.sourceHealth.gmail.teamsAbsenceClaimAllowed, false);
  assert.equal(model.morning.summary.actionRequired, 1);
  assert.equal(model.morning.announcements.length, 0);
  assert.equal(JSON.stringify(model).includes("must-never-be-exposed"), false);
});

test("optional sources may be omitted without fabricating empty verified state", () => {
  const model = buildLocalMorningShadowReadModel({
    store: storeFixture(),
    moodleAccount: "emokymai.vu.lt",
    gmailAccount: null,
    calendarAccount: null,
    manualAccount: null,
    nowUnix,
  });

  assert.equal(model.gmail, null);
  assert.equal(model.calendar, null);
  assert.equal(model.manual, null);
  assert.equal(model.crossSourceAcademic, null);
  assert.equal(model.morning.schedule, null);
  assert.equal(model.morning.referenceSchedule, null);
  assert.equal(model.morning.manualCommitments, null);
  assert.equal(model.morning.crossSourceAcademic, null);
  assert.equal(model.morning.calendarHealth, "not_connected");
  assert.equal(model.morning.manualHealth, "not_connected");
  assert.equal(model.morning.sourceHealth.calendar.status, "not_connected");
  assert.equal(model.morning.sourceHealth.manual.status, "not_connected");
  assert.equal(model.morning.sourceHealth.gmail.status, "not_connected");
  assert.equal(model.morning.summary.actionRequired, 1);
  assert.equal(model.morning.summary.crossSourceConflicts, null);
});

test("H2.1: limited Gmail content reaches the academic-refresh projection only as a limitation", () => {
  const model = buildLocalMorningShadowReadModel({
    store: storeFixture({ gmailContentLimited: 1 }),
    moodleAccount: "emokymai.vu.lt",
    gmailAccount: "default",
    calendarAccount: null,
    manualAccount: null,
    nowUnix,
  });
  assert.equal(model.gmail.durableStateValid, true, JSON.stringify(model.gmail.contractFailureCodes));
  assert.equal(model.gmail.healthState, "healthy_content_limited");
  assert.equal(model.gmail.freshness.state, "fresh");
  const refresh = buildAcademicRefreshV2({ morningShadowReadModel: model });
  assert.equal(refresh.outcome, "success");
  const gmail = refresh.sources.find((source) => source.sourceId === "gmail");
  assert.ok(gmail.limitations.includes("gmail_content_limited"), JSON.stringify(gmail.limitations));
  assert.equal(gmail.absenceClaimAllowed, false);
  assert.notEqual(refresh.coverage.state, "complete");
  assert.equal(refresh.coverage.globalAbsenceClaimAllowed, false);
});

test("H2.1 wire v3: the standard MCP projector carries limited/N, complete/0 and unknown/null; wire v2 keeps its form", async () => {
  const { gmailContentAssessment } = await import("../src/mcp/academic-refresh-runtime.js");
  const contract = await import("../src/mcp/academic-refresh-contract.js");
  const config = { storeRole: "test", calendarMode: "disabled", gmailMode: "bound" };
  const runtimeBoundary = () => contract.buildRuntimeBoundary(config, { representations: { moodle: "represented", calendar: "disabled", gmail: "represented" } });
  const build = (model) => {
    const academicRefresh = buildAcademicRefreshV2({ morningShadowReadModel: model });
    const wire = contract.buildAcademicWireObjectV3({ academicRefresh, runtimeBoundary: runtimeBoundary(), gmailContentAssessment: gmailContentAssessment(model, config) });
    return contract.toolResultFromPublicObjectV3(wire);
  };
  const shape = (tool) => [tool.structuredContent.gmailContentAssessment.assessment, tool.structuredContent.gmailContentAssessment.limitedMessages];
  const args = (n) => ({ store: storeFixture({ gmailContentLimited: n }), moodleAccount: "emokymai.vu.lt", gmailAccount: "default", calendarAccount: null, manualAccount: null, nowUnix });

  const limited = build(buildLocalMorningShadowReadModel(args(2)));
  assert.deepEqual(shape(limited), ["limited", 2]);
  assert.deepEqual(JSON.parse(limited.content[0].text).gmailContentAssessment, limited.structuredContent.gmailContentAssessment);
  assert.equal(limited.structuredContent.gmailContentAssessment.absenceClaimAllowed, false);
  assert.equal(limited.structuredContent.gmailContentAssessment.mode, "health_only");

  assert.deepEqual(shape(build(buildLocalMorningShadowReadModel(args(0)))), ["complete", 0]);

  // an expired window and a v1 row never become a fresher or more confident claim
  const base = buildLocalMorningShadowReadModel(args(2));
  const expired = { ...base, gmail: { ...base.gmail, freshness: { ...base.gmail.freshness, state: "expired" } } };
  assert.deepEqual(shape(build(expired)), ["unknown", null]);
  const v1 = { ...base, gmail: { ...base.gmail, contentCoverage: "unknown", contentLimitedMessages: null } };
  assert.deepEqual(shape(build(v1)), ["unknown", null]);
  assert.equal(gmailContentAssessment(base, { gmailMode: "disabled" }).assessment, "not_applicable");

  // the old wire v2 form is unchanged and strict
  const academicRefresh = buildAcademicRefreshV2({ morningShadowReadModel: base });
  const v2 = contract.buildAcademicWireObjectV2({ academicRefresh, runtimeBoundary: runtimeBoundary() });
  assert.equal(v2.version, "academic-refresh-mcp-wire-v2");
  assert.equal(Object.hasOwn(v2, "gmailContentAssessment"), false);
  assert.throws(() => contract.validatePublicWireObjectV2({ ...v2, gmailContentAssessment: limited.structuredContent.gmailContentAssessment }));
  // v3 rejects inconsistent assessments
  for (const bad of [["limited", 0], ["complete", 1], ["unknown", 0], ["limited", null]]) {
    assert.throws(() => contract.gmailContentAssessmentOf(bad[0], bad[1]), JSON.stringify(bad));
  }
});

// ------------------------------------------------------------------ #193 review 03

async function runtimeV3({ gmailMode = "bound", gmailContentLimited = 2, mutateModel = (model) => model, buildCore = null } = {}) {
  const runtime = await import("../src/mcp/academic-refresh-runtime.js");
  const contract = await import("../src/mcp/academic-refresh-contract.js");
  const config = {
    dbPath: "synthetic-not-opened.sqlite", storeRole: "test", moodleAccount: "emokymai.vu.lt",
    calendarMode: "disabled", calendarAccount: null, gmailMode, gmailAccount: gmailMode === "bound" ? "default" : null,
  };
  const wire = runtime.executeAcademicRefreshRuntimeV3({
    config,
    nowUnix,
    dependencies: {
      openReadOnlyStore: () => ({ close() {} }),
      buildBoundedLocalMorningShadowReadModel: (args) => mutateModel(buildLocalMorningShadowReadModel({
        store: storeFixture({ gmailContentLimited }), moodleAccount: args.moodleAccount, gmailAccount: args.gmailAccount,
        calendarAccount: null, manualAccount: null, nowUnix,
      })),
      ...(buildCore ? { buildAcademicRefreshV2: buildCore } : {}),
    },
  });
  return { wire, tool: contract.toolResultFromPublicObjectV3(wire), contract };
}

test("#193 r3 P1: a snapshot the core rejects carries no Gmail assessment, even with a fresh local limited/2", async () => {
  const control = await runtimeV3();
  assert.equal(control.tool.isError, false);
  assert.equal(control.tool.structuredContent.academicRefresh.outcome, "success");
  assert.deepEqual([control.wire.gmailContentAssessment.assessment, control.wire.gmailContentAssessment.limitedMessages], ["limited", 2]);

  const skewed = (model) => ({ ...model, morning: { ...model.morning, generatedAtUnix: model.generatedAtUnix - 1 } });
  const { wire, tool, contract } = await runtimeV3({ mutateModel: skewed });
  assert.equal(tool.isError, true);
  assert.equal(wire.version, "academic-refresh-mcp-wire-v3");
  assert.equal(wire.kind, "academic_refresh");
  assert.deepEqual(wire.academicRefresh, { version: "academic-refresh-v2", outcome: "failed", failure: { code: "inconsistent_snapshot" } });
  assert.equal(Object.hasOwn(wire, "gmailContentAssessment"), false);
  assert.equal(Object.hasOwn(tool.structuredContent, "gmailContentAssessment"), false);
  assert.ok(!tool.content[0].text.includes("gmailContentAssessment"));
  assert.deepEqual(Object.keys(wire), ["version", "kind", "contentBoundary", "runtimeBoundary", "academicRefresh"]);

  // the final strict validator refuses the block on a core failure and on an adapter failure
  const limited2 = control.wire.gmailContentAssessment;
  assert.throws(() => contract.validatePublicWireObjectV3({ ...wire, gmailContentAssessment: limited2 }));
  assert.throws(() => contract.toolResultFromPublicObjectV3({ ...wire, gmailContentAssessment: limited2 }));
  assert.throws(() => contract.wireV3FromV2({ ...wire, version: "academic-refresh-mcp-wire-v2" }, limited2));
  const failure = contract.buildAdapterFailureWireObjectV3({
    runtimeBoundary: control.wire.runtimeBoundary, stage: "database", code: "database_unavailable", domainCode: null,
  });
  assert.equal(Object.hasOwn(failure, "gmailContentAssessment"), false);
  assert.throws(() => contract.validatePublicWireObjectV3({ ...failure, gmailContentAssessment: limited2 }));
  // a successful object always carries it
  const { gmailContentAssessment, ...withoutBlock } = control.wire;
  assert.ok(gmailContentAssessment);
  assert.throws(() => contract.validatePublicWireObjectV3(withoutBlock));
});

test("#193 r3 P1: the assessment must agree with the Gmail binding and the public Gmail source", async () => {
  // disabled Gmail: not_applicable/null end to end, and nothing else is admitted
  const disabled = await runtimeV3({ gmailMode: "disabled" });
  assert.equal(disabled.tool.structuredContent.academicRefresh.outcome, "success");
  assert.deepEqual(disabled.wire.gmailContentAssessment, {
    sourceId: "gmail", mode: "health_only", window: "latest_completed_enumeration", assessment: "not_applicable",
    limitedMessages: null, semanticCoverage: "not_proven", absenceClaimAllowed: false,
  });
  const { contract } = disabled;
  const of = (assessment, count) => contract.gmailContentAssessmentOf(assessment, count);
  for (const [assessment, count] of [["limited", 2], ["complete", 0], ["unknown", null]]) {
    assert.throws(() => contract.validatePublicWireObjectV3({ ...disabled.wire, gmailContentAssessment: of(assessment, count) }),
      `disabled + ${assessment}`);
  }

  // bound Gmail: never not_applicable; complete/limited only on a represented, fresh_verified, fresh source whose
  // limitation codes agree; unknown/null is always admissible
  const bound = await runtimeV3();
  assert.throws(() => contract.validatePublicWireObjectV3({ ...bound.wire, gmailContentAssessment: of("not_applicable", null) }));
  assert.throws(() => contract.validatePublicWireObjectV3({ ...bound.wire, gmailContentAssessment: of("complete", 0) }),
    "the source carries gmail_content_limited");
  assert.ok(contract.validatePublicWireObjectV3({ ...bound.wire, gmailContentAssessment: of("unknown", null) }));
  const complete = await runtimeV3({ gmailContentLimited: 0 });
  assert.deepEqual([complete.wire.gmailContentAssessment.assessment, complete.wire.gmailContentAssessment.limitedMessages], ["complete", 0]);
  assert.throws(() => contract.validatePublicWireObjectV3({ ...complete.wire, gmailContentAssessment: of("limited", 2) }),
    "the source carries no gmail_content_limited");
  const stale = structuredClone(bound.wire);
  const gmail = stale.academicRefresh.sources.find((source) => source.sourceId === "gmail");
  gmail.status = "stale_verified";
  gmail.freshnessState = "stale";
  assert.throws(() => contract.validatePublicWireObjectV3(stale), "a stale public Gmail source cannot carry limited/2");
  assert.ok(contract.validatePublicWireObjectV3({ ...stale, gmailContentAssessment: of("unknown", null) }));

  // the runtime never emits an inadmissible block: a core result whose Gmail source is not fresh_verified while the
  // local read model is fresh downgrades the assessment to unknown/null instead of failing or claiming more
  const staleCore = (input) => {
    const core = structuredClone(buildAcademicRefreshV2(input));
    const record = core.sources.find((source) => source.sourceId === "gmail");
    record.status = "stale_verified";
    record.freshnessState = "stale";
    return core;
  };
  const downgraded = await runtimeV3({ buildCore: staleCore });
  assert.equal(downgraded.tool.isError, false);
  assert.deepEqual([downgraded.wire.gmailContentAssessment.assessment, downgraded.wire.gmailContentAssessment.limitedMessages], ["unknown", null]);
});
