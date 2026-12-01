import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertGoogleCalendarStageExecutionBoundary,
  assertGoogleCalendarStagePreparationBoundary,
  assertGoogleCalendarStageVerificationBoundary,
  prepareGoogleCalendarStage,
  verifyGoogleCalendarStageAfterExecution,
  verifyGoogleCalendarStagePreExecution,
} from "../src/academic/google-calendar-stage.js";
import { runGoogleCalendarStagedLiveIngestion } from "../src/academic/google-calendar-staged-live.js";
import { openStore } from "../src/store.js";

function tempPaths() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-calendar-stage-"));
  return {
    dir,
    source: path.join(dir, "source.sqlite"),
    stage: path.join(dir, "calendar-stage.sqlite"),
  };
}

function createEmptyWorldState(filePath) {
  const store = openStore(filePath);
  store.close();
}

function silentLogger() {
  return Object.freeze({ info() {}, warn() {}, error() {} });
}

function event(id, start, end) {
  return {
    id,
    status: "confirmed",
    summary: `Event ${id}`,
    location: "Room 101",
    start: { dateTime: start, timeZone: "Europe/Vilnius" },
    end: { dateTime: end, timeZone: "Europe/Vilnius" },
  };
}

test("Calendar stage boundaries fail closed", () => {
  assert.throws(() => assertGoogleCalendarStagePreparationBoundary({
    JARVIS_OPERATION_MODE: "read_only",
    JARVIS_ALLOW_NETWORK: "false",
  }), (error) => error.code === "unsafe_operation_mode");

  assert.throws(() => assertGoogleCalendarStagePreparationBoundary({
    JARVIS_OPERATION_MODE: "halt",
    JARVIS_ALLOW_NETWORK: "false",
    GOOGLE_CALENDAR_REFRESH_TOKEN: "secret-token",
  }), (error) => error.code === "provider_credentials_present");

  assert.throws(() => assertGoogleCalendarStageExecutionBoundary({
    JARVIS_OPERATION_MODE: "read_only",
    JARVIS_ALLOW_NETWORK: "false",
  }), (error) => error.code === "network_not_enabled");

  assert.throws(() => assertGoogleCalendarStageExecutionBoundary({
    JARVIS_OPERATION_MODE: "read_only",
    JARVIS_ALLOW_NETWORK: "true",
    JARVIS_EXTERNAL_WRITE_AUTHORIZED: "true",
  }), (error) => error.code === "external_write_authorized");

  assert.throws(() => assertGoogleCalendarStageVerificationBoundary({
    JARVIS_OPERATION_MODE: "halt",
    JARVIS_ALLOW_NETWORK: "true",
  }), (error) => error.code === "network_not_disabled");
});

test("Calendar preflight creates a replay-equivalent disposable stage", async (t) => {
  const files = tempPaths();
  t.after(() => fs.rmSync(files.dir, { recursive: true, force: true }));
  createEmptyWorldState(files.source);

  const result = await prepareGoogleCalendarStage({
    sourcePath: files.source,
    stagePath: files.stage,
    nowUnix: 1_788_600_000,
  });

  assert.equal(result.status, "staged_snapshot_verified");
  assert.equal(result.sourceReplayMatched, true);
  assert.equal(result.stageReplayMatched, true);
  assert.equal(result.replayDigestMatch, true);
  assert.equal(result.structuralCounts.activeLocks, 0);
  assert.equal(result.networkUsed, false);
  assert.equal(result.providerContentRead, false);
  assert.equal(fs.existsSync(files.stage), true);
  assert.equal(fs.existsSync(`${files.stage}.calendar-stage.json`), true);

  const verified = verifyGoogleCalendarStagePreExecution({ stagePath: files.stage });
  assert.equal(verified.stageReplay.matched, true);
  assert.equal(verified.sourceReplay.matched, true);
});

test("Calendar stage refuses source/stage path collision", async (t) => {
  const files = tempPaths();
  t.after(() => fs.rmSync(files.dir, { recursive: true, force: true }));
  createEmptyWorldState(files.source);

  await assert.rejects(prepareGoogleCalendarStage({
    sourcePath: files.source,
    stagePath: files.source,
  }), (error) => error.code === "stage_path_collision");
});

test("bounded staged live ingestion writes Calendar scopes only to stage and verifies replay", async (t) => {
  const files = tempPaths();
  t.after(() => fs.rmSync(files.dir, { recursive: true, force: true }));
  createEmptyWorldState(files.source);
  await prepareGoogleCalendarStage({ sourcePath: files.source, stagePath: files.stage, nowUnix: 1_788_600_000 });

  const occurrenceCalls = [];
  const fakeClient = {
    async listCalendars() {
      return {
        items: [
          { id: "primary", summary: "Primary", timeZone: "Europe/Vilnius", primary: true, accessRole: "owner" },
          { id: "study", summary: "Study", timeZone: "Europe/Vilnius", accessRole: "reader" },
        ],
      };
    },
    async listOccurrences(args) {
      occurrenceCalls.push(args);
      if (args.calendarId === "primary") {
        return { items: [event("one", "2026-09-06T10:00:00+03:00", "2026-09-06T11:00:00+03:00")] };
      }
      return { items: [event("two", "2026-09-07T12:00:00+03:00", "2026-09-07T13:00:00+03:00")] };
    },
  };

  const result = await runGoogleCalendarStagedLiveIngestion({
    stagePath: files.stage,
    client: fakeClient,
    account: "default",
    logger: silentLogger(),
    now: () => Date.parse("2026-09-05T11:00:00Z"),
    horizonDays: 14,
    lookbackSeconds: 86_400,
    pageSize: 100,
  });

  assert.equal(result.status, "verified_stage_evidence");
  assert.equal(result.registryCount, 2);
  assert.equal(result.occurrenceCount, 2);
  assert.equal(result.sourceWorldStateUnchanged, true);
  assert.equal(result.stageReplayMatched, true);
  assert.equal(result.databaseIntegrity, "ok");
  assert.equal(result.activeLocks, 0);
  assert.equal(result.providerContentPersistedToStage, true);
  assert.equal(result.providerContentPersistedToProduction, false);
  assert.equal(result.productionWorldStateWriteAuthorized, false);
  assert.equal(result.stagePromotionAuthorized, false);
  assert.equal(occurrenceCalls.length, 2);
  assert.equal(occurrenceCalls.every((call) => call.maxResults === 100), true);
  assert.equal(occurrenceCalls.every((call) => call.singleEvents === true), true);

  const sourceStore = openStore(files.source);
  try {
    assert.equal(sourceStore.getProjectionScope({ sourceType: "google_calendar", sourceAccount: "default", scope: "calendar_registry" }).status, "uninitialized");
    assert.equal(sourceStore.getProjectionScope({ sourceType: "google_calendar", sourceAccount: "default", scope: "calendar_occurrences" }).status, "uninitialized");
  } finally {
    sourceStore.close();
  }

  const offline = verifyGoogleCalendarStageAfterExecution({ stagePath: files.stage, account: "default" });
  assert.equal(offline.status, "verified_stage_evidence");
  assert.equal(offline.registryProjectionStatus, "verified");
  assert.equal(offline.occurrenceProjectionStatus, "verified");
  assert.equal(offline.registryCommitAligned, true);
  assert.equal(offline.occurrenceCommitAligned, true);
  assert.deepEqual(offline.failureCodes, []);
});

test("freeBusyReader calendars are retained in registry but excluded from staged event reads", async (t) => {
  const files = tempPaths();
  t.after(() => fs.rmSync(files.dir, { recursive: true, force: true }));
  createEmptyWorldState(files.source);
  await prepareGoogleCalendarStage({ sourcePath: files.source, stagePath: files.stage, nowUnix: 1_788_600_000 });

  const calls = [];
  const client = {
    async listCalendars() {
      return { items: [
        { id: "primary", summary: "Primary", accessRole: "owner" },
        { id: "busy-only", summary: "Busy only", accessRole: "freeBusyReader" },
      ] };
    },
    async listOccurrences(args) {
      calls.push(args.calendarId);
      return { items: [] };
    },
  };

  const result = await runGoogleCalendarStagedLiveIngestion({
    stagePath: files.stage,
    client,
    account: "default",
    logger: silentLogger(),
    now: () => Date.parse("2026-09-05T11:00:00Z"),
  });

  assert.deepEqual(calls, ["primary"]);
  assert.equal(result.registryCount, 2);
  assert.equal(result.occurrenceCount, 0);
  assert.equal(result.absenceClaimAllowed, false);
  assert.equal(result.scheduleAbsenceClaimAllowed, false);
});
