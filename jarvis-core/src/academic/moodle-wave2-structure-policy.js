const MAX_WARNING_CODES = 16;
const MAX_WARNING_CODE = 80;

const EXPECTED_KEYS = Object.freeze({
  scorm_packages: "scoes",
  feedback_forms: "items",
  databases: "fields",
  choices: "options",
});

const EXPECTED_UNAVAILABLE_ERRORS = new Set([
  "nopermissions",
  "nopermission",
  "noaccess",
  "notavailable",
  "notopenyet",
  "expired",
  "activityiscurrentlyhidden",
]);

export class MoodleWave2StructureError extends Error {
  constructor(message, code = "moodle_wave2_structure_error") {
    super(message);
    this.name = "MoodleWave2StructureError";
    this.code = code;
  }
}

export function classifyMoodleWave2StructureResponse({ surfaceId, response }) {
  const key = EXPECTED_KEYS[surfaceId];
  if (!key) throw new MoodleWave2StructureError("Unsupported Wave-2 structure surface", "unsupported_wave2_structure_surface");
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    throw new MoodleWave2StructureError("Wave-2 detail response is malformed", "invalid_wave2_structure_response");
  }
  if (!Array.isArray(response[key])) {
    throw new MoodleWave2StructureError(`Wave-2 detail response lacks ${key}`, "invalid_wave2_structure_response");
  }

  const warnings = normalizeWarnings(response.warnings);
  if (warnings.length > 0) {
    return Object.freeze({
      status: "limited",
      items: Object.freeze([]),
      warningCodes: Object.freeze(warnings),
      authoritativeStructure: false,
    });
  }

  return Object.freeze({
    status: "verified",
    items: Object.freeze([...response[key]]),
    warningCodes: Object.freeze([]),
    authoritativeStructure: true,
  });
}

export function classifyMoodleWave2StructureError(error) {
  const code = safeCode(error?.code);
  if (!code || !EXPECTED_UNAVAILABLE_ERRORS.has(code)) return null;
  return Object.freeze({
    status: "unavailable",
    items: Object.freeze([]),
    warningCodes: Object.freeze([code]),
    authoritativeStructure: false,
  });
}

function normalizeWarnings(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new MoodleWave2StructureError("Wave-2 detail warnings are malformed", "invalid_wave2_structure_warnings");
  }
  if (value.length > MAX_WARNING_CODES) {
    throw new MoodleWave2StructureError("Wave-2 detail returned too many warnings", "wave2_structure_warning_overflow");
  }
  const codes = [];
  for (const warning of value) {
    if (!warning || typeof warning !== "object" || Array.isArray(warning)) {
      throw new MoodleWave2StructureError("Wave-2 detail warning is malformed", "invalid_wave2_structure_warning");
    }
    codes.push(safeCode(warning.warningcode) || "provider_warning");
  }
  return [...new Set(codes)].sort();
}

function safeCode(value) {
  if (value === undefined || value === null || value === "") return null;
  const normalized = String(value)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]/g, "_")
    .slice(0, MAX_WARNING_CODE);
  return normalized || null;
}
