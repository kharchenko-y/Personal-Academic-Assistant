import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const SOURCE_SCRIPTS = Object.freeze({
  calendarRegistry: new URL("../cli/ingest-google-calendar-registry.js", import.meta.url),
  calendarOccurrences: new URL("../cli/ingest-google-calendar-occurrences.js", import.meta.url),
});
const STAT_FIELDS = Object.freeze(["inserted", "duplicates", "changed", "restored", "removed"]);

export function createCalendarShadowSourceExecutor({
  env = process.env,
  horizonDays = 14,
  runCommand = runNodeCommand,
} = {}) {
  if (!env || typeof env !== "object") throw new TypeError("executor env is required");
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 90) throw new RangeError("horizonDays must be between 1 and 90");
  if (typeof runCommand !== "function") throw new TypeError("runCommand must be a function");

  return async ({ step, planRevision }) => {
    if (!step?.source || typeof step.source !== "string") throw new TypeError("Calendar shadow step source is required");
    const scriptUrl = SOURCE_SCRIPTS[step.source];
    if (!scriptUrl) {
      return Object.freeze({ status: "failed", errorCode: "calendar_shadow_source_not_implemented", runId: null, stats: null });
    }
    const args = [fileURLToPath(scriptUrl)];
    if (step.source === "calendarOccurrences") args.push(String(horizonDays));
    const result = await runCommand({
      executable: process.execPath,
      args,
      env,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      source: step.source,
      planRevision,
    });
    return normalizeCommandResult(result, step.source);
  };
}

export class CalendarShadowExecutorError extends Error {
  constructor(message, code = "calendar_shadow_executor_error") {
    super(message);
    this.name = "CalendarShadowExecutorError";
    this.code = code;
  }
}

async function runNodeCommand({ executable, args, env, maxOutputBytes }) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let bytes = 0;
    let killedForSize = false;
    const append = (target, chunk) => {
      bytes += chunk.length;
      if (bytes > maxOutputBytes) {
        killedForSize = true;
        child.kill();
        return target;
      }
      return target + chunk.toString("utf8");
    };
    child.stdout.on("data", (chunk) => { stdout = append(stdout, chunk); });
    child.stderr.on("data", (chunk) => { stderr = append(stderr, chunk); });
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({
      exitCode: Number.isInteger(code) ? code : 1,
      signal: signal || null,
      stdout,
      stderr,
      outputTooLarge: killedForSize,
    }));
  });
}

function normalizeCommandResult(result, source) {
  if (!result || typeof result !== "object") {
    throw new CalendarShadowExecutorError(`Calendar source ${source} returned no command result`, "invalid_calendar_shadow_command_result");
  }
  if (result.outputTooLarge) {
    return Object.freeze({ status: "failed", errorCode: "calendar_shadow_source_output_too_large", runId: null, stats: null });
  }
  const stdoutObjects = parseJsonLines(result.stdout);
  const stderrObjects = parseJsonLines(result.stderr);
  const ingestion = [...stdoutObjects].reverse().find((item) => item && typeof item.runId === "string" && typeof item.status === "string") || null;
  const diagnostic = [...stderrObjects, ...stdoutObjects].reverse().find((item) => item && (item.error_code || item.errorCode)) || null;
  const logRun = [...stderrObjects, ...stdoutObjects].reverse().find((item) => item && (item.run_id || item.runId)) || null;
  const runId = ingestion?.runId || logRun?.run_id || logRun?.runId || null;

  if (result.exitCode === 0 && ingestion?.status === "verified") {
    return Object.freeze({
      status: "verified",
      runId: ingestion.runId,
      errorCode: null,
      stats: normalizeVerifiedStats(ingestion, source),
    });
  }
  if (result.exitCode === 0 && ingestion?.status === "blocked") {
    return Object.freeze({ status: "failed", runId, errorCode: "calendar_shadow_source_unexpectedly_blocked", stats: null });
  }
  const errorCode = diagnostic?.error_code
    || diagnostic?.errorCode
    || ingestion?.errorCode
    || (result.signal ? "calendar_shadow_source_process_terminated" : "calendar_shadow_source_process_failed");
  return Object.freeze({ status: "failed", runId, errorCode: String(errorCode), stats: null });
}

function normalizeVerifiedStats(ingestion, source) {
  const stats = {};
  for (const field of STAT_FIELDS) {
    const value = ingestion[field];
    if (!Number.isInteger(value) || value < 0) {
      throw new CalendarShadowExecutorError(
        `Verified Calendar source ${source} omitted valid ingestion stat ${field}`,
        "invalid_calendar_shadow_source_stats",
      );
    }
    stats[field] = value;
  }
  return Object.freeze(stats);
}

function parseJsonLines(value) {
  if (typeof value !== "string" || value.length === 0) return [];
  const objects = [];
  for (const line of value.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
    try { objects.push(JSON.parse(trimmed)); } catch { /* non-JSON diagnostics are ignored */ }
  }
  return objects;
}
