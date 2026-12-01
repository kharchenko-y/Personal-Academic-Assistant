import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const SOURCE_SCRIPTS = Object.freeze({
  capabilities: new URL("../cli/ingest-moodle-capabilities.js", import.meta.url),
  courses: new URL("../cli/ingest-moodle-courses.js", import.meta.url),
  assignments: new URL("../cli/ingest-moodle-assignments.js", import.meta.url),
  submissions: new URL("../cli/ingest-moodle-submission-states.js", import.meta.url),
  quizzes: new URL("../cli/ingest-moodle-quizzes.js", import.meta.url),
  activityCompletion: new URL("../cli/ingest-moodle-activity-completion.js", import.meta.url),
  announcements: new URL("../cli/ingest-moodle-announcements.js", import.meta.url),
  courseUpdates: new URL("../cli/ingest-moodle-course-updates.js", import.meta.url),
});
const INGESTION_STAT_FIELDS = Object.freeze(["inserted", "duplicates", "changed", "restored", "removed"]);

export function createMoodleShadowSourceExecutor({
  env = process.env,
  runCommand = runNodeCommand,
} = {}) {
  if (!env || typeof env !== "object") throw new TypeError("executor env is required");
  if (typeof runCommand !== "function") throw new TypeError("runCommand must be a function");

  return async ({ step, planRevision }) => {
    if (!step?.source || typeof step.source !== "string") throw new TypeError("shadow step source is required");
    const scriptUrl = SOURCE_SCRIPTS[step.source];
    if (!scriptUrl) {
      return Object.freeze({
        status: "failed",
        errorCode: "shadow_source_not_implemented",
        runId: null,
        stats: null,
      });
    }

    const result = await runCommand({
      executable: process.execPath,
      args: [fileURLToPath(scriptUrl)],
      env,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      source: step.source,
      planRevision,
    });
    return normalizeCommandResult(result, step.source);
  };
}

export class MoodleShadowExecutorError extends Error {
  constructor(message, code = "moodle_shadow_executor_error") {
    super(message);
    this.name = "MoodleShadowExecutorError";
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
    child.on("close", (code, signal) => {
      resolve({
        exitCode: Number.isInteger(code) ? code : 1,
        signal: signal || null,
        stdout,
        stderr,
        outputTooLarge: killedForSize,
      });
    });
  });
}

function normalizeCommandResult(result, source) {
  if (!result || typeof result !== "object") {
    throw new MoodleShadowExecutorError(`Source ${source} returned no command result`, "invalid_shadow_command_result");
  }
  if (result.outputTooLarge) {
    return Object.freeze({ status: "failed", errorCode: "shadow_source_output_too_large", runId: null, stats: null });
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
    return Object.freeze({ status: "failed", runId, errorCode: "shadow_source_unexpectedly_blocked", stats: null });
  }

  const errorCode = diagnostic?.error_code
    || diagnostic?.errorCode
    || ingestion?.errorCode
    || (result.signal ? "shadow_source_process_terminated" : "shadow_source_process_failed");
  return Object.freeze({ status: "failed", runId, errorCode: String(errorCode), stats: null });
}

function normalizeVerifiedStats(ingestion, source) {
  const stats = {};
  for (const field of INGESTION_STAT_FIELDS) {
    const value = ingestion[field];
    if (!Number.isInteger(value) || value < 0) {
      throw new MoodleShadowExecutorError(
        `Verified source ${source} omitted valid ingestion stat ${field}`,
        "invalid_shadow_source_stats",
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
    try {
      objects.push(JSON.parse(trimmed));
    } catch {
      // Ignore non-JSON log lines; child exit status remains authoritative.
    }
  }
  return objects;
}
