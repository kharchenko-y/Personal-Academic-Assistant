import { MOODLE_CANDIDATE_READ_SURFACES } from "../../../vu-moodle-connector/src/candidate-surfaces.js";

export function buildMoodleMaximumContextInventory(snapshot) {
  if (snapshot !== null && snapshot !== undefined && typeof snapshot !== "object") {
    throw new TypeError("snapshot must be an object or null");
  }
  const payload = snapshot || null;
  const candidatePayload = Array.isArray(payload?.candidateReadSurfaces)
    ? payload.candidateReadSurfaces
    : [];
  const discovered = new Map(candidatePayload
    .map((item) => [item?.id, item])
    .filter(([id]) => typeof id === "string"));
  const expectedIds = new Set(MOODLE_CANDIDATE_READ_SURFACES.map((surface) => surface.id));
  const discoveryComplete = candidatePayload.length === expectedIds.size
    && discovered.size === expectedIds.size
    && [...discovered.keys()].every((id) => expectedIds.has(id));

  const candidates = MOODLE_CANDIDATE_READ_SURFACES.map((surface) => {
    const evidence = discoveryComplete ? discovered.get(surface.id) : null;
    return Object.freeze({
      id: surface.id,
      priority: surface.priority,
      domain: surface.domain,
      functions: surface.functions,
      discoveryStatus: normalizeDiscoveryStatus(evidence?.discoveryStatus),
      advertisedFunctions: Object.freeze(validStrings(evidence?.advertisedFunctions)),
      missingFunctions: Object.freeze(validStrings(evidence?.missingFunctions)),
      auditStatus: surface.auditStatus,
      auditNote: surface.auditNote,
      reviewedAgainst: surface.reviewedAgainst,
      connectorAuthorization: surface.connectorAuthorization,
      runtimeStatus: "untried",
      value: surface.value,
    });
  });

  return Object.freeze({
    version: "moodle-maximum-context-inventory-v2",
    snapshotAvailable: payload !== null,
    advertisedFunctionList: payload?.advertisedFunctionList === true,
    discoveryAvailable: discoveryComplete,
    audited: Object.freeze({
      supportedFunctions: Object.freeze(validStrings(payload?.supportedFunctions)),
      unavailableFunctions: Object.freeze(validStrings(payload?.unavailableFunctions)),
      effectiveCapabilitiesPresent: Boolean(payload?.capabilities && typeof payload.capabilities === "object"),
    }),
    candidates: Object.freeze(candidates),
    summary: Object.freeze({
      candidateSurfaces: candidates.length,
      advertised: candidates.filter((item) => item.discoveryStatus === "advertised").length,
      partial: candidates.filter((item) => item.discoveryStatus === "partial").length,
      notAdvertised: candidates.filter((item) => item.discoveryStatus === "not_advertised").length,
      unknown: candidates.filter((item) => ["unknown", "snapshot_predates_discovery"].includes(item.discoveryStatus)).length,
      criticalAdvertised: candidates.filter((item) => item.priority === "critical" && item.discoveryStatus === "advertised").length,
      highAdvertised: candidates.filter((item) => item.priority === "high" && item.discoveryStatus === "advertised").length,
      auditedSafeRead: candidates.filter((item) => item.auditStatus === "audited_safe_read").length,
      rejectedSemanticWriteRisk: candidates.filter((item) => item.auditStatus === "rejected_semantic_write_risk").length,
      pendingAudit: candidates.filter((item) => ["not_audited", "provider_declared_read_pending_review"].includes(item.auditStatus)).length,
      allowlisted: candidates.filter((item) => item.connectorAuthorization === "allowlisted").length,
      runtimeVerified: candidates.filter((item) => item.runtimeStatus === "runtime_verified").length,
    }),
    limitation: discoveryComplete
      ? null
      : Object.freeze({
          source: "moodle_capability_inventory",
          code: payload
            ? candidatePayload.length > 0
              ? "capability_candidate_discovery_incomplete"
              : "capability_snapshot_predates_maximum_context_discovery"
            : "capability_snapshot_uninitialized",
          message: payload
            ? candidatePayload.length > 0
              ? "The Moodle maximum-context candidate discovery payload is incomplete; candidate absence must not be interpreted until a complete capability snapshot is verified."
              : "The current Moodle capability snapshot predates maximum-context candidate discovery; refresh source_capabilities before interpreting candidate absence."
            : "Moodle capability snapshot is unavailable; candidate read surfaces are unknown.",
        }),
  });
}

function normalizeDiscoveryStatus(value) {
  return new Set(["advertised", "partial", "not_advertised", "unknown"]).has(value)
    ? value
    : "snapshot_predates_discovery";
}

function validStrings(values) {
  return Array.isArray(values)
    ? values.filter((value) => typeof value === "string" && value.length > 0)
    : [];
}
