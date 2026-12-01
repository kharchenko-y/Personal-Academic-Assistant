// Downgrade-only overlay of the publication restrictions onto an academic-refresh wire object (v3;
// the published path emits only wire v3).
// It never improves anything: fresh_verified may become stale_verified, a "fresh" freshness state
// may become "stale"; expired / unknown / uninitialized / incomplete states, timestamps and ages are
// kept as they are. A restricted source always carries a limitation code and a warning, so neither
// the structured object nor its text can be read as complete or as evidence of absence.
const LIMITATION_CODES = Object.freeze({
  refresh_failed: "publication_refresh_failed",
  refresh_blocked: "publication_refresh_blocked",
  refresh_unconfirmed: "publication_refresh_unconfirmed",
  writer_recovery_required: "publication_writer_recovery_required",
  publication_not_applied: "publication_not_applied",
  publication_reset: "publication_reset",
});
const MAX_LIMITATIONS = 20;
const MAX_WARNINGS = 61;

export function publicationLimitationCode(view) {
  if (!view) return null;
  if (view.restriction) return LIMITATION_CODES[view.restriction] ?? "publication_restricted";
  if (view.unconfirmed) return LIMITATION_CODES.refresh_unconfirmed;
  return null;
}

export function applyPublicationOverlayV3(publicObject, sourceView) {
  if (!publicObject || publicObject.kind !== "academic_refresh" || publicObject.academicRefresh?.outcome !== "success") {
    return publicObject;
  }
  if (publicObject.version !== "academic-refresh-mcp-wire-v3" || !publicObject.gmailContentAssessment) {
    throw new TypeError("The publication overlay accepts only a successful wire v3 object");
  }
  const next = structuredClone(publicObject);
  const refresh = next.academicRefresh;
  for (const record of refresh.sources) {
    const code = publicationLimitationCode(sourceView?.[record.sourceId]);
    if (code === null) continue;
    if (record.status === "fresh_verified") record.status = "stale_verified";
    if (record.freshnessState === "fresh") record.freshnessState = "stale";
    record.absenceClaimAllowed = false;
    if (!record.limitations.includes(code)) {
      if (record.limitations.length >= MAX_LIMITATIONS) record.limitations = record.limitations.slice(0, MAX_LIMITATIONS - 1);
      record.limitations.push(code);
    }
    if (refresh.warnings.length < MAX_WARNINGS
      && !refresh.warnings.some((warning) => warning.sourceId === record.sourceId && warning.code === code)) {
      refresh.warnings.push({ sourceId: record.sourceId, code });
    }
  }
  // A restricted Gmail source never keeps a confident content assessment (wire v3).
  if (next.gmailContentAssessment.assessment !== "not_applicable" && publicationLimitationCode(sourceView?.gmail) !== null) {
    next.gmailContentAssessment.assessment = "unknown";
    next.gmailContentAssessment.limitedMessages = null;
  }
  // Coverage is recomputed with the core's own rule, so it can only get narrower.
  const sources = refresh.sources;
  const complete = sources.every((record) => record.status === "fresh_verified"
    && record.coverageClaim !== null && record.limitations.length === 0);
  const represented = sources.some((record) => !["not_connected", "uninitialized"].includes(record.status));
  const before = refresh.coverage.state;
  const recomputed = complete ? "complete" : represented ? "partial" : "insufficient";
  const rank = { complete: 0, partial: 1, insufficient: 2 };
  refresh.coverage.state = rank[recomputed] >= rank[before] ? recomputed : before;
  refresh.coverage.globalAbsenceClaimAllowed = false;
  refresh.coverage.freshVerifiedSources = sources
    .filter((record) => record.status === "fresh_verified")
    .map((record) => record.sourceId);
  refresh.coverage.limitedSources = sources
    .filter((record) => record.status !== "fresh_verified" || record.limitations.length > 0)
    .map((record) => record.sourceId);
  return next;
}
