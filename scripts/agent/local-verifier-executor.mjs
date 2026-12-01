import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildLocalVerifierResponse,
  validateLocalVerifierRequest,
} from "./local-verifier-contract.mjs";
import { buildLocalVerifierGateEnvironment } from "./local-verifier-env.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "../..");
const worldStateGate = resolve(repoRoot, "scripts/gates/local-world-state.mjs");
const MAX_CHILD_OUTPUT = 512 * 1024;

export class LocalVerifierOperationError extends Error {
  constructor(message, code = "operation_failed") {
    super(message);
    this.name = "LocalVerifierOperationError";
    this.code = code;
  }
}

export function executeLocalVerifierRequest(input, {
  nowMs = Date.now(),
  clock = () => Date.now(),
  runWorldState = runWorldStateGate,
} = {}) {
  const request = validateLocalVerifierRequest(input, { nowMs });
  const startedAt = clock();

  try {
    let evidence;
    switch (request.operation) {
      case "verify_world_state":
        evidence = runWorldState();
        break;
      default:
        throw new LocalVerifierOperationError("Operation is not implemented.", "operation_not_implemented");
    }

    const finishedAt = clock();
    return buildLocalVerifierResponse({
      request,
      startedAt,
      finishedAt,
      status: "verified",
      evidence: freezeEvidence(evidence),
    });
  } catch (error) {
    const finishedAt = clock();
    return buildLocalVerifierResponse({
      request,
      startedAt,
      finishedAt,
      status: "failed",
      errorCode: normalizeOperationErrorCode(error),
    });
  }
}

export function runWorldStateGate({
  env = process.env,
  platform = process.platform,
  nodeExecutable = process.execPath,
  spawn = spawnSync,
} = {}) {
  if (platform !== "win32") {
    throw new LocalVerifierOperationError("World State verification is Windows-only.", "windows_required");
  }

  let childEnv;
  try {
    childEnv = buildLocalVerifierGateEnvironment(env);
  } catch (error) {
    throw new LocalVerifierOperationError(
      "Local verifier environment did not satisfy the safety contract.",
      normalizeErrorCode(error?.code ?? "operation_environment_rejected"),
    );
  }

  const child = spawn(nodeExecutable, [worldStateGate], {
    cwd: repoRoot,
    env: childEnv,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    maxBuffer: MAX_CHILD_OUTPUT,
  });

  if (child.error) {
    throw new LocalVerifierOperationError("Could not start the World State verifier.", "operation_process_failed");
  }

  if (child.status !== 0) {
    const gateCode = parseGateFailureCode(child.stderr);
    throw new LocalVerifierOperationError("World State verifier rejected the operation.", gateCode);
  }

  return parseGateSuccess(child.stdout);
}

export function normalizeWorldStateGateReport(report) {
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    throw new LocalVerifierOperationError("World State verifier evidence is malformed.", "operation_output_invalid");
  }
  if (report.status !== "verified" || report.operationMode !== "halt" || report.allowNetwork !== "false") {
    throw new LocalVerifierOperationError("World State verifier violated the safety contract.", "operation_safety_boundary_failed");
  }
  if (report.externalWriteAuthorized !== false || report.semanticMutation !== false) {
    throw new LocalVerifierOperationError("World State verifier violated the write/mutation contract.", "operation_safety_boundary_failed");
  }
  if (!Array.isArray(report.providerSecretsPresent) || report.providerSecretsPresent.length !== 0) {
    throw new LocalVerifierOperationError("World State verifier exposed provider credentials.", "operation_safety_boundary_failed");
  }
  if (report.replay?.matched !== true || report.replay?.networkUsed !== false) {
    throw new LocalVerifierOperationError("World State replay did not match safely.", "operation_replay_failed");
  }

  const database = report.database;
  const replay = report.replay;
  if (!database || typeof database !== "object" || !replay || typeof replay !== "object") {
    throw new LocalVerifierOperationError("World State evidence is incomplete.", "operation_output_invalid");
  }
  if (database.integrity !== "ok" || database.activeLocks !== 0) {
    throw new LocalVerifierOperationError("World State evidence failed integrity/lock checks.", "operation_output_invalid");
  }
  if (typeof replay.digest !== "string" || !/^[a-f0-9]{64}$/.test(replay.digest)) {
    throw new LocalVerifierOperationError("World State replay digest is invalid.", "operation_output_invalid");
  }

  return deepFreeze({
    gate: "local_world_state_verify",
    commit: boundedString(report.commit, 64, "commit"),
    platform: boundedString(report.platform, 16, "platform"),
    databaseFileName: boundedString(report.databaseFileName, 255, "databaseFileName"),
    database: {
      integrity: "ok",
      schemaVersion: safeInteger(database.schemaVersion, "schemaVersion"),
      runs: safeInteger(database.runs, "runs"),
      events: safeInteger(database.events, "events"),
      checkpoints: safeInteger(database.checkpoints, "checkpoints"),
      currentEntities: safeInteger(database.currentEntities, "currentEntities"),
      projectionScopes: safeInteger(database.projectionScopes, "projectionScopes"),
      scopeCommits: safeInteger(database.scopeCommits, "scopeCommits"),
      staleProjectionScopes: safeInteger(database.staleProjectionScopes, "staleProjectionScopes"),
      activeLocks: 0,
    },
    replay: {
      matched: true,
      digest: replay.digest,
      schemaVersion: safeInteger(replay.schemaVersion, "replay.schemaVersion"),
      networkUsed: false,
    },
    semanticMutation: false,
  });
}

function parseGateSuccess(stdout) {
  if (typeof stdout !== "string" || stdout.length > MAX_CHILD_OUTPUT) {
    throw new LocalVerifierOperationError("World State verifier output exceeded the bound.", "operation_output_invalid");
  }
  const marker = "JARVIS_LOCAL_WORLD_STATE_GATE ";
  const line = stdout.split(/\r?\n/).find((candidate) => candidate.startsWith(marker));
  if (!line) {
    throw new LocalVerifierOperationError("World State verifier did not emit bounded evidence.", "operation_output_invalid");
  }

  let parsed;
  try {
    parsed = JSON.parse(line.slice(marker.length));
  } catch {
    throw new LocalVerifierOperationError("World State verifier evidence is malformed.", "operation_output_invalid");
  }
  return normalizeWorldStateGateReport(parsed);
}

function parseGateFailureCode(stderr) {
  if (typeof stderr !== "string") return "operation_failed";
  const match = stderr.match(/JARVIS_LOCAL_WORLD_STATE_GATE_FAILED\s+([a-z0-9_]+):/i);
  if (!match) return "operation_failed";
  return normalizeErrorCode(match[1]);
}

function freezeEvidence(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new LocalVerifierOperationError("Verifier evidence must be an object.", "operation_output_invalid");
  }
  return deepFreeze(structuredClone(value));
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function safeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new LocalVerifierOperationError(`${label} is invalid.`, "operation_output_invalid");
  }
  return value;
}

function boundedString(value, maxLength, label) {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw new LocalVerifierOperationError(`${label} is invalid.`, "operation_output_invalid");
  }
  return value;
}

function normalizeOperationErrorCode(error) {
  return normalizeErrorCode(error?.code ?? "operation_failed");
}

function normalizeErrorCode(value) {
  const normalized = String(value).toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 128);
  return /^[a-z0-9_]+$/.test(normalized) && normalized.length > 0 ? normalized : "operation_failed";
}
