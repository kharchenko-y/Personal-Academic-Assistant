import { sha256 } from "../canonical.js";
import {
  classifyMoodleWave2StructureError,
  classifyMoodleWave2StructureResponse,
} from "../academic/moodle-wave2-structure-policy.js";

const MAX_COURSES = 30;
const MAX_INSTANCES = 500;
const MAX_CHILDREN_PER_INSTANCE = 250;
const MAX_NAME = 500;
const MAX_TEXT_PREVIEW = 4_000;
const DETAIL_CONCURRENCY = 2;

export const MOODLE_WAVE2_SURFACES = Object.freeze({
  h5p_activities: Object.freeze({
    scope: "course_h5p_activities",
    kind: "h5p",
    listMethod: "listH5pActivities",
    responseKey: "h5pactivities",
    moodleFunctions: Object.freeze(["mod_h5pactivity_get_h5pactivities_by_courses"]),
    detailMethod: null,
  }),
  scorm_packages: Object.freeze({
    scope: "course_scorm_packages",
    kind: "scorm",
    listMethod: "listScorms",
    responseKey: "scorms",
    moodleFunctions: Object.freeze(["mod_scorm_get_scorms_by_courses", "mod_scorm_get_scorm_scoes"]),
    detailMethod: "getScormScoes",
  }),
  feedback_forms: Object.freeze({
    scope: "course_feedback_forms",
    kind: "feedback",
    listMethod: "listFeedbacks",
    responseKey: "feedbacks",
    moodleFunctions: Object.freeze(["mod_feedback_get_feedbacks_by_courses", "mod_feedback_get_items"]),
    detailMethod: "getFeedbackItems",
  }),
  databases: Object.freeze({
    scope: "course_databases",
    kind: "database",
    listMethod: "listDatabases",
    responseKey: "databases",
    moodleFunctions: Object.freeze(["mod_data_get_databases_by_courses", "mod_data_get_fields"]),
    detailMethod: "getDatabaseFields",
  }),
  choices: Object.freeze({
    scope: "course_choices",
    kind: "choice",
    listMethod: "listChoices",
    responseKey: "choices",
    moodleFunctions: Object.freeze(["mod_choice_get_choices_by_courses", "mod_choice_get_choice_options"]),
    detailMethod: "getChoiceOptions",
  }),
});

export class MoodleWave2ActivityError extends Error {
  constructor(message, code = "moodle_wave2_activity_error") {
    super(message);
    this.name = "MoodleWave2ActivityError";
    this.code = code;
  }
}

export function createMoodleWave2ActivityAdapter({ client, account, courses, surfaceId, now = Date.now }) {
  const spec = MOODLE_WAVE2_SURFACES[surfaceId];
  if (!spec) throw new MoodleWave2ActivityError("Unsupported Moodle wave-2 surface", "unsupported_wave2_surface");
  if (!client || typeof client[spec.listMethod] !== "function") {
    throw new TypeError(`Moodle client with ${spec.listMethod} is required`);
  }
  if (spec.detailMethod && typeof client[spec.detailMethod] !== "function") {
    throw new TypeError(`Moodle client with ${spec.detailMethod} is required`);
  }
  if (!account || typeof account !== "string") throw new TypeError("Moodle account identifier is required");
  if (!Array.isArray(courses)) throw new TypeError("Verified course projection is required");
  if (courses.length > MAX_COURSES) throw new RangeError(`Wave-2 refresh is limited to ${MAX_COURSES} courses`);

  const normalizedCourses = courses.map(normalizeCourse);
  const courseById = new Map();
  for (const course of normalizedCourses) {
    if (courseById.has(course.id)) {
      throw new MoodleWave2ActivityError("Verified course projection contains duplicate provider ids", "duplicate_course_scope");
    }
    courseById.set(course.id, course);
  }

  return Object.freeze({
    sourceType: "vu_moodle",
    sourceAccount: account,
    readOnly: true,
    async read() {
      const observedUnix = Math.floor(now() / 1000);
      const courseIds = normalizedCourses.map((course) => course.id);
      if (courseIds.length === 0) return completeResult({ observedUnix, courseIds, surfaceId, spec, items: [] });

      const provider = await client[spec.listMethod](courseIds);
      const inventory = requireProviderArray(provider, spec.responseKey, `${surfaceId} inventory`);
      validateInventoryWarnings(provider?.warnings, `${surfaceId} inventory`);
      if (inventory.length > MAX_INSTANCES) {
        throw new MoodleWave2ActivityError(`Wave-2 inventory exceeds ${MAX_INSTANCES} instances`, "wave2_scope_too_large");
      }

      const enriched = spec.detailMethod
        ? await mapWithConcurrency(inventory, DETAIL_CONCURRENCY, async (raw) => ({
            raw,
            detail: await readDetail({ client, spec, raw, surfaceId, courseById }),
          }))
        : inventory.map((raw) => ({ raw, detail: notApplicableStructure() }));

      const byKey = new Map();
      for (const entry of enriched) {
        const item = normalizeActivity({ raw: entry.raw, detail: entry.detail, spec, surfaceId, courseById });
        const prior = byKey.get(item.entityKey);
        if (!prior) {
          byKey.set(item.entityKey, item);
          continue;
        }
        if (sha256(prior) !== sha256(item)) {
          throw new MoodleWave2ActivityError(`Conflicting duplicate activity identity: ${item.entityKey}`, "conflicting_wave2_identity");
        }
      }

      return completeResult({
        observedUnix,
        courseIds,
        surfaceId,
        spec,
        items: [...byKey.values()].sort((left, right) => left.entityKey.localeCompare(right.entityKey)),
      });
    },
  });
}

async function readDetail({ client, spec, raw, surfaceId, courseById }) {
  const id = positiveInteger(raw?.id, `${surfaceId} id`);
  const courseId = positiveInteger(raw?.course, "course id");
  if (!courseById.has(courseId)) {
    throw new MoodleWave2ActivityError(`Wave-2 activity references unexpected course ${courseId}`, "unexpected_wave2_course");
  }

  let response;
  try {
    if (surfaceId === "feedback_forms") response = await client[spec.detailMethod](id, courseId);
    else response = await client[spec.detailMethod](id);
  } catch (error) {
    const classified = classifyMoodleWave2StructureError(error);
    if (classified) return classified;
    throw error;
  }

  const classified = classifyMoodleWave2StructureResponse({ surfaceId, response });
  if (classified.items.length > MAX_CHILDREN_PER_INSTANCE) {
    throw new MoodleWave2ActivityError(
      `${surfaceId} detail exceeds ${MAX_CHILDREN_PER_INSTANCE} child records`,
      "wave2_detail_too_large",
    );
  }
  return classified;
}

function normalizeActivity({ raw, detail, spec, surfaceId, courseById }) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new MoodleWave2ActivityError("Wave-2 activity item is malformed", "invalid_wave2_item");
  }
  const id = positiveInteger(raw.id, `${surfaceId} id`);
  const courseId = positiveInteger(raw.course, "course id");
  const course = courseById.get(courseId);
  if (!course) {
    throw new MoodleWave2ActivityError(`Wave-2 activity references unexpected course ${courseId}`, "unexpected_wave2_course");
  }

  const intro = textFact(raw.intro);
  const payload = {
    surfaceId,
    activityType: spec.kind,
    id,
    courseId,
    courseName: course.name,
    courseModuleId: optionalPositiveInteger(raw.coursemodule ?? raw.cmid, "course module id"),
    name: boundedText(raw.name, MAX_NAME, true, "activity name"),
    introPreview: intro.preview,
    introHash: intro.hash,
    modifiedUnix: optionalNonNegativeInteger(raw.timemodified, "timemodified"),
    opensUnix: optionalNonNegativeInteger(raw.timeopen ?? raw.open, "open time"),
    closesUnix: optionalNonNegativeInteger(raw.timeclose ?? raw.close, "close time"),
    structureCoverage: normalizeStructureCoverage(surfaceId, detail),
    structure: normalizeStructure(surfaceId, detail?.items),
    configuration: normalizeConfiguration(surfaceId, raw),
  };

  return Object.freeze({
    entityType: "academic_course_activity_context",
    entityKey: `${spec.kind}:${courseId}:${id}`,
    payload: deepFreeze(payload),
    evidence: Object.freeze({
      connector: "vu-moodle-connector",
      connectorVersion: "0.1.12",
      moodleFunctions: spec.moodleFunctions,
      surfaceId,
      courseId,
      activityId: id,
    }),
  });
}

function normalizeStructureCoverage(surfaceId, detail) {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) {
    throw new MoodleWave2ActivityError("Wave-2 detail coverage is malformed", "invalid_wave2_detail");
  }
  const allowed = new Set(["not_applicable", "verified", "limited", "unavailable"]);
  if (!allowed.has(detail.status)) {
    throw new MoodleWave2ActivityError("Wave-2 detail coverage status is invalid", "invalid_wave2_detail");
  }
  if (surfaceId === "h5p_activities" && detail.status !== "not_applicable") {
    throw new MoodleWave2ActivityError("H5P discovery must not invent nested structure coverage", "invalid_wave2_detail");
  }
  if (surfaceId !== "h5p_activities" && detail.status === "not_applicable") {
    throw new MoodleWave2ActivityError("Wave-2 structured activity cannot use not-applicable coverage", "invalid_wave2_detail");
  }
  if (!Array.isArray(detail.warningCodes)) {
    throw new MoodleWave2ActivityError("Wave-2 detail warning codes are malformed", "invalid_wave2_detail");
  }
  return Object.freeze({
    status: detail.status,
    authoritativeStructure: detail.authoritativeStructure === true,
    warningCodes: Object.freeze([...detail.warningCodes]),
  });
}

function normalizeStructure(surfaceId, detail) {
  if (surfaceId === "h5p_activities") return Object.freeze([]);
  if (!Array.isArray(detail)) throw new MoodleWave2ActivityError("Wave-2 detail is malformed", "invalid_wave2_detail");

  if (surfaceId === "scorm_packages") {
    return Object.freeze(detail.map((item) => Object.freeze({
      id: positiveInteger(item?.id, "SCO id"),
      parentRef: boundedText(item?.parent, 200, false, "SCO parent"),
      identifierRef: boundedText(item?.identifier, 300, false, "SCO identifier"),
      title: boundedText(item?.title ?? item?.identifier, MAX_NAME, false, "SCO title"),
      type: boundedText(item?.scormtype, 100, false, "SCO type"),
      sortOrder: optionalNonNegativeInteger(item?.sortorder, "SCO sort order"),
    })));
  }

  if (surfaceId === "feedback_forms") {
    return Object.freeze(detail.map((item) => {
      const label = textFact(firstNonBlank(item?.name, item?.label, item?.presentation));
      return Object.freeze({
        id: positiveInteger(item?.id, "feedback item id"),
        type: boundedText(item?.typ ?? item?.type, 100, false, "feedback item type"),
        labelPreview: label.preview,
        labelHash: label.hash,
        required: optionalBoolean(item?.required),
      });
    }));
  }

  if (surfaceId === "databases") {
    return Object.freeze(detail.map((item) => {
      const description = textFact(item?.description);
      return Object.freeze({
        id: positiveInteger(item?.id, "database field id"),
        name: boundedText(item?.name, MAX_NAME, true, "database field name"),
        type: boundedText(item?.type, 100, false, "database field type"),
        descriptionPreview: description.preview,
        descriptionHash: description.hash,
        required: optionalBoolean(item?.required),
      });
    }));
  }

  if (surfaceId === "choices") {
    return Object.freeze(detail.map((item) => Object.freeze({
      id: positiveInteger(item?.id, "choice option id"),
      text: boundedText(item?.text, MAX_NAME, true, "choice option text"),
      maxAnswers: optionalNonNegativeInteger(item?.maxanswers, "choice maxanswers"),
      displayLayout: optionalBoolean(item?.displaylayout),
    })));
  }

  throw new MoodleWave2ActivityError("Unsupported Wave-2 structure surface", "unsupported_wave2_surface");
}

function normalizeConfiguration(surfaceId, raw) {
  if (surfaceId === "h5p_activities") {
    return Object.freeze({
      trackingEnabled: optionalBoolean(raw.enabletracking),
      gradeMethod: optionalNonNegativeInteger(raw.grademethod, "H5P grade method"),
      maxGrade: optionalNonNegativeInteger(raw.grade, "H5P max grade"),
      displayOptions: optionalNonNegativeInteger(raw.displayoptions, "H5P display options"),
      contentHash: boundedText(raw.contenthash, 80, false, "H5P content hash"),
    });
  }
  if (surfaceId === "scorm_packages") {
    return Object.freeze({
      version: boundedText(raw.version, 100, false, "SCORM version"),
      maxAttempts: optionalNonNegativeInteger(raw.maxattempt, "SCORM max attempts"),
      maxGrade: optionalNonNegativeInteger(raw.maxgrade, "SCORM max grade"),
      gradeMethod: optionalNonNegativeInteger(raw.grademethod, "SCORM grade method"),
    });
  }
  if (surfaceId === "feedback_forms") {
    return Object.freeze({
      anonymous: normalizeFeedbackAnonymous(raw.anonymous),
      multipleSubmit: optionalBoolean(raw.multiple_submit),
    });
  }
  if (surfaceId === "databases") {
    return Object.freeze({
      requiredEntries: optionalNonNegativeInteger(raw.requiredentries, "database required entries"),
      requiredEntriesToView: optionalNonNegativeInteger(raw.requiredentriestoview, "database required entries to view"),
    });
  }
  if (surfaceId === "choices") {
    return Object.freeze({
      allowUpdate: optionalBoolean(raw.allowupdate),
      allowMultiple: optionalBoolean(raw.allowmultiple),
      limitAnswers: optionalBoolean(raw.limitanswers),
    });
  }
  return Object.freeze({});
}

function completeResult({ observedUnix, courseIds, surfaceId, spec, items }) {
  return {
    complete: true,
    cursor: {
      observed_unix: observedUnix,
      course_ids: [...courseIds],
      source_scope: "active_courses",
      surface_id: surfaceId,
      moodle_functions: [...spec.moodleFunctions],
      semantics: "complete_visible_wave2_activity_inventory_with_per_activity_structure_coverage",
    },
    items,
  };
}

function requireProviderArray(provider, key, label) {
  if (!provider || typeof provider !== "object" || Array.isArray(provider) || !Array.isArray(provider[key])) {
    throw new MoodleWave2ActivityError(`${label} response is malformed`, "invalid_wave2_provider_shape");
  }
  return provider[key];
}

function validateInventoryWarnings(warnings, label) {
  if (warnings === undefined || warnings === null) return;
  if (!Array.isArray(warnings)) throw new MoodleWave2ActivityError(`${label} warnings are malformed`, "invalid_wave2_warnings");
  if (warnings.length > 0) {
    throw new MoodleWave2ActivityError(
      `${label} contains provider warnings; authoritative inventory completeness is not proven`,
      "wave2_provider_warning",
    );
  }
}

function notApplicableStructure() {
  return Object.freeze({
    status: "not_applicable",
    items: Object.freeze([]),
    warningCodes: Object.freeze([]),
    authoritativeStructure: true,
  });
}

function normalizeCourse(course) {
  return Object.freeze({
    id: positiveInteger(course?.id, "course id"),
    name: boundedText(course?.name ?? course?.fullName ?? course?.displayName ?? course?.shortName ?? "", MAX_NAME, false, "course name") ?? "",
  });
}

function textFact(value) {
  if (value === undefined || value === null || value === "") return Object.freeze({ preview: null, hash: null });
  if (typeof value !== "string") throw new MoodleWave2ActivityError("Wave-2 text field is malformed", "invalid_wave2_item");
  const normalized = plainText(value);
  if (!normalized) return Object.freeze({ preview: null, hash: null });
  return Object.freeze({ preview: normalized.slice(0, MAX_TEXT_PREVIEW), hash: sha256(normalized) });
}

function firstNonBlank(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return null;
}

function plainText(value) {
  return value
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function boundedText(value, maxLength, required, field) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new MoodleWave2ActivityError(`Moodle ${field} is required`, "invalid_wave2_item");
    return null;
  }
  if (typeof value !== "string") throw new MoodleWave2ActivityError(`Moodle ${field} must be text`, "invalid_wave2_item");
  const normalized = value.normalize("NFKC").replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > maxLength) {
    throw new MoodleWave2ActivityError(`Moodle ${field} is empty or too large`, "invalid_wave2_item");
  }
  return normalized;
}

function positiveInteger(value, field) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) throw new MoodleWave2ActivityError(`Moodle ${field} must be a positive integer`, "invalid_wave2_item");
  return number;
}

function optionalPositiveInteger(value, field) {
  if (value === undefined || value === null || value === "" || Number(value) === 0) return null;
  return positiveInteger(value, field);
}

function optionalNonNegativeInteger(value, field) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new MoodleWave2ActivityError(`Moodle ${field} must be a non-negative integer`, "invalid_wave2_item");
  }
  return number;
}

function optionalBoolean(value) {
  if (value === undefined || value === null || value === "") return null;
  if (value === true || value === 1 || value === "1") return true;
  if (value === false || value === 0 || value === "0") return false;
  return null;
}

function normalizeFeedbackAnonymous(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  if (number === 1) return true;
  if (number === 2) return false;
  throw new MoodleWave2ActivityError("Moodle feedback anonymous flag is invalid", "invalid_wave2_item");
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => run()));
  return results;
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const nested of Object.values(value)) deepFreeze(nested);
  return value;
}
