import test from "node:test";
import assert from "node:assert/strict";
import {
  executeAcademicRefreshRuntime,
  validateConfiguredBindings,
} from "../src/mcp/academic-refresh-runtime.js";

function config(overrides = {}) {
  return {
    dbPath: process.platform === "win32" ? "C:\\tmp\\jarvis.sqlite" : "/tmp/jarvis.sqlite",
    moodleAccount: "emokymai.vu.lt",
    calendarMode: "disabled",
    calendarAccount: null,
    gmailMode: "disabled",
    gmailAccount: null,
    storeRole: "test",
    runningSha: "unknown",
    instanceId: "test",
    bindingSetId: "0123456789abcdef01234567",
    horizonDays: 14,
    ...overrides,
  };
}

function bindingModel(overrides = {}) {
  const moodle = "emokymai.vu.lt";
  return {
    version: "morning-shadow-read-model-v5",
    moodleAccount: moodle,
    calendarAccount: null,
    gmailAccount: null,
    manualAccount: null,
    manual: null,
    academic: {
      identities: {
        courses: { sourceType: "vu_moodle", sourceAccount: moodle, scope: "active_courses" },
        assignments: { sourceType: "vu_moodle", sourceAccount: moodle, scope: "active_assignments" },
        submissions: { sourceType: "vu_moodle", sourceAccount: moodle, scope: "assignment_submission_states" },
        quizzes: { sourceType: "vu_moodle", sourceAccount: moodle, scope: "active_quizzes" },
        capabilities: { sourceType: "vu_moodle", sourceAccount: moodle, scope: "source_capabilities" },
        activityCompletion: { sourceType: "vu_moodle", sourceAccount: moodle, scope: "activity_completion_states" },
        announcements: { sourceType: "vu_moodle", sourceAccount: moodle, scope: "recent_announcements" },
        courseUpdates: { sourceType: "vu_moodle", sourceAccount: moodle, scope: "recent_course_updates" },
        grades: { sourceType: "vu_moodle", sourceAccount: moodle, scope: "active_grade_items" },
      },
      projections: {
        courses: { status: "verified" },
        assignments: { status: "uninitialized" },
        submissions: { status: "uninitialized" },
        quizzes: { status: "uninitialized" },
        capabilities: { status: "uninitialized" },
        activityCompletion: { status: "uninitialized" },
        announcements: { status: "uninitialized" },
        courseUpdates: { status: "uninitialized" },
        grades: { status: "uninitialized" },
      },
    },
    calendar: null,
    gmail: null,
    ...overrides,
  };
}

test("exclusive runtime passes exact same bounded object reference to core", () => {
  const model = bindingModel();
  const store = { closeCalls: 0, close() { this.closeCalls += 1; } };
  let captured = null;
  let materializerArgs = null;
  const output = executeAcademicRefreshRuntime({
    config: config(),
    nowUnix: 10_000,
    dependencies: {
      openReadOnlyStore() { return store; },
      buildBoundedLocalMorningShadowReadModel(args) {
        materializerArgs = args;
        return model;
      },
      buildAcademicRefreshV1(args) {
        captured = args.morningShadowReadModel;
        return { version: "academic-refresh-v1", outcome: "failed", failure: { code: "invalid_input" } };
      },
    },
  });

  assert.strictEqual(captured, model);
  assert.equal(materializerArgs.store, store);
  assert.equal(materializerArgs.manualAccount, null);
  assert.equal(materializerArgs.horizonDays, 14);
  assert.equal(output.kind, "academic_refresh");
  assert.equal(output.academicRefresh.failure.code, "invalid_input");
  assert.equal(store.closeCalls, 1);
});

test("binding validation occurs only after bounded materializer returns", () => {
  const events = [];
  const store = { close() { events.push("close"); } };
  const model = bindingModel();
  const output = executeAcademicRefreshRuntime({
    config: config(),
    nowUnix: 10_000,
    dependencies: {
      openReadOnlyStore() {
        events.push("open");
        return store;
      },
      buildBoundedLocalMorningShadowReadModel() {
        events.push("materialize");
        return model;
      },
      buildAcademicRefreshV1() {
        events.push("core");
        return { version: "academic-refresh-v1", outcome: "failed", failure: { code: "invalid_input" } };
      },
    },
  });
  assert.deepEqual(events, ["open", "materialize", "core", "close"]);
  assert.equal(output.kind, "academic_refresh");
});

test("uninitialized configured Moodle binding fails visibly before core", () => {
  const model = bindingModel();
  model.academic.projections = Object.fromEntries(
    Object.keys(model.academic.projections).map((key) => [key, { status: "uninitialized" }]),
  );
  let coreCalls = 0;
  const output = executeAcademicRefreshRuntime({
    config: config(),
    nowUnix: 10_000,
    dependencies: {
      openReadOnlyStore() { return { close() {} }; },
      buildBoundedLocalMorningShadowReadModel() { return model; },
      buildAcademicRefreshV1() { coreCalls += 1; },
    },
  });
  assert.equal(coreCalls, 0);
  assert.equal(output.kind, "adapter_failure");
  assert.deepEqual(output.failure, {
    stage: "binding",
    code: "source_binding_uninitialized",
    domainCode: null,
  });
  assert.deepEqual(output.runtimeBoundary.sourceBindings.map((item) => [item.sourceId, item.representation]), [
    ["moodle", "unrepresented"],
    ["calendar", "disabled"],
    ["gmail", "disabled"],
  ]);
});

test("bound Calendar and Gmail require exact bounded-object identities and representation", () => {
  const cfg = config({
    calendarMode: "bound",
    calendarAccount: "calendar.primary",
    gmailMode: "bound",
    gmailAccount: "gmail.0123456789abcdef01234567",
  });
  const model = bindingModel({
    calendarAccount: cfg.calendarAccount,
    gmailAccount: cfg.gmailAccount,
    calendar: {
      account: cfg.calendarAccount,
      identities: {
        registry: { sourceType: "google_calendar", sourceAccount: cfg.calendarAccount, scope: "calendar_registry" },
        occurrences: { sourceType: "google_calendar", sourceAccount: cfg.calendarAccount, scope: "calendar_occurrences" },
      },
      projections: {
        registry: { status: "verified" },
        occurrences: { status: "uninitialized" },
      },
    },
    gmail: {
      identity: { sourceType: "gmail", sourceAccount: cfg.gmailAccount, scope: "academic_mail_receipts" },
      projection: { status: "verified" },
    },
  });
  assert.deepEqual(validateConfiguredBindings(model, cfg), {
    moodle: "represented",
    calendar: "represented",
    gmail: "represented",
  });

  const mismatch = structuredClone(model);
  mismatch.gmail.identity.sourceAccount = "gmail.ffffffffffffffffffffffff";
  assert.throws(() => validateConfiguredBindings(mismatch, cfg), (error) => error.code === "source_binding_mismatch");
});

test("disabled Calendar/Gmail cannot be silently represented", () => {
  const model = bindingModel({ calendarAccount: "surprise", calendar: {} });
  assert.throws(() => validateConfiguredBindings(model, config()), (error) => error.code === "source_binding_mismatch");
});

test("runtime never calls provider/network fallback through dependency path", () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("OUTBOUND_NETWORK_SENTINEL"); };
  try {
    const output = executeAcademicRefreshRuntime({
      config: config(),
      nowUnix: 10_000,
      dependencies: {
        openReadOnlyStore() { return { close() {} }; },
        buildBoundedLocalMorningShadowReadModel() { return bindingModel(); },
        buildAcademicRefreshV1() {
          return { version: "academic-refresh-v1", outcome: "failed", failure: { code: "invalid_input" } };
        },
      },
    });
    assert.equal(output.kind, "academic_refresh");
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("materialization failure keeps bound representation not_evaluated", () => {
  const output = executeAcademicRefreshRuntime({
    config: config(),
    nowUnix: 10_000,
    dependencies: {
      openReadOnlyStore() { return { close() {} }; },
      buildBoundedLocalMorningShadowReadModel() { throw new Error("MATERIALIZATION_SENTINEL"); },
      buildAcademicRefreshV1() { throw new Error("CORE_MUST_NOT_RUN"); },
    },
  });
  assert.equal(output.kind, "adapter_failure");
  assert.equal(output.failure.stage, "materialization");
  assert.deepEqual(output.runtimeBoundary.sourceBindings.map((item) => item.representation), [
    "not_evaluated", "disabled", "disabled",
  ]);
  assert.equal(JSON.stringify(output).includes("MATERIALIZATION_SENTINEL"), false);
});

test("reader close failure overrides apparent success with finite database failure", () => {
  const model = bindingModel();
  const output = executeAcademicRefreshRuntime({
    config: config(),
    nowUnix: 10_000,
    dependencies: {
      openReadOnlyStore() {
        return { close() { throw new Error("CLOSE_SECRET_SENTINEL"); } };
      },
      buildBoundedLocalMorningShadowReadModel() { return model; },
      buildAcademicRefreshV1() {
        return { version: "academic-refresh-v1", outcome: "failed", failure: { code: "invalid_input" } };
      },
    },
  });
  assert.equal(output.kind, "adapter_failure");
  assert.deepEqual(output.failure, {
    stage: "database",
    code: "database_unavailable",
    domainCode: "database_read_failed",
  });
  assert.deepEqual(output.runtimeBoundary.sourceBindings.map((item) => item.representation), [
    "represented", "disabled", "disabled",
  ]);
  assert.equal(JSON.stringify(output).includes("CLOSE_SECRET_SENTINEL"), false);
});


test("Moodle canonical identity scope mismatch fails closed", () => {
  const model = bindingModel();
  model.academic.identities.assignments = {
    ...model.academic.identities.assignments,
    scope: "active_courses",
  };
  assert.throws(
    () => validateConfiguredBindings(model, config()),
    (error) => error.code === "source_binding_mismatch",
  );
});
