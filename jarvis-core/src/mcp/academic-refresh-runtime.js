import { openReadOnlyStore, ReadOnlyStoreError } from "../read-only-store.js";
import {
  buildBoundedLocalMorningShadowReadModel,
  MorningShadowMaterializationError,
} from "../academic/morning-shadow-materialization.js";
import { buildAcademicRefreshV1, buildAcademicRefreshV2 } from "../academic/academic-refresh.js";
import {
  buildAcademicWireObject,
  buildAcademicWireObjectV2,
  buildAdapterFailureWireObject,
  buildAdapterFailureWireObjectV2,
  buildAdapterFailureWireObjectV3,
  buildRuntimeBoundary,
  gmailContentAssessmentAdmissible,
  gmailContentAssessmentOf,
  wireV3FromV2,
} from "./academic-refresh-contract.js";

const MOODLE_IDENTITY_SCOPES = Object.freeze({
  courses: "active_courses",
  assignments: "active_assignments",
  submissions: "assignment_submission_states",
  quizzes: "active_quizzes",
  capabilities: "source_capabilities",
  activityCompletion: "activity_completion_states",
  announcements: "recent_announcements",
  courseUpdates: "recent_course_updates",
  grades: "active_grade_items",
});

export class AcademicRefreshMcpBindingError extends Error {
  constructor(code, representations) {
    super(code);
    this.name = "AcademicRefreshMcpBindingError";
    this.code = code;
    this.representations = Object.freeze({ ...representations });
  }
}

export function executeAcademicRefreshRuntime({
  config,
  nowUnix,
  dependencies = {},
  testLifecycleControl = null,
} = {}) {
  const openStore = dependencies.openReadOnlyStore || openReadOnlyStore;
  const materialize = dependencies.buildBoundedLocalMorningShadowReadModel || buildBoundedLocalMorningShadowReadModel;
  const buildCore = dependencies.buildAcademicRefreshV1 || buildAcademicRefreshV1;
  let representations = initialRepresentations(config);
  let store = null;

  try {
    store = openStore(config.dbPath);
  } catch (error) {
    return adapterFailure(config, representations, mapStoreFailure(error));
  }

  applyTestLifecycleControl(testLifecycleControl);

  let result;
  try {
    let model;
    try {
      model = materialize({
        store,
        moodleAccount: config.moodleAccount,
        calendarAccount: config.calendarMode === "bound" ? config.calendarAccount : null,
        gmailAccount: config.gmailMode === "bound" ? config.gmailAccount : null,
        manualAccount: null,
        nowUnix,
        horizonDays: 14,
        calendarRoleOverrides: {},
        calendarAcademicExplicitLinks: {},
      });
    } catch (error) {
      result = adapterFailure(config, representations, mapMaterializationFailure(error));
      model = null;
    }

    if (model !== null) {
      try {
        representations = validateConfiguredBindings(model, config);
      } catch (error) {
        if (error instanceof AcademicRefreshMcpBindingError) representations = error.representations;
        result = adapterFailure(config, representations, {
          stage: "binding",
          code: error instanceof AcademicRefreshMcpBindingError ? error.code : "source_binding_mismatch",
          domainCode: null,
        });
      }
    }

    if (model !== null && result === undefined) {
      let academicRefresh;
      try {
        academicRefresh = buildCore({ morningShadowReadModel: model });
      } catch {
        result = adapterFailure(config, representations, {
          stage: "core",
          code: "internal_transport_error",
          domainCode: null,
        });
      }
      if (result === undefined) {
        result = buildAcademicWireObject({
          academicRefresh,
          runtimeBoundary: buildRuntimeBoundary(config, { representations }),
        });
      }
    }
  } finally {
    try {
      store.close();
    } catch {
      result = adapterFailure(config, representations, {
        stage: "database",
        code: "database_unavailable",
        domainCode: "database_read_failed",
      });
    }
  }

  return result ?? adapterFailure(config, representations, {
    stage: "transport",
    code: "internal_transport_error",
    domainCode: null,
  });
}

export function executeAcademicRefreshRuntimeV2({
  config,
  nowUnix,
  dependencies = {},
  testLifecycleControl = null,
} = {}) {
  const openStore = dependencies.openReadOnlyStore || openReadOnlyStore;
  const materialize = dependencies.buildBoundedLocalMorningShadowReadModel || buildBoundedLocalMorningShadowReadModel;
  const buildCore = dependencies.buildAcademicRefreshV2 || buildAcademicRefreshV2;
  let representations = initialRepresentations(config);
  let store = null;

  try {
    store = openStore(config.dbPath);
  } catch (error) {
    return adapterFailureV2(config, representations, mapStoreFailure(error));
  }

  applyTestLifecycleControl(testLifecycleControl);

  let result;
  try {
    let model;
    try {
      model = materialize({
        store,
        moodleAccount: config.moodleAccount,
        calendarAccount: config.calendarMode === "bound" ? config.calendarAccount : null,
        gmailAccount: config.gmailMode === "bound" ? config.gmailAccount : null,
        manualAccount: null,
        nowUnix,
        horizonDays: 14,
        calendarRoleOverrides: {},
        calendarAcademicExplicitLinks: {},
      });
    } catch (error) {
      result = adapterFailureV2(config, representations, mapMaterializationFailure(error));
      model = null;
    }

    if (model !== null) {
      try {
        representations = validateConfiguredBindings(model, config);
      } catch (error) {
        if (error instanceof AcademicRefreshMcpBindingError) representations = error.representations;
        result = adapterFailureV2(config, representations, {
          stage: "binding",
          code: error instanceof AcademicRefreshMcpBindingError ? error.code : "source_binding_mismatch",
          domainCode: null,
        });
      }
    }

    if (model !== null && result === undefined) {
      let academicRefresh;
      try {
        academicRefresh = buildCore({ morningShadowReadModel: model });
      } catch {
        result = adapterFailureV2(config, representations, {
          stage: "core",
          code: "internal_transport_error",
          domainCode: null,
        });
      }
      if (result === undefined) {
        result = buildAcademicWireObjectV2({
          academicRefresh,
          runtimeBoundary: buildRuntimeBoundary(config, { representations }),
        });
      }
    }
  } finally {
    try {
      store.close();
    } catch {
      result = adapterFailureV2(config, representations, {
        stage: "database",
        code: "database_unavailable",
        domainCode: "database_read_failed",
      });
    }
  }

  return result ?? adapterFailureV2(config, representations, {
    stage: "transport",
    code: "internal_transport_error",
    domainCode: null,
  });
}

/**
 * Wire v3 runtime (H2.1): the unchanged v2 runtime plus the Gmail content assessment of the latest
 * completed enumeration window, computed only after the core admitted the snapshot (outcome
 * "success"); an adapter failure or a failed core result carries no assessment. Only a valid, fresh
 * Gmail read model whose public Gmail source is represented and fresh_verified yields
 * "complete"/"limited"; anything else (invalid, stale, expired, unknown, v1 rows) is "unknown" with
 * a null counter, and a disabled Gmail binding is "not_applicable".
 */
export function executeAcademicRefreshRuntimeV3({ config, nowUnix, dependencies = {}, testLifecycleControl = null } = {}) {
  const materialize = dependencies.buildBoundedLocalMorningShadowReadModel || buildBoundedLocalMorningShadowReadModel;
  let model = null;
  const v2 = executeAcademicRefreshRuntimeV2({
    config,
    nowUnix,
    testLifecycleControl,
    dependencies: {
      ...dependencies,
      buildBoundedLocalMorningShadowReadModel: (args) => {
        model = materialize(args);
        return model;
      },
    },
  });
  if (!(v2.kind === "academic_refresh" && v2.academicRefresh.outcome === "success")) return wireV3FromV2(v2, null);
  const assessment = gmailContentAssessment(model, config);
  return wireV3FromV2(
    v2,
    gmailContentAssessmentAdmissible(v2, assessment) ? assessment : gmailContentAssessmentOf("unknown", null),
  );
}

export function gmailContentAssessment(model, config) {
  if (config?.gmailMode !== "bound") return gmailContentAssessmentOf("not_applicable", null);
  const gmail = model?.gmail;
  if (!gmail || gmail.durableStateValid !== true || gmail.freshness?.state !== "fresh") {
    return gmailContentAssessmentOf("unknown", null);
  }
  if (gmail.contentCoverage === "limited" && Number.isSafeInteger(gmail.contentLimitedMessages) && gmail.contentLimitedMessages > 0) {
    return gmailContentAssessmentOf("limited", gmail.contentLimitedMessages);
  }
  if (gmail.contentCoverage === "complete" && gmail.contentLimitedMessages === 0) {
    return gmailContentAssessmentOf("complete", 0);
  }
  return gmailContentAssessmentOf("unknown", null);
}

export function validateConfiguredBindings(model, config) {
  const representations = initialRepresentations(config);
  if (!plain(model) || model.version !== "morning-shadow-read-model-v5" || model.manualAccount !== null || model.manual !== null) {
    binding("source_binding_mismatch", representations);
  }

  if (model.moodleAccount !== config.moodleAccount || !plain(model.academic)
    || !plain(model.academic.identities) || !plain(model.academic.projections)) {
    binding("source_binding_mismatch", representations);
  }
  const identityKeys = Object.keys(model.academic.identities);
  const expectedIdentityKeys = Object.keys(MOODLE_IDENTITY_SCOPES);
  if (identityKeys.length !== expectedIdentityKeys.length
    || expectedIdentityKeys.some((key) => !Object.hasOwn(model.academic.identities, key))) {
    binding("source_binding_mismatch", representations);
  }
  for (const [key, scope] of Object.entries(MOODLE_IDENTITY_SCOPES)) {
    if (!identityMatches(model.academic.identities[key], "vu_moodle", config.moodleAccount, scope)) {
      binding("source_binding_mismatch", representations);
    }
  }
  if (!Object.values(model.academic.projections).some((projection) => projection?.status !== "uninitialized")) {
    representations.moodle = "unrepresented";
    binding("source_binding_uninitialized", representations);
  }
  representations.moodle = "represented";

  validateCalendarBinding(model, config, representations);
  validateGmailBinding(model, config, representations);
  return Object.freeze({ ...representations });
}

export function initialRepresentations(config) {
  return {
    moodle: "not_evaluated",
    calendar: config?.calendarMode === "disabled" ? "disabled" : "not_evaluated",
    gmail: config?.gmailMode === "disabled" ? "disabled" : "not_evaluated",
  };
}

function validateCalendarBinding(model, config, representations) {
  if (config.calendarMode === "disabled") {
    if (model.calendarAccount !== null || model.calendar !== null) binding("source_binding_mismatch", representations);
    representations.calendar = "disabled";
    return;
  }
  if (model.calendarAccount !== config.calendarAccount || !plain(model.calendar)
    || model.calendar.account !== config.calendarAccount
    || !identityMatches(model.calendar.identities?.registry, "google_calendar", config.calendarAccount, "calendar_registry")
    || !identityMatches(model.calendar.identities?.occurrences, "google_calendar", config.calendarAccount, "calendar_occurrences")) {
    binding("source_binding_mismatch", representations);
  }
  const projections = model.calendar.projections;
  if (!plain(projections)) binding("source_binding_mismatch", representations);
  if (![projections.registry, projections.occurrences].some((projection) => projection?.status !== "uninitialized")) {
    representations.calendar = "unrepresented";
    binding("source_binding_uninitialized", representations);
  }
  representations.calendar = "represented";
}

function validateGmailBinding(model, config, representations) {
  if (config.gmailMode === "disabled") {
    if (model.gmailAccount !== null || model.gmail !== null) binding("source_binding_mismatch", representations);
    representations.gmail = "disabled";
    return;
  }
  if (model.gmailAccount !== config.gmailAccount || !plain(model.gmail)
    || !identityMatches(model.gmail.identity, "gmail", config.gmailAccount, "academic_mail_receipts")) {
    binding("source_binding_mismatch", representations);
  }
  if (!plain(model.gmail.projection)) binding("source_binding_mismatch", representations);
  if (model.gmail.projection.status === "uninitialized") {
    representations.gmail = "unrepresented";
    binding("source_binding_uninitialized", representations);
  }
  representations.gmail = "represented";
}

function identityMatches(value, sourceType, sourceAccount, scope) {
  if (!plain(value) || value.sourceType !== sourceType || value.sourceAccount !== sourceAccount) return false;
  return scope === null || value.scope === scope;
}

function applyTestLifecycleControl(control) {
  if (!control || !(control.stateBuffer instanceof SharedArrayBuffer)) return;
  const state = new Int32Array(control.stateBuffer);
  if (state.length < 2) return;
  Atomics.store(state, 0, 1);
  Atomics.notify(state, 0);
  if (control.blockAfterStoreOpen === true) {
    Atomics.wait(state, 1, 0);
  }
}

function mapStoreFailure(error) {
  const domainCode = error instanceof ReadOnlyStoreError && [
    "invalid_database_path", "database_not_found", "database_schema_invalid", "database_read_failed",
  ].includes(error.code) ? error.code : null;
  return {
    stage: "database",
    code: domainCode === "database_schema_invalid" ? "database_schema_invalid" : "database_unavailable",
    domainCode,
  };
}

function mapMaterializationFailure(error) {
  const code = error instanceof MorningShadowMaterializationError ? error.code : null;
  return {
    stage: "materialization",
    code: "morning_materialization_failed",
    domainCode: typeof code === "string" ? code : null,
  };
}

function adapterFailure(config, representations, failure) {
  return buildAdapterFailureWireObject({
    runtimeBoundary: buildRuntimeBoundary(config, { representations }),
    ...failure,
  });
}

function adapterFailureV3(config, representations, failure) {
  return buildAdapterFailureWireObjectV3({
    runtimeBoundary: buildRuntimeBoundary(config, { representations }),
    ...failure,
  });
}

function adapterFailureV2(config, representations, failure) {
  return buildAdapterFailureWireObjectV2({
    runtimeBoundary: buildRuntimeBoundary(config, { representations }),
    ...failure,
  });
}

function binding(code, representations) {
  throw new AcademicRefreshMcpBindingError(code, representations);
}

function plain(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// ---------------------------------------------------------------- published generation (#181)

const PUBLICATION_DOMAIN_CODES = new Set([
  "publication_not_enabled", "publication_revoked", "publication_binding_mismatch", "publication_metadata_invalid",
  "publication_epoch_mismatch", "publication_lock_contended", "publication_lock_unavailable", "publication_root_invalid",
  "publication_generation_unavailable", "publication_pin_write_failed", "publication_admission_failed",
  "publication_reader_backlog", "generation_missing", "generation_path_invalid", "generation_size_invalid",
  "generation_sidecar_present", "generation_checksum_mismatch", "generation_open_failed",
]);

export function publicationFailureV3(config, code) {
  if (code === "request_deadline_exceeded") {
    return adapterFailureV3(config, initialRepresentations(config), {
      stage: "deadline", code: "request_deadline_exceeded", domainCode: null,
    });
  }
  return adapterFailureV3(config, initialRepresentations(config), {
    stage: "database",
    code: "database_unavailable",
    domainCode: PUBLICATION_DOMAIN_CODES.has(code) ? code
      : code === "publication_root_unsupported_format" || code === "publication_root_reparse_or_not_directory"
        || code === "publication_lock_name_invalid" || code === "publication_lock_platform_unsupported"
        ? "publication_root_invalid"
        : "publication_admission_failed",
  });
}

/**
 * Published read: admission (pair check + pin under the lock), file verification and SHA-256, the
 * unchanged read path on the pinned copy, the downgrade-only overlay, then the own-pin removal.
 * Never falls back to the live database. `post` reports pin/cleanup events to the parent.
 */
export async function executePublishedAcademicRefreshV3({
  config, nowUnix, published, post, dependencies = {}, publication, testLifecycleControl = null,
}) {
  const {
    admitPublishedRead, verifyPinnedGeneration, releaseOwnPin, publicationSourceView, applyPublicationOverlayV3,
  } = publication;
  const { root, sid, rid, confirmed, deadlineAt } = published;
  for (let attempt = 1; ; attempt += 1) {
    let admitted;
    try {
      admitted = await admitPublishedRead({
        root,
        deadlineAt,
        readerBindingSetId: config.bindingSetId,
        sid,
        rid,
        confirmed: attempt === 1 ? confirmed : [],
        onCleanupReport: (report) => post({ type: "cleanup_report", removed: report.removed, absent: report.absent }),
      });
    } catch (error) {
      if (error?.pinState === "clear") post({ type: "own_pin_clear" });
      return publicationFailureV3(config, error?.code);
    }
    if (admitted.generation === null) {
      post({ type: "own_pin_clear" });
      return publicationFailureV3(config, "publication_generation_unavailable");
    }
    post({ type: "pinned" });
    if (attempt === 1) applyTestLifecycleControl(testLifecycleControl);
    let result;
    let missing = false;
    let file = null;
    try {
      file = verifyPinnedGeneration(root, admitted.generation, { deadlineAt });
    } catch (error) {
      if (error?.code === "generation_missing") missing = true;
      else result = publicationFailureV3(config, error?.code);
    }
    if (file !== null) {
      const openPublished = (dbPath) => openReadOnlyStore(dbPath, { publishedGeneration: true });
      result = executeAcademicRefreshRuntimeV3({
        config: { ...config, dbPath: file },
        nowUnix,
        dependencies: { ...dependencies, openReadOnlyStore: dependencies.openReadOnlyStore || openPublished },
      });
      if (result?.kind === "academic_refresh") {
        result = applyPublicationOverlayV3(result, publicationSourceView(admitted.manifest));
      }
    }
    const cleared = releaseOwnPin(root, sid, rid);
    if (missing && attempt === 1 && cleared) continue; // once, same request id
    if (cleared) post({ type: "own_pin_clear" });
    return missing ? publicationFailureV3(config, "generation_missing") : result;
  }
}
