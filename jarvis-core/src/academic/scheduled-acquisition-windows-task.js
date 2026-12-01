import path from "node:path";
import { createHash } from "node:crypto";

export const ACQ2B_SYNTHETIC_TASK_NAME = "Jarvis ACQ2B Synthetic Lifecycle";
export const ACQ2B_WINDOWS_TASK_VERSION = "scheduled-acquisition-windows-task-v1";
export const ACQ2B_ENTRYPOINT_RELATIVE = "scripts/acq2b-windows/launch-headless.js";
export const ACQ2B_TASK_DESCRIPTION = "Jarvis ACQ2B provider-free synthetic lifecycle v1; no production acquisition";
const PATH_MAX = 4096;
const EXECUTION_SECONDS = 120;
export const ACQ2B_DAILY_START_BOUNDARY = "2020-01-01T00:00:00";
export const ACQ2B_DAILY_REPETITION_DURATION = "P1D";
const windowsRoot = /^[A-Za-z]:[\\/]/;
const allowed = new Set(["version","taskName","description","entrypoint","principal","settings","syntheticIntervalMinutes","trigger"]);

export function createScheduledAcquisitionWindowsTaskDefinition({
  repoRoot,
  userId,
  syntheticIntervalMinutes = 5,
} = {}) {
  if (process.platform === "win32") {
    if (!isWindowsAbsolute(repoRoot)) fail("acq2b_task_path_invalid");
  } else if (typeof repoRoot !== "string" || !path.isAbsolute(repoRoot)) {
    fail("acq2b_task_path_invalid");
  }
  if (typeof repoRoot !== "string" || repoRoot.length > PATH_MAX || repoRoot.includes('"')) {
    fail("acq2b_task_path_invalid");
  }
  if (typeof userId !== "string" || userId.length > 256
    || !/^[A-Za-z0-9_.\\$@-]+$/.test(userId)) fail("acq2b_principal_invalid");
  if (!Number.isInteger(syntheticIntervalMinutes)
    || syntheticIntervalMinutes < 1 || syntheticIntervalMinutes > 60) {
    fail("acq2b_interval_invalid");
  }
  const root = path.resolve(repoRoot);
  const entrypoint = path.resolve(root, ...ACQ2B_ENTRYPOINT_RELATIVE.split("/"));
  const relative = path.relative(root, entrypoint);
  if (relative.startsWith("..") || path.isAbsolute(relative)) fail("acq2b_task_path_invalid");
  return deepFreeze({
    version: ACQ2B_WINDOWS_TASK_VERSION,
    taskName: ACQ2B_SYNTHETIC_TASK_NAME,
    description: ACQ2B_TASK_DESCRIPTION,
    entrypoint,
    principal: { userId, logonType: "Interactive", runLevel: "Limited" },
    settings: {
      multipleInstances: "IgnoreNew",
      startWhenAvailable: true,
      executionTimeLimitSeconds: EXECUTION_SECONDS,
      restartCount: 0,
      wakeToRun: false,
      runOnlyIfIdle: false,
      disallowStartIfOnBatteries: false,
      stopIfGoingOnBatteries: false,
      enabled: true,
    },
    syntheticIntervalMinutes,
    trigger: {
      type: "Daily",
      startBoundary: ACQ2B_DAILY_START_BOUNDARY,
      endBoundary: null,
      daysInterval: 1,
      repetitionIntervalMinutes: syntheticIntervalMinutes,
      repetitionDuration: ACQ2B_DAILY_REPETITION_DURATION,
      stopAtDurationEnd: false,
      enabled: true,
    },
  });
}

export function verifyScheduledAcquisitionWindowsTaskDefinition(actual, expected) {
  if (!plain(actual) || !plain(expected)) fail("acq2b_task_contract_invalid");
  if (!exactKeys(actual, [...allowed]) || !exactKeys(expected, [...allowed])) {
    fail("acq2b_task_contract_invalid");
  }
  const normalized = createScheduledAcquisitionWindowsTaskDefinition({
    repoRoot: path.resolve(path.dirname(actual.entrypoint), "../.."),
    userId: actual.principal?.userId,
    syntheticIntervalMinutes: actual.syntheticIntervalMinutes,
  });
  if (JSON.stringify(actual) !== JSON.stringify(normalized)
    || JSON.stringify(actual) !== JSON.stringify(expected)
    || actual.taskName !== ACQ2B_SYNTHETIC_TASK_NAME) {
    fail("acq2b_task_identity_mismatch");
  }
  return Object.freeze({
    status: "verified",
    taskName: ACQ2B_SYNTHETIC_TASK_NAME,
    contractDigest: createHash("sha256").update(JSON.stringify(actual)).digest("hex"),
    providerAuthority: false,
    productionTaskTouched: false,
  });
}

export function assertAcq2bOfflineBoundary(env = process.env) {
  if (env.JARVIS_OPERATION_MODE !== "halt" || env.JARVIS_ALLOW_NETWORK !== "false") {
    fail("acq2b_unsafe_environment");
  }
  const forbidden = [
    "VU_MOODLE_TOKEN", "GMAIL_ACCESS_TOKEN", "GMAIL_REFRESH_TOKEN",
    "GMAIL_READONLY_REFRESH_TOKEN", "GMAIL_OAUTH_CLIENT_ID", "GMAIL_OAUTH_CLIENT_SECRET",
    "GOOGLE_GMAIL_REFRESH_TOKEN", "GOOGLE_CALENDAR_REFRESH_TOKEN",
    "JARVIS_EXTERNAL_WRITE_AUTHORIZED", "JARVIS_ALLOW_WRITES", "JARVIS_ALLOW_EXTERNAL_WRITES",
  ];
  if (forbidden.some(k => Object.hasOwn(env, k) && env[k] !== undefined)) {
    fail("acq2b_forbidden_environment");
  }
}
function isWindowsAbsolute(x) { return typeof x === "string" && windowsRoot.test(x); }
function plain(x) { return x !== null && typeof x === "object" && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype; }
function exactKeys(x, keys) { const a=Object.keys(x).sort(), b=[...keys].sort(); return a.length===b.length&&a.every((x,i)=>x===b[i]); }
function deepFreeze(x) { for (const v of Object.values(x)) if (v && typeof v==="object") deepFreeze(v); return Object.freeze(x); }
function fail(code) { const e = new Error(code); e.code=code; throw e; }
