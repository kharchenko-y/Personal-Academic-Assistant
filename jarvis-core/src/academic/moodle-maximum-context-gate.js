import { buildMoodleMaximumContextInventory } from "./moodle-maximum-context-inventory.js";
import { getRuntimeCapabilityEvidence } from "../runtime-capabilities.js";

export class MaximumContextSurfaceError extends Error {
  constructor(message, code = "maximum_context_surface_error") {
    super(message);
    this.name = "MaximumContextSurfaceError";
    this.code = code;
  }
}

export function requireMoodleMaximumContextSurface({
  store,
  sourceAccount,
  surfaceId,
  sourceType = "vu_moodle",
}) {
  if (!store || typeof store.getProjectionScope !== "function" || typeof store.getCurrentEntities !== "function") {
    throw new TypeError("Jarvis store with projection reads is required");
  }
  if (!sourceAccount) throw new TypeError("Source account is required");
  if (!surfaceId) throw new TypeError("Maximum-context surface id is required");

  const identity = { sourceType, sourceAccount, scope: "source_capabilities" };
  const projection = store.getProjectionScope(identity);
  if (projection?.status !== "verified") {
    throw new MaximumContextSurfaceError(
      `Verified Moodle capability discovery is required before using ${surfaceId}`,
      "maximum_context_discovery_unverified",
    );
  }

  const snapshot = store.getCurrentEntities({
    ...identity,
    entityType: "source_capability_snapshot",
  })[0];
  if (!snapshot?.payload) {
    throw new MaximumContextSurfaceError(
      `Moodle capability snapshot is missing before using ${surfaceId}`,
      "maximum_context_discovery_missing",
    );
  }

  const inventory = buildMoodleMaximumContextInventory(snapshot.payload);
  if (!inventory.discoveryAvailable) {
    throw new MaximumContextSurfaceError(
      `Moodle maximum-context discovery is incomplete before using ${surfaceId}`,
      "maximum_context_discovery_incomplete",
    );
  }

  const surface = inventory.candidates.find((item) => item.id === surfaceId);
  if (!surface) {
    throw new MaximumContextSurfaceError(
      `Unknown Moodle maximum-context surface: ${surfaceId}`,
      "maximum_context_surface_unknown",
    );
  }
  if (surface.discoveryStatus !== "advertised") {
    throw new MaximumContextSurfaceError(
      `Moodle maximum-context surface ${surfaceId} is ${surface.discoveryStatus}`,
      "maximum_context_surface_not_advertised",
    );
  }
  if (surface.auditStatus === "rejected_semantic_write_risk") {
    throw new MaximumContextSurfaceError(
      `Moodle maximum-context surface ${surfaceId} was rejected by Jarvis side-effect audit`,
      "maximum_context_surface_semantic_write_risk",
    );
  }
  if (surface.auditStatus !== "audited_safe_read") {
    throw new MaximumContextSurfaceError(
      `Moodle maximum-context surface ${surfaceId} has not completed the safe-read audit`,
      "maximum_context_surface_not_audited",
    );
  }
  if (surface.connectorAuthorization !== "allowlisted") {
    throw new MaximumContextSurfaceError(
      `Moodle maximum-context surface ${surfaceId} is not connector-allowlisted`,
      "maximum_context_surface_not_allowlisted",
    );
  }

  const runtime = getRuntimeCapabilityEvidence({
    store,
    sourceType,
    sourceAccount,
    capability: surfaceId,
  });
  if (runtime.status === "denied") {
    throw new MaximumContextSurfaceError(
      `Moodle maximum-context surface ${surfaceId} was denied by the provider (${runtime.lastRun.errorCode})`,
      "maximum_context_surface_runtime_denied",
    );
  }

  return Object.freeze({
    surfaceId,
    discoveryStatus: surface.discoveryStatus,
    auditStatus: surface.auditStatus,
    connectorAuthorization: surface.connectorAuthorization,
    runtimeStatus: runtime.status,
    runtimeScope: runtime.scope,
    snapshotLastVerifiedAt: snapshot.lastVerifiedAt,
  });
}
