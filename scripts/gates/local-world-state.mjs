import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { acquireWorldStateReadLease } from "../../jarvis-core/src/world-state-access-ownership.js";
import {
  buildReplayChildEnvironment,
  resolveDisposableActionsWorkspace,
} from "./local-world-state-env.mjs";

const EXPECTED_SCHEMA_VERSION = 3;
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 16;

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "../..");
const reportDir = resolve(repoRoot, ".artifacts");
const reportPath = resolve(reportDir, "local-world-state-report.json");
const replayCli = resolve(repoRoot, "jarvis-core/src/cli/replay.js");

const providerSecretNames = [
  "VU_MOODLE_TOKEN",
  "GOOGLE_CALENDAR_ACCESS_TOKEN",
  "GOOGLE_CALENDAR_REFRESH_TOKEN",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "GMAIL_ACCESS_TOKEN",
  "GMAIL_REFRESH_TOKEN",
  "GOOGLE_GMAIL_ACCESS_TOKEN",
  "GOOGLE_GMAIL_REFRESH_TOKEN",
];

const writeAuthorizationNames = [
  "JARVIS_EXTERNAL_WRITE_AUTHORIZED",
  "JARVIS_ALLOW_WRITES",
  "JARVIS_ALLOW_EXTERNAL_WRITES",
];

const report = {
  version: "jarvis-local-world-state-gate-v1",
  gate: "local_world_state_verify",
  generatedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  node: process.version,
  commit: null,
  branch: process.env.GITHUB_REF_NAME ?? null,
  runnerEnvironment: process.env.RUNNER_ENVIRONMENT ?? null,
  operationMode: process.env.JARVIS_OPERATION_MODE ?? null,
  allowNetwork: process.env.JARVIS_ALLOW_NETWORK ?? null,
  externalWriteAuthorized: false,
  providerSecretsPresent: [],
  databasePathHash: null,
  databaseFileName: null,
  database: null,
  replay: null,
  semanticMutation: null,
  status: "failed",
  errorCode: null,
};

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function git(args) {
  return execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function hasTruthyValue(value) {
  if (value === undefined || value === null) return false;
  return !["", "0", "false", "no", "off"].includes(String(value).trim().toLowerCase());
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function assertNodeVersion() {
  const [majorText, minorText] = process.versions.node.split(".");
  const major = Number.parseInt(majorText, 10);
  const minor = Number.parseInt(minorText, 10);
  if (!Number.isInteger(major) || !Number.isInteger(minor)) {
    fail("node_version_unknown", "Could not parse local Node.js version.");
  }
  if (major < MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor < MIN_NODE_MINOR)) {
    fail("node_version_too_old", `Local verifier requires Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0.`);
  }
}

function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function readSnapshot(dbPath) {
  let accessLease;
  let db;
  try {
    accessLease = acquireWorldStateReadLease(dbPath);
    db = new DatabaseSync(dbPath, { readOnly: true });
    const schemaVersion = Number(db.prepare("PRAGMA user_version").get().user_version);
    if (schemaVersion !== EXPECTED_SCHEMA_VERSION) {
      fail(
        "schema_migration_required",
        `Local World State schema is ${schemaVersion}; verifier expects ${EXPECTED_SCHEMA_VERSION}. No migration was attempted.`,
      );
    }

    const integrity = db.prepare("PRAGMA integrity_check").get().integrity_check;
    const snapshot = {
      integrity,
      schemaVersion,
      runs: Number(db.prepare("SELECT COUNT(*) AS count FROM automation_run").get().count),
      events: Number(db.prepare("SELECT COUNT(*) AS count FROM observation_event").get().count),
      checkpoints: Number(db.prepare("SELECT COUNT(*) AS count FROM source_checkpoint").get().count),
      currentEntities: Number(db.prepare("SELECT COUNT(*) AS count FROM current_entity").get().count),
      projectionScopes: Number(db.prepare("SELECT COUNT(*) AS count FROM projection_scope").get().count),
      scopeCommits: Number(db.prepare("SELECT COUNT(*) AS count FROM scope_commit").get().count),
      staleProjectionScopes: Number(db.prepare("SELECT COUNT(*) AS count FROM projection_scope WHERE status = 'stale'").get().count),
      activeLocks: Number(db.prepare("SELECT COUNT(*) AS count FROM ingestion_lock").get().count),
      latestRun: db.prepare(`
        SELECT id, trigger_name, source_type, scope, operation_mode, status, started_at, finished_at, error_code
        FROM automation_run ORDER BY started_at DESC LIMIT 1
      `).get() || null,
    };

    if (snapshot.integrity !== "ok") {
      fail("database_integrity_failed", "Local World State failed SQLite integrity_check.");
    }
    if (snapshot.activeLocks !== 0) {
      fail("active_ingestion_lock", "Local World State has an active ingestion lock; verification stopped.");
    }
    return snapshot;
  } finally {
    try { db?.close(); } finally { accessLease?.release(); }
  }
}

function publicSnapshot(snapshot) {
  return {
    integrity: snapshot.integrity,
    schemaVersion: snapshot.schemaVersion,
    runs: snapshot.runs,
    events: snapshot.events,
    checkpoints: snapshot.checkpoints,
    currentEntities: snapshot.currentEntities,
    projectionScopes: snapshot.projectionScopes,
    scopeCommits: snapshot.scopeCommits,
    staleProjectionScopes: snapshot.staleProjectionScopes,
    activeLocks: snapshot.activeLocks,
  };
}

function runReplayVerify(dbPath) {
  const env = buildReplayChildEnvironment(process.env, {
    dbPath,
    providerSecretNames,
  });

  const child = spawnSync(process.execPath, [replayCli, "verify"], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    maxBuffer: 1_000_000,
  });

  if (child.error) {
    fail("replay_process_failed", "Could not start replay verification process.");
  }
  if (child.status !== 0) {
    fail("replay_verify_failed", `Replay verification exited with code ${child.status ?? "unknown"}.`);
  }

  let parsed;
  try {
    parsed = JSON.parse(child.stdout);
  } catch {
    fail("replay_response_malformed", "Replay verification did not return bounded JSON.");
  }

  if (parsed.operationMode !== "halt" || parsed.networkUsed !== false) {
    fail("replay_safety_boundary_failed", "Replay verification did not preserve halt/network=false semantics.");
  }
  if (parsed.matched !== true) {
    fail("replay_mismatch", "Local World State replay digest does not match.");
  }
  if (typeof parsed.actualDigest !== "string" || !/^[a-f0-9]{64}$/i.test(parsed.actualDigest)) {
    fail("replay_digest_invalid", "Replay verification returned an invalid digest.");
  }

  return {
    matched: true,
    digest: parsed.actualDigest.toLowerCase(),
    schemaVersion: parsed.schemaVersion,
    networkUsed: false,
  };
}

async function writeReport() {
  await mkdir(reportDir, { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

async function main() {
  try {
    assertNodeVersion();
    report.commit = git(["rev-parse", "HEAD"]);

    if (process.platform !== "win32") {
      fail("windows_required", "Local World State gate is intentionally Windows-only in v1.");
    }
    if (process.env.GITHUB_ACTIONS === "true") {
      if (report.runnerEnvironment !== "self-hosted") {
        fail("self_hosted_runner_required", "Local World State gate may not run on a GitHub-hosted runner.");
      }
      if (report.branch !== "main") {
        fail("trusted_main_required", "Self-hosted local verification is restricted to the main branch.");
      }
    }
    if (report.operationMode !== "halt") {
      fail("unsafe_operation_mode", "Local World State gate requires JARVIS_OPERATION_MODE=halt.");
    }
    if (report.allowNetwork !== "false") {
      fail("network_not_disabled", "Local World State gate requires JARVIS_ALLOW_NETWORK=false.");
    }

    report.providerSecretsPresent = providerSecretNames.filter((name) => hasTruthyValue(process.env[name]));
    if (report.providerSecretsPresent.length > 0) {
      fail("provider_secret_present", "Provider credentials must not be exposed to the Level-2 World State verifier.");
    }

    const writeFlags = writeAuthorizationNames.filter((name) => hasTruthyValue(process.env[name]));
    if (writeFlags.length > 0) {
      report.externalWriteAuthorized = true;
      fail("external_write_authorized", "External write authorization is forbidden in the Level-2 World State verifier.");
    }

    const configuredPath = process.env.JARVIS_LOCAL_DB_PATH;
    if (!configuredPath || !isAbsolute(configuredPath)) {
      fail("local_db_path_missing", "JARVIS_LOCAL_DB_PATH must be an absolute path inherited by the self-hosted runner.");
    }
    if (!existsSync(configuredPath)) {
      fail("local_db_missing", "Configured local World State database does not exist.");
    }

    const dbPath = realpathSync(configuredPath);
    const workspace = resolveDisposableActionsWorkspace(process.env, { realpath: realpathSync });
    if (workspace && isInside(workspace, dbPath)) {
      fail("local_db_inside_runner_workspace", "Real World State database must live outside the disposable Actions workspace.");
    }

    report.databasePathHash = sha256(dbPath);
    report.databaseFileName = basename(dbPath);

    const before = readSnapshot(dbPath);
    const replay = runReplayVerify(dbPath);
    const after = readSnapshot(dbPath);

    report.semanticMutation = JSON.stringify(before) !== JSON.stringify(after);
    if (report.semanticMutation) {
      fail("world_state_mutated", "Local verification changed semantic World State state.");
    }

    report.database = publicSnapshot(after);
    report.replay = replay;
    report.status = "verified";
    await writeReport();
    console.log(`JARVIS_LOCAL_WORLD_STATE_GATE ${JSON.stringify(report)}`);
  } catch (error) {
    report.status = "failed";
    report.errorCode = error?.code ?? "local_world_state_gate_error";
    try {
      await writeReport();
    } catch {
      // Preserve the original gate error.
    }
    console.error(`JARVIS_LOCAL_WORLD_STATE_GATE_FAILED ${report.errorCode}: ${error?.message ?? String(error)}`);
    process.exitCode = 1;
  }
}

await main();
