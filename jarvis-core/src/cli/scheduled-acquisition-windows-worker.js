import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { assertAcq2bOfflineBoundary } from "../academic/scheduled-acquisition-windows-task.js";

export const ACQ2B_WORKER_VERSION = "scheduled-acquisition-windows-worker-v1";
const REPLAY = "a".repeat(64);
const DURABLE = "b".repeat(64);
const UNIT = "calendar:grouped";
const MAX_HOLD_MS = 90_000;
export const ACQ2B_STANDALONE_RECEIPT_LIMIT = 16;
const RECEIPT_NAME = /^receipt-(acq2b-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/;
const ACTIVE_NAME = /^active-acq2b-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
const LIFECYCLE_MUTEX = ".lifecycle-guard";

export async function runAcq2bSyntheticWorker({
  argv = process.argv.slice(2),
  env = process.env,
  dependencies = null,
} = {}) {
  assertAcq2bOfflineBoundary(env);
  const args = parseWorkerArguments(argv);
  const root = args.fixtureRoot;
  const runId = "acq2b-" + randomUUID();
  const releaseLifecycle = await beginSyntheticLifecycle(root, runId);
  try {
  // CI-only synthetic hold may exercise teardown while even a no-op worker
  // is registered as live. Ordinary scheduled due/executor hold is unchanged.
  if (args.mode === "fresh" && args.holdMs > 0) {
    await new Promise(resolve => setTimeout(resolve, args.holdMs));
  }
  const journalPath = path.join(root, "scheduler-journal.json");
  const now = Math.floor(Date.now() / 1000);
  const epoch = randomUUID();
  const deps = dependencies || await loadAcq2a();

  const descriptor = deps.scheduledAcquisitionUnitDescriptor(UNIT);
  const grant = deps.createScheduledAcquisitionGrant({
    installationId: "acq2b.synthetic.local",
    databaseIdentity: "acq2b.disposable.synthetic",
    accounts: {
      moodle: "synthetic.moodle",
      calendar: "synthetic.calendar",
      gmail: "gmail.000000000000000000000000",
    },
    admittedUnits: [UNIT],
    allowedOperationIds: [descriptor.operationId],
    allowedQueryIds: [descriptor.queryId],
    allowedDependencyIds: [...descriptor.dependencies],
    codeIdentity: "acq2b.synthetic.code.v1",
    configIdentity: "acq2b.synthetic.config.v1",
    policyIdentity: deps.SCHEDULED_ACQUISITION_POLICY_VERSION,
    refreshMode: "on_nonfresh",
    activeFromUnix: 1_600_000_000,
    expiresAtUnix: 4_000_000_000,
    paused: args.mode === "paused",
    revoked: false,
    unitBudgets: {
      [UNIT]: { attemptLimit: 100, httpAttemptLimit: 1, oauthAttemptLimit: 1, runtimeMsLimit: 100_000 },
    },
    rollingBudget: {
      windowSeconds: 86_400,
      attemptLimit: 100,
      httpAttemptLimit: 100,
      oauthAttemptLimit: 100,
      runtimeMsLimit: 10_000_000,
    },
    journalPolicy: { maxBytes: 1_048_576, maxRuns: 128, maxNoopReceipts: 32 },
  });

  if (!fs.existsSync(journalPath)) {
    try {
      deps.initializeScheduledAcquisitionReconciliationJournal({
        journalPath, grant, nowUnix: now - 1, runtimeEpoch: epoch,
      });
    } catch (e) {
      // Concurrent first-wake initialization must fail closed, never overwrite.
      if (!fs.existsSync(journalPath)) throw e;
    }
  }

  const plan = {
    version: "current-academic-acquisition-plan-v1",
    plan: {
      version: "supervised-academic-acquisition-plan-v1",
      sourceOrder: ["moodle", "calendar", "gmail"],
      sources: [
        { source: "moodle", decision: "skip", sourceKeys: [], scopes: [] },
        {
          source: "calendar",
          decision: args.mode === "fresh" || args.mode === "paused" ? "skip" : "refresh",
          sourceKeys: args.mode === "fresh" || args.mode === "paused" ? [] : ["registry", "occurrences"],
          scopes: args.mode === "fresh" || args.mode === "paused" ? [] : ["calendar_registry", "calendar_occurrences"],
        },
        { source: "gmail", decision: "skip", sourceKeys: [], scopes: [] },
      ],
    },
    initialReplayDigest: REPLAY,
    initialDurableFingerprint: DURABLE,
    evidence: { evaluatedAtUnix: now, syntheticFixture: true, providerContentUsedAsAuthority: false },
  };
  const initialStateBinding = { replayDigest: REPLAY, durableFingerprint: DURABLE };
  const reconciled = deps.reconcileScheduledAcquisitionTick({
    journalPath,
    candidatePlan: plan,
    grant,
    schedulerRunId: runId,
    runtimeIdentity: "acq2b.synthetic.runtime",
    runtimeEpoch: epoch,
    installationId: grant.installationId,
    databaseIdentity: grant.databaseIdentity,
    accounts: grant.accounts,
    codeIdentity: grant.codeIdentity,
    configIdentity: grant.configIdentity,
    policyIdentity: grant.policyIdentity,
    initialStateBinding,
    worldStateSafety: {
      version: "scheduled-acquisition-world-state-safety-v1",
      integrityOk: true,
      replayMatched: true,
      replayDigest: REPLAY,
      durableFingerprint: DURABLE,
      ownerPresent: false,
      publicationPresent: false,
      writeLeasePresent: false,
      recoveryRequired: false,
    },
    wallNowUnix: now,
    monotonicNowMs: performance.now(),
    priorLiveness: null,
    globalStop: false,
    wake: { kind: "scheduled", missedTickCount: args.missedTickCount },
  });

  let execution = null;
  if (reconciled.status === "admitted") {
    execution = await deps.runScheduledAcquisitionOneCycle({
      reconciliation: reconciled,
      grant,
      journalPath,
      runtimeIdentity: "acq2b.synthetic.runtime",
      installationId: grant.installationId,
      databaseIdentity: grant.databaseIdentity,
      accounts: grant.accounts,
      initialStateBinding,
      policyIdentity: grant.policyIdentity,
      wallNowUnix: now,
      monotonicNowMs: performance.now(),
      executeSyntheticCycle: async (contract) => {
        if (args.holdMs > 0) await new Promise(resolve => setTimeout(resolve, args.holdMs));
        const finalStateBinding = {
          replayDigest: createHash("sha256").update("replay:" + runId).digest("hex"),
          durableFingerprint: createHash("sha256").update("durable:" + runId).digest("hex"),
        };
        return {
          status: "completed",
          failureCategory: null,
          finalStateBinding,
          successorProof: deps.verifyScheduledAcquisitionSyntheticSuccessor({
            executionContract: contract,
            suppliedFinalStateBinding: finalStateBinding,
            observedFinalStateBinding: finalStateBinding,
          }),
          retryNotBeforeUnix: null,
          artifactRefs: [],
          providerCalls: 0,
          oauthCalls: 0,
          providerWriteAttempted: false,
          externalWriteAttempted: false,
          modelExecutionAttempted: false,
          notificationAttempted: false,
          semanticEmailAttempted: false,
        };
      },
    });
  }
  const receipt = Object.freeze({
    version: ACQ2B_WORKER_VERSION,
    runId,
    mode: args.mode,
    status: execution?.status || reconciled.status,
    schedulerStatus: reconciled.status,
    executorCalls: execution?.executorCalls || 0,
    missedTickCountObserved: args.missedTickCount,
    missedRunsReplayed: 0,
    providerCalls: 0,
    oauthCalls: 0,
    productionWorldStateMutated: false,
    notificationAuthorized: false,
    modelAuthorized: false,
    semanticGmailAuthorized: false,
  });
  await withLifecycleMutex(root, () => writeBoundedSyntheticReceipt(root, receipt));
  return receipt;
  } finally {
    await releaseLifecycle();
  }
}


// ACQ-2B only: short filesystem mutex protects the active-worker registry.
// Unlike the ACQ-2A scheduler lease, this registry covers even no-op and
// manual loser invocations. Teardown holds the mutex until task removal and
// validated artifact cleanup finish; a worker cannot enter during teardown.
async function withLifecycleMutex(root, operation) {
  const mutex = path.join(root, LIFECYCLE_MUTEX);
  let acquired = false;
  for (let n = 0; n < 80; n++) {
    try {
      fs.mkdirSync(mutex, { mode: 0o700 });
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") fail("acq2b_lifecycle_mutex_unavailable");
      let entry;
      try { entry = fs.lstatSync(mutex); }
      catch (cause) {
        if (cause?.code === "ENOENT") continue; // concurrent gate release
        throw cause;
      }
      if (!entry.isDirectory() || entry.isSymbolicLink()) fail("acq2b_lifecycle_mutex_invalid");
      // Hosted-Windows-only deterministic race barrier. A real waiter has
      // observed the occupied gate before the manager retires the fixture.
      signalCiMutexWaiter();
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  if (!acquired) fail("acq2b_lifecycle_mutex_ambiguous");
  try { return operation(); }
  finally { fs.rmdirSync(mutex); }
}

async function beginSyntheticLifecycle(root, runId) {
  // Never reconstruct a removed/retired synthetic installation. The fixed
  // Scheduled Task installer owns initial fixture creation. An already queued
  // worker must fail closed if Remove has atomically retired the root.
  let dir;
  try { dir = fs.lstatSync(root); }
  catch (error) {
    if (error?.code === "ENOENT") fail("acq2b_fixture_not_installed");
    throw error;
  }
  if (!dir.isDirectory() || dir.isSymbolicLink()) fail("acq2b_fixture_invalid");
  const marker = path.join(root, "active-" + runId + ".json");
  await withLifecycleMutex(root, () => {
    fs.writeFileSync(marker, JSON.stringify({
      version: "acq2b-synthetic-active-v1", runId,
    }) + "\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
  });
  return async () => withLifecycleMutex(root, () => {
    const entry = fs.lstatSync(marker);
    if (!entry.isFile() || entry.isSymbolicLink()) fail("acq2b_lifecycle_marker_invalid");
    fs.unlinkSync(marker);
  });
}

function signalCiMutexWaiter() {
  if (process.env.GITHUB_ACTIONS !== "true" ||
      process.env.RUNNER_ENVIRONMENT !== "github-hosted") return;
  const signalDir = process.env.ACQ2B_CI_MUTEX_CONTENDER_DIR;
  if (!signalDir) return;
  const target = path.resolve(signalDir);
  const base = path.resolve(os.tmpdir());
  const relative = path.relative(base, target);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)
      || !path.basename(target).startsWith("jarvis-acq2b-")) {
    fail("acq2b_ci_signal_path_invalid");
  }
  const entry = fs.lstatSync(target);
  if (!entry.isDirectory() || entry.isSymbolicLink()) fail("acq2b_ci_signal_path_invalid");
  fs.writeFileSync(path.join(target, "contender-queued"), "queued\n", {flag:"w"});
}

// Standalone receipts are disposable diagnostics, never ACQ-2A scheduler
// truth. Bound them independently; NEVER compact/remove the durable journal,
// its budget accounting, lock files, unresolved attempts or recovery state.
export function writeBoundedSyntheticReceipt(root, receipt) {
  const dir = fs.lstatSync(root);
  if (!dir.isDirectory() || dir.isSymbolicLink()) fail("acq2b_fixture_invalid");
  if (!/^acq2b-[0-9a-f-]{36}$/.test(receipt?.runId)
    || receipt.version !== ACQ2B_WORKER_VERSION) fail("acq2b_receipt_invalid");
  const candidates = [];
  for (const name of fs.readdirSync(root)) {
    const match = RECEIPT_NAME.exec(name);
    if (!match) continue;
    const file = path.join(root, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192) {
      fail("acq2b_receipt_provenance_invalid");
    }
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch { fail("acq2b_receipt_provenance_invalid"); }
    if (parsed?.version !== ACQ2B_WORKER_VERSION || parsed.runId !== match[1]
      || parsed.providerCalls !== 0 || parsed.oauthCalls !== 0
      || parsed.productionWorldStateMutated !== false) {
      fail("acq2b_receipt_provenance_invalid");
    }
    candidates.push({ file, name, mtimeMs: stat.mtimeMs });
  }
  const target = path.join(root, "receipt-" + receipt.runId + ".json");
  fs.writeFileSync(target, JSON.stringify(receipt) + "\n", {
    encoding: "utf8", flag: "wx", mode: 0o600,
  });
  candidates.push({ file: target, name: path.basename(target), mtimeMs: fs.statSync(target).mtimeMs });
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name, "en"));
  for (const candidate of candidates.slice(ACQ2B_STANDALONE_RECEIPT_LIMIT)) {
    try {
      const stat = fs.lstatSync(candidate.file);
      if (!stat.isFile() || stat.isSymbolicLink()) fail("acq2b_receipt_provenance_invalid");
      fs.unlinkSync(candidate.file);
    } catch (error) {
      // Another concurrent synthetic wake may already have compacted this
      // exact validated receipt. All other failures remain fail-closed.
      if (error?.code !== "ENOENT") throw error;
    }
  }
}

async function loadAcq2a() {
  const [grant, reconciliation, runner] = await Promise.all([
    import("../academic/scheduled-acquisition-grant.js"),
    import("../academic/scheduled-acquisition-reconciliation.js"),
    import("../academic/scheduled-acquisition-runner.js"),
  ]);
  return { ...grant, ...reconciliation, ...runner };
}

function parseWorkerArguments(argv) {
  const values = new Map();
  const allowed = new Set(["--mode", "--fixture-root", "--hold-ms", "--missed-ticks"]);
  if (!Array.isArray(argv) || argv.length % 2 !== 0 || argv.length > 8) fail("acq2b_worker_args_invalid");
  for (let i=0;i<argv.length;i+=2) {
    if (!allowed.has(argv[i]) || values.has(argv[i])) fail("acq2b_worker_args_invalid");
    values.set(argv[i], argv[i+1]);
  }
  const mode = values.get("--mode") || "fresh";
  if (!["fresh","due","paused"].includes(mode)) fail("acq2b_worker_args_invalid");
  const holdMs = parseBounded(values.get("--hold-ms") || "0",0,MAX_HOLD_MS);
  const missedTickCount = parseBounded(values.get("--missed-ticks") || "0",0,1_000_000_000);
  const fixtureRoot = values.get("--fixture-root") || path.join(os.tmpdir(),"jarvis-acq2b-default");
  if (!path.isAbsolute(fixtureRoot) || fixtureRoot.length > 4096) fail("acq2b_fixture_invalid");
  const resolved = path.resolve(fixtureRoot), base = path.resolve(os.tmpdir());
  const rel = path.relative(base, resolved);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)
    || !path.basename(resolved).startsWith("jarvis-acq2b-")) fail("acq2b_fixture_invalid");
  return Object.freeze({ mode, holdMs, missedTickCount, fixtureRoot: resolved });
}
function parseBounded(s,min,max){if(!/^(0|[1-9][0-9]{0,10})$/.test(s||""))fail("acq2b_worker_args_invalid");const n=Number(s);if(!Number.isSafeInteger(n)||n<min||n>max)fail("acq2b_worker_args_invalid");return n;}
function fail(code){const e=new Error(code);e.code=code;throw e;}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runAcq2bSyntheticWorker().then(result => {
    process.stdout.write(JSON.stringify(result)+"\n");
  }, error => {
    process.stderr.write(JSON.stringify({version:ACQ2B_WORKER_VERSION,status:"failed",errorCode: /^[a-z0-9_-]{1,80}$/.test(error?.code||"")?error.code:"acq2b_worker_failed"})+"\n");
    process.exitCode=1;
  });
}
