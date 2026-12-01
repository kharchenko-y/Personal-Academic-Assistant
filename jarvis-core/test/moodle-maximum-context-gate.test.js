import assert from "node:assert/strict";
import test from "node:test";
import {
  MaximumContextSurfaceError,
  requireMoodleMaximumContextSurface,
} from "../src/academic/moodle-maximum-context-gate.js";
import { MOODLE_CANDIDATE_READ_SURFACES } from "../../vu-moodle-connector/src/candidate-surfaces.js";

const ACCOUNT = "emokymai.vu.lt";

function completeCandidatePayload(overrides = {}) {
  return MOODLE_CANDIDATE_READ_SURFACES.map((surface) => ({
    id: surface.id,
    discoveryStatus: overrides[surface.id]?.discoveryStatus ?? "advertised",
    advertisedFunctions: overrides[surface.id]?.advertisedFunctions ?? [...surface.functions],
    missingFunctions: overrides[surface.id]?.missingFunctions ?? [],
  }));
}

function storeFixture({
  projectionStatus = "verified",
  candidateReadSurfaces = completeCandidatePayload(),
  latestRuns = {},
  includeSnapshot = true,
} = {}) {
  return {
    getProjectionScope(identity) {
      assert.equal(identity.sourceType, "vu_moodle");
      assert.equal(identity.sourceAccount, ACCOUNT);
      assert.equal(identity.scope, "source_capabilities");
      return { status: projectionStatus };
    },
    getCurrentEntities(identity) {
      assert.equal(identity.entityType, "source_capability_snapshot");
      if (!includeSnapshot) return [];
      return [{
        payload: {
          advertisedFunctionList: true,
          candidateReadSurfaces,
        },
        lastVerifiedAt: "2026-09-04T12:06:20.029Z",
      }];
    },
    getLatestRunForScope({ scope }) {
      return latestRuns[scope] ?? null;
    },
  };
}

test("advertised audited allowlisted resource surface passes with unproven runtime evidence", () => {
  const result = requireMoodleMaximumContextSurface({
    store: storeFixture(),
    sourceAccount: ACCOUNT,
    surfaceId: "resource_files",
  });
  assert.deepEqual(result, {
    surfaceId: "resource_files",
    discoveryStatus: "advertised",
    auditStatus: "audited_safe_read",
    connectorAuthorization: "allowlisted",
    runtimeStatus: "unproven",
    runtimeScope: "course_resources",
    snapshotLastVerifiedAt: "2026-09-04T12:06:20.029Z",
  });
});

test("Feedback narrow surface passes gate with tracked runtime evidence", () => {
  const result = requireMoodleMaximumContextSurface({
    store: storeFixture(),
    sourceAccount: ACCOUNT,
    surfaceId: "feedback_forms",
  });
  assert.deepEqual(result, {
    surfaceId: "feedback_forms",
    discoveryStatus: "advertised",
    auditStatus: "audited_safe_read",
    connectorAuthorization: "allowlisted",
    runtimeStatus: "unproven",
    runtimeScope: "course_feedback_forms",
    snapshotLastVerifiedAt: "2026-09-04T12:06:20.029Z",
  });
});

test("Database structural surface passes gate while entry reads remain outside authorization", () => {
  const result = requireMoodleMaximumContextSurface({
    store: storeFixture(),
    sourceAccount: ACCOUNT,
    surfaceId: "databases",
  });
  assert.deepEqual(result, {
    surfaceId: "databases",
    discoveryStatus: "advertised",
    auditStatus: "audited_safe_read",
    connectorAuthorization: "allowlisted",
    runtimeStatus: "unproven",
    runtimeScope: "course_databases",
    snapshotLastVerifiedAt: "2026-09-04T12:06:20.029Z",
  });
});

test("Choice structural surface passes gate while response/result reads remain outside authorization", () => {
  const result = requireMoodleMaximumContextSurface({
    store: storeFixture(),
    sourceAccount: ACCOUNT,
    surfaceId: "choices",
  });
  assert.deepEqual(result, {
    surfaceId: "choices",
    discoveryStatus: "advertised",
    auditStatus: "audited_safe_read",
    connectorAuthorization: "allowlisted",
    runtimeStatus: "unproven",
    runtimeScope: "course_choices",
    snapshotLastVerifiedAt: "2026-09-04T12:06:20.029Z",
  });
});

test("forum replies are blocked by semantic write-risk audit despite provider advertisement", () => {
  assert.throws(
    () => requireMoodleMaximumContextSurface({
      store: storeFixture(),
      sourceAccount: ACCOUNT,
      surfaceId: "forum_replies",
    }),
    (error) => error instanceof MaximumContextSurfaceError
      && error.code === "maximum_context_surface_semantic_write_risk",
  );
});

test("calendar candidate is blocked until safe-read audit completes", () => {
  assert.throws(
    () => requireMoodleMaximumContextSurface({
      store: storeFixture(),
      sourceAccount: ACCOUNT,
      surfaceId: "calendar_action_events",
    }),
    (error) => error instanceof MaximumContextSurfaceError
      && error.code === "maximum_context_surface_not_audited",
  );
});

test("incomplete capability discovery fails before surface authorization", () => {
  assert.throws(
    () => requireMoodleMaximumContextSurface({
      store: storeFixture({ candidateReadSurfaces: completeCandidatePayload().slice(0, 3) }),
      sourceAccount: ACCOUNT,
      surfaceId: "resource_files",
    }),
    (error) => error instanceof MaximumContextSurfaceError
      && error.code === "maximum_context_discovery_incomplete",
  );
});

test("provider non-advertisement fails before execution even for locally audited function", () => {
  const candidateReadSurfaces = completeCandidatePayload({
    resource_files: {
      discoveryStatus: "not_advertised",
      advertisedFunctions: [],
      missingFunctions: ["mod_resource_get_resources_by_courses"],
    },
  });
  assert.throws(
    () => requireMoodleMaximumContextSurface({
      store: storeFixture({ candidateReadSurfaces }),
      sourceAccount: ACCOUNT,
      surfaceId: "resource_files",
    }),
    (error) => error instanceof MaximumContextSurfaceError
      && error.code === "maximum_context_surface_not_advertised",
  );
});

test("provider nopermissions evidence blocks repeated content reads locally", () => {
  const store = storeFixture({
    latestRuns: {
      course_pages: {
        id: "denied-run",
        status: "failed",
        startedAt: "2026-09-04T12:10:00.000Z",
        finishedAt: "2026-09-04T12:10:01.000Z",
        errorCode: "nopermissions",
      },
    },
  });
  assert.throws(
    () => requireMoodleMaximumContextSurface({
      store,
      sourceAccount: ACCOUNT,
      surfaceId: "pages",
    }),
    (error) => error instanceof MaximumContextSurfaceError
      && error.code === "maximum_context_surface_runtime_denied",
  );
});

test("unverified capability projection and unknown surface both fail closed", () => {
  assert.throws(
    () => requireMoodleMaximumContextSurface({
      store: storeFixture({ projectionStatus: "stale" }),
      sourceAccount: ACCOUNT,
      surfaceId: "resource_files",
    }),
    (error) => error.code === "maximum_context_discovery_unverified",
  );
  assert.throws(
    () => requireMoodleMaximumContextSurface({
      store: storeFixture(),
      sourceAccount: ACCOUNT,
      surfaceId: "not-a-real-surface",
    }),
    (error) => error.code === "maximum_context_surface_unknown",
  );
});
