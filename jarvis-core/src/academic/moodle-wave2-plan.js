import { buildMoodleMaximumContextInventory } from "./moodle-maximum-context-inventory.js";
import { MOODLE_WAVE2_SURFACES } from "../adapters/moodle-wave2-activities.js";

const ORDER = Object.freeze([
  "h5p_activities",
  "scorm_packages",
  "feedback_forms",
  "databases",
  "choices",
]);

export function buildMoodleWave2IntegrationPlan(snapshot) {
  const inventory = buildMoodleMaximumContextInventory(snapshot);
  const surfaces = ORDER.map((surfaceId) => {
    const candidate = inventory.candidates.find((item) => item.id === surfaceId) || null;
    const spec = MOODLE_WAVE2_SURFACES[surfaceId];
    const advertised = candidate?.discoveryStatus === "advertised";
    const audited = candidate?.auditStatus === "audited_safe_read";
    const allowlisted = candidate?.connectorAuthorization === "allowlisted";
    return Object.freeze({
      surfaceId,
      scope: spec.scope,
      functions: spec.moodleFunctions,
      discoveryStatus: candidate?.discoveryStatus || "unknown",
      auditStatus: candidate?.auditStatus || "not_audited",
      connectorAuthorization: candidate?.connectorAuthorization || "not_allowlisted",
      contractReady: advertised && audited,
      providerProbeAuthorized: advertised && audited && allowlisted,
      privacyBoundary: privacyBoundary(surfaceId),
    });
  });

  return Object.freeze({
    version: "moodle-wave2-integration-plan-v1",
    discoveryAvailable: inventory.discoveryAvailable,
    surfaces: Object.freeze(surfaces),
    summary: Object.freeze({
      surfaces: surfaces.length,
      contractReady: surfaces.filter((item) => item.contractReady).length,
      providerProbeAuthorized: surfaces.filter((item) => item.providerProbeAuthorized).length,
      blockedOnAuthorization: surfaces.filter((item) => item.contractReady && !item.providerProbeAuthorized).length,
    }),
    externalWriteAuthorized: false,
    networkUsed: false,
  });
}

function privacyBoundary(surfaceId) {
  switch (surfaceId) {
    case "h5p_activities":
      return "activity discovery only; no attempts or result records";
    case "scorm_packages":
      return "package/SCO structure only; drop launch, extradata and all user tracking";
    case "feedback_forms":
      return "form/question structure only; no responses, analysis or respondent lists";
    case "databases":
      return "database and field schema only; no entries or user-generated record contents";
    case "choices":
      return "choice/options only; drop aggregate counts and authenticated-user checked state";
    default:
      return "bounded course structure only";
  }
}
