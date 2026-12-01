import { sha256 } from "../canonical.js";

const MAX_COURSES = 30;
const MAX_ITEMS = 1_000;
const MAX_FILES_PER_ITEM = 50;
const MAX_NAME = 500;
const MAX_TEXT_PREVIEW = 4_000;

const SURFACES = Object.freeze({
  resource_files: Object.freeze({
    kind: "resource",
    responseKey: "resources",
    method: "listResources",
    moodleFunction: "mod_resource_get_resources_by_courses",
  }),
  pages: Object.freeze({
    kind: "page",
    responseKey: "pages",
    method: "listPages",
    moodleFunction: "mod_page_get_pages_by_courses",
  }),
  urls: Object.freeze({
    kind: "url",
    responseKey: "urls",
    method: "listUrls",
    moodleFunction: "mod_url_get_urls_by_courses",
  }),
  labels: Object.freeze({
    kind: "label",
    responseKey: "labels",
    method: "listLabels",
    moodleFunction: "mod_label_get_labels_by_courses",
  }),
  books: Object.freeze({
    kind: "book",
    responseKey: "books",
    method: "listBooks",
    moodleFunction: "mod_book_get_books_by_courses",
  }),
});

export class MoodleCourseMaterialError extends Error {
  constructor(message, code = "moodle_course_material_error") {
    super(message);
    this.name = "MoodleCourseMaterialError";
    this.code = code;
  }
}

export function createMoodleCourseMaterialsAdapter({
  client,
  account,
  courses,
  surfaceId,
  now = Date.now,
}) {
  const spec = SURFACES[surfaceId];
  if (!spec) throw new MoodleCourseMaterialError("Unsupported Moodle material surface", "unsupported_course_material_surface");
  if (!client || typeof client[spec.method] !== "function") {
    throw new TypeError(`Moodle client with ${spec.method} is required`);
  }
  if (!account || typeof account !== "string") throw new TypeError("Moodle account identifier is required");
  if (!Array.isArray(courses)) throw new TypeError("Verified course projection is required");
  if (courses.length > MAX_COURSES) throw new RangeError(`Course material refresh is limited to ${MAX_COURSES} courses`);

  const normalizedCourses = courses.map(normalizeCourse);
  const courseById = new Map();
  for (const course of normalizedCourses) {
    if (courseById.has(course.id)) {
      throw new MoodleCourseMaterialError("Verified course projection contains duplicate provider ids", "duplicate_course_scope");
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

      const provider = await client[spec.method](courseIds);
      if (!provider || typeof provider !== "object" || Array.isArray(provider)) {
        throw new MoodleCourseMaterialError("Moodle material response is malformed", "invalid_course_material_provider_shape");
      }
      if (!Array.isArray(provider[spec.responseKey])) {
        throw new MoodleCourseMaterialError(
          `Moodle material response lacks ${spec.responseKey}`,
          "invalid_course_material_provider_shape",
        );
      }
      validateWarnings(provider.warnings);
      if (provider[spec.responseKey].length > MAX_ITEMS) {
        throw new MoodleCourseMaterialError(
          `Moodle material response exceeds ${MAX_ITEMS} items`,
          "course_material_scope_too_large",
        );
      }

      const byKey = new Map();
      for (const raw of provider[spec.responseKey]) {
        const item = normalizeMaterial({ raw, spec, surfaceId, courseById, account });
        const prior = byKey.get(item.entityKey);
        if (!prior) {
          byKey.set(item.entityKey, item);
          continue;
        }
        if (sha256(prior) !== sha256(item)) {
          throw new MoodleCourseMaterialError(
            `Moodle returned conflicting duplicate material identity: ${item.entityKey}`,
            "conflicting_course_material_identity",
          );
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

export function normalizeMoodleCourseMaterial({ raw, surfaceId, courses, account = "emokymai.vu.lt" }) {
  const spec = SURFACES[surfaceId];
  if (!spec) throw new MoodleCourseMaterialError("Unsupported Moodle material surface", "unsupported_course_material_surface");
  if (!Array.isArray(courses)) throw new TypeError("courses must be an array");
  const courseById = new Map(courses.map((course) => {
    const normalized = normalizeCourse(course);
    return [normalized.id, normalized];
  }));
  return normalizeMaterial({ raw, spec, surfaceId, courseById, account });
}

function normalizeMaterial({ raw, spec, surfaceId, courseById, account }) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new MoodleCourseMaterialError("Moodle material item is malformed", "invalid_course_material_item");
  }
  const id = positiveInteger(raw.id, "material id");
  const courseId = positiveInteger(raw.course, "course id");
  const course = courseById.get(courseId);
  if (!course) {
    throw new MoodleCourseMaterialError(
      `Moodle material references unexpected course ${courseId}`,
      "unexpected_course_material_course",
    );
  }
  const courseModuleId = optionalPositiveInteger(raw.coursemodule ?? raw.cmid, "course module id");
  const name = boundedText(raw.name, MAX_NAME, true, "material name");
  const intro = textFact(raw.intro);
  const content = spec.kind === "page" ? textFact(raw.content) : emptyTextFact();
  const files = normalizeFiles(raw, account);
  const modifiedUnix = optionalNonNegativeInteger(raw.timemodified, "timemodified");
  const revision = optionalNonNegativeInteger(raw.revision, "revision");

  const payload = {
    surfaceId,
    materialType: spec.kind,
    id,
    courseId,
    courseName: course.name,
    courseModuleId,
    name,
    introPreview: intro.preview,
    introHash: intro.hash,
    contentPreview: content.preview,
    contentHash: content.hash,
    modifiedUnix,
    revision,
    files,
    externalUrl: spec.kind === "url" ? safeHttpsUrl(raw.externalurl) : null,
    displayMode: optionalNonNegativeInteger(raw.display, "display"),
    bookNumbering: spec.kind === "book" ? optionalNonNegativeInteger(raw.numbering, "numbering") : null,
    bookNavigationStyle: spec.kind === "book" ? optionalNonNegativeInteger(raw.navstyle, "navstyle") : null,
    bookCustomTitles: spec.kind === "book" ? optionalNonNegativeInteger(raw.customtitles, "customtitles") : null,
  };

  return Object.freeze({
    entityType: "academic_course_material",
    entityKey: `${spec.kind}:${courseId}:${id}`,
    payload: Object.freeze(payload),
    evidence: Object.freeze({
      connector: "vu-moodle-connector",
      connectorVersion: "0.1.12",
      moodleFunction: spec.moodleFunction,
      surfaceId,
      courseId,
      materialId: id,
      courseModuleId,
    }),
  });
}

function normalizeFiles(raw, account) {
  const groups = [
    ["intro", raw.introfiles],
    ["content", raw.contentfiles],
  ];
  const files = [];
  for (const [area, values] of groups) {
    if (values === undefined || values === null) continue;
    if (!Array.isArray(values)) {
      throw new MoodleCourseMaterialError(`Moodle ${area} files are malformed`, "invalid_course_material_files");
    }
    if (files.length + values.length > MAX_FILES_PER_ITEM) {
      throw new MoodleCourseMaterialError(
        `Moodle material contains more than ${MAX_FILES_PER_ITEM} files`,
        "course_material_files_too_large",
      );
    }
    for (const value of values) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new MoodleCourseMaterialError("Moodle material file is malformed", "invalid_course_material_file");
      }
      files.push(Object.freeze({
        area,
        filename: boundedText(value.filename, MAX_NAME, true, "filename"),
        mimeType: boundedText(value.mimetype, 200, false, "mimetype"),
        bytes: optionalNonNegativeInteger(value.filesize, "filesize"),
        modifiedUnix: optionalNonNegativeInteger(value.timemodified, "file timemodified"),
        url: safeMoodleFileUrl(value.fileurl, account),
      }));
    }
  }
  return Object.freeze(files.sort((left, right) => `${left.area}:${left.filename}`.localeCompare(`${right.area}:${right.filename}`)));
}

function completeResult({ observedUnix, courseIds, surfaceId, spec, items }) {
  return {
    complete: true,
    cursor: {
      observed_unix: observedUnix,
      course_ids: [...courseIds],
      source_scope: "active_courses",
      surface_id: surfaceId,
      moodle_function: spec.moodleFunction,
      semantics: "complete_visible_instances_for_verified_active_courses",
    },
    items,
  };
}

function normalizeCourse(course) {
  const id = positiveInteger(course?.id, "course id");
  return Object.freeze({
    id,
    name: boundedText(course?.name ?? course?.fullName ?? course?.displayName ?? course?.shortName ?? "", MAX_NAME, false, "course name") ?? "",
  });
}

function validateWarnings(warnings) {
  if (warnings === undefined || warnings === null) return;
  if (!Array.isArray(warnings)) {
    throw new MoodleCourseMaterialError("Moodle material warnings are malformed", "invalid_course_material_warnings");
  }
  if (warnings.length > 0) {
    throw new MoodleCourseMaterialError(
      "Moodle material response contains provider warnings; authoritative completeness is not proven",
      "course_material_provider_warning",
    );
  }
}

function textFact(value) {
  if (value === undefined || value === null || value === "") return emptyTextFact();
  if (typeof value !== "string") {
    throw new MoodleCourseMaterialError("Moodle material text field is malformed", "invalid_course_material_text");
  }
  const normalized = plainText(value);
  if (!normalized) return emptyTextFact();
  return Object.freeze({
    preview: normalized.slice(0, MAX_TEXT_PREVIEW),
    hash: sha256(normalized),
  });
}

function emptyTextFact() {
  return Object.freeze({ preview: null, hash: null });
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
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s+/g, "\n")
    .trim();
}

function safeMoodleFileUrl(value, account) {
  if (value === undefined || value === null || value === "") return null;
  const url = parseHttpsUrl(value);
  if (!url || url.host !== account) return null;
  if (!["/webservice/pluginfile.php/", "/tokenpluginfile.php/", "/pluginfile.php/"].some((prefix) => url.pathname.startsWith(prefix))) {
    return null;
  }
  stripSensitiveUrlParts(url);
  return url.toString();
}

function safeHttpsUrl(value) {
  if (value === undefined || value === null || value === "") return null;
  const url = parseHttpsUrl(value);
  if (!url) return null;
  stripSensitiveUrlParts(url);
  return url.toString();
}

function parseHttpsUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function stripSensitiveUrlParts(url) {
  url.username = "";
  url.password = "";
  for (const key of [...url.searchParams.keys()]) {
    if (/token|wstoken|sesskey|key|auth|secret|session|code/i.test(key)) url.searchParams.delete(key);
  }
  url.hash = "";
}

function boundedText(value, maxLength, required, field) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new MoodleCourseMaterialError(`Moodle ${field} is required`, "invalid_course_material_item");
    return null;
  }
  if (typeof value !== "string") {
    throw new MoodleCourseMaterialError(`Moodle ${field} must be text`, "invalid_course_material_item");
  }
  const normalized = value.normalize("NFKC").replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > maxLength) {
    throw new MoodleCourseMaterialError(`Moodle ${field} is empty or too large`, "invalid_course_material_item");
  }
  return normalized;
}

function positiveInteger(value, field) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    throw new MoodleCourseMaterialError(`Moodle ${field} must be a positive integer`, "invalid_course_material_item");
  }
  return number;
}

function optionalPositiveInteger(value, field) {
  if (value === undefined || value === null || value === "") return null;
  return positiveInteger(value, field);
}

function optionalNonNegativeInteger(value, field) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new MoodleCourseMaterialError(`Moodle ${field} must be a non-negative integer`, "invalid_course_material_item");
  }
  return number;
}
