import { evaluateProjectionFreshness } from "../freshness.js";
import { getRuntimeCapabilityEvidence } from "../runtime-capabilities.js";
import { buildMoodleMaximumContextInventory } from "./moodle-maximum-context-inventory.js";

const HOUR = 3_600;
const MATERIAL_POLICY_ID = "moodle-material-v1";
const MATERIAL_TTL_SECONDS = 6 * HOUR;

export const MOODLE_MATERIAL_SOURCES = Object.freeze({
  resource_files: Object.freeze({ scope: "course_resources", label: "Resources" }),
  pages: Object.freeze({ scope: "course_pages", label: "Pages" }),
  urls: Object.freeze({ scope: "course_urls", label: "URLs" }),
  labels: Object.freeze({ scope: "course_labels", label: "Labels" }),
  books: Object.freeze({ scope: "course_books", label: "Books" }),
});

export function buildMoodleCourseMaterialsReadModel({ store, sourceAccount, nowUnix }) {
  if (!store || typeof store.getProjectionScope !== "function" || typeof store.getCurrentEntities !== "function") {
    throw new TypeError("Jarvis store with projection reads is required");
  }
  if (!sourceAccount) throw new TypeError("Moodle source account is required");
  if (!Number.isInteger(nowUnix) || nowUnix < 0) throw new TypeError("nowUnix must be a non-negative integer");

  const capabilityIdentity = { sourceType: "vu_moodle", sourceAccount, scope: "source_capabilities" };
  const snapshot = store.getCurrentEntities({
    ...capabilityIdentity,
    entityType: "source_capability_snapshot",
  })[0]?.payload || null;
  const inventory = buildMoodleMaximumContextInventory(snapshot);

  const sources = {};
  const allMaterials = [];
  for (const [surfaceId, spec] of Object.entries(MOODLE_MATERIAL_SOURCES)) {
    const identity = { sourceType: "vu_moodle", sourceAccount, scope: spec.scope };
    const projection = store.getProjectionScope(identity);
    const checkpoint = typeof store.getCheckpoint === "function" ? store.getCheckpoint(identity) : null;
    const freshness = evaluateProjectionFreshness({
      projection,
      checkpoint,
      nowUnix,
      sourceName: surfaceId,
      policyEntry: {
        scope: spec.scope,
        class: "course_content",
        maxAgeSeconds: MATERIAL_TTL_SECONDS,
        requiredForWorkload: false,
      },
    });
    const runtime = getRuntimeCapabilityEvidence({ store, sourceAccount, capability: surfaceId });
    const candidate = inventory.candidates.find((item) => item.id === surfaceId) || null;
    const entities = projection?.status === "verified" || projection?.status === "stale"
      ? store.getCurrentEntities({ ...identity, entityType: "academic_course_material" })
      : [];
    const materials = entities.map((entity) => entity.payload).filter(Boolean);
    allMaterials.push(...materials);

    sources[surfaceId] = Object.freeze({
      label: spec.label,
      scope: spec.scope,
      discoveryStatus: candidate?.discoveryStatus || "unknown",
      auditStatus: candidate?.auditStatus || "not_audited",
      connectorAuthorization: candidate?.connectorAuthorization || "not_allowlisted",
      runtimeStatus: runtime.status,
      projectionStatus: projection?.status || "uninitialized",
      freshness: freshness.state,
      lastVerifiedAt: freshness.lastVerifiedAt,
      ageSeconds: freshness.ageSeconds,
      count: materials.length,
      byCourse: Object.freeze(countByCourse(materials)),
    });
  }

  const sourceValues = Object.values(sources);
  return Object.freeze({
    version: "moodle-course-materials-read-model-v1",
    policyId: MATERIAL_POLICY_ID,
    evaluatedAtUnix: nowUnix,
    state: combinedState(sourceValues),
    sources: Object.freeze(sources),
    summary: Object.freeze({
      surfaces: sourceValues.length,
      verifiedSurfaces: sourceValues.filter((item) => item.projectionStatus === "verified").length,
      staleSurfaces: sourceValues.filter((item) => item.projectionStatus === "stale").length,
      uninitializedSurfaces: sourceValues.filter((item) => item.projectionStatus === "uninitialized").length,
      runtimeDeniedSurfaces: sourceValues.filter((item) => item.runtimeStatus === "denied").length,
      totalMaterials: allMaterials.length,
      coursesWithMaterials: new Set(allMaterials.map((item) => item.courseId).filter(Number.isInteger)).size,
    }),
    limitations: Object.freeze(buildLimitations(sources)),
  });
}

function countByCourse(materials) {
  const counts = new Map();
  for (const material of materials) {
    if (!Number.isInteger(material?.courseId)) continue;
    const key = `${material.courseId}:${material.courseName || ""}`;
    const previous = counts.get(key) || { courseId: material.courseId, courseName: material.courseName || "", count: 0 };
    previous.count += 1;
    counts.set(key, previous);
  }
  return [...counts.values()].sort((left, right) => left.courseId - right.courseId);
}

function combinedState(sources) {
  if (sources.some((item) => item.projectionStatus === "stale")) return "stale";
  if (sources.every((item) => item.projectionStatus === "verified" && item.freshness === "fresh")) return "fresh";
  if (sources.some((item) => item.runtimeStatus === "denied")) return "limited";
  if (sources.some((item) => item.projectionStatus === "uninitialized")) return "incomplete";
  if (sources.some((item) => item.freshness === "expired")) return "expired";
  if (sources.some((item) => item.freshness === "unknown")) return "incomplete";
  return "limited";
}

function buildLimitations(sources) {
  const limitations = [];
  for (const [surfaceId, source] of Object.entries(sources)) {
    if (source.runtimeStatus === "denied") {
      limitations.push(Object.freeze({
        source: surfaceId,
        code: "material_surface_runtime_denied",
        message: `${surfaceId} was denied by Moodle at runtime; this material type is not fully covered.`,
      }));
    } else if (source.projectionStatus === "uninitialized") {
      limitations.push(Object.freeze({
        source: surfaceId,
        code: "material_surface_uninitialized",
        message: `${surfaceId} has not yet completed a verified provider read.`,
      }));
    } else if (source.projectionStatus === "stale") {
      limitations.push(Object.freeze({
        source: surfaceId,
        code: "material_surface_stale",
        message: `${surfaceId} retains last-known facts after a failed or incomplete refresh.`,
      }));
    } else if (source.freshness === "expired") {
      limitations.push(Object.freeze({
        source: surfaceId,
        code: "material_surface_expired",
        message: `${surfaceId} facts are older than the ${MATERIAL_TTL_SECONDS / HOUR}h material freshness target.`,
      }));
    }
  }
  return limitations;
}
