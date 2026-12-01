import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MoodleClient } from "../../../vu-moodle-connector/src/moodle-client.js";
import { deriveUntrustedScheduledMoodlePlanBinding } from "./scheduled-acquisition-moodle-plan-binding.js";
import { createScheduledAcquisitionMoodleRequestGate, SCHEDULED_MOODLE_GATE_VERSION } from "./scheduled-acquisition-moodle-request-gate.js";
import { inspectMoodleSourceWorldBinding, buildUntrustedScheduledMoodleSourceOutcomes } from "./scheduled-acquisition-moodle-source-evidence.js";
import { createExistingAcademicSourceOperations } from "./supervised-acquisition-existing-sources.js";
import { buildSupervisedAcademicAcquisitionPlan, createSupervisedAcquisitionAuthority, runSupervisedAcademicAcquisitionCycle } from "./supervised-acquisition-cycle.js";

// The transport is ALWAYS C2A's locally simulated fetch. It is not a
// scheduled provider-execution capability or an HTTP/OAuth attestation.
export const OFFLINE_MOODLE_TRANSPORT_BRIDGE_VERSION = "acq2c-c2c-t1-offline-moodle-transport-v1";
const UNIT = "moodle:capabilities";
const FUNCTION = "core_webservice_get_site_info";
const KEYS = new Set([
  "dbPath", "candidatePlan", "reconciliation", "schedulerContext",
  "initialStateBinding", "sourceAccount", "offlineReplies", "observations",
  "nowUnix", "readNowMs", "sleep", "maxRetries", "cacheTtlMs",
  "simulationOnly",
]);
const OBSERVATIONS = ["currentGrant", "currentKillSwitch", "currentWorldState", "readClock"];
const quiet = Object.freeze({ info() {}, warn() {}, error() {} });

export class OfflineMoodleTransportBridgeError extends Error {
  constructor() {
    super("Offline Moodle transport bridge cannot prove its bounded source binding");
    this.name = "OfflineMoodleTransportBridgeError";
    this.code = "offline_moodle_transport_binding_invalid";
  }
}
const reject = () => { throw new OfflineMoodleTransportBridgeError(); };
function plain(x) {
  return x !== null && typeof x === "object" && !Array.isArray(x) &&
    Object.getPrototypeOf(x) === Object.prototype;
}
function safeOwnKeys(x, allowed) {
  return plain(x) && Reflect.ownKeys(x).every(k => typeof k === "string" &&
    allowed.has(k) && Object.hasOwn(Object.getOwnPropertyDescriptor(x, k), "value"));
}
function disposableDbPath(dbPath) {
  try {
    const root = fs.realpathSync(os.tmpdir());
    const target = fs.realpathSync(dbPath);
    return target.startsWith(root + path.sep) && fs.statSync(target).isFile();
  } catch { return false; }
}
function sameBinding(a, b) {
  return a?.replayDigest === b?.replayDigest &&
    a?.durableFingerprint === b?.durableFingerprint;
}

/**
 * A deliberately narrow OFFLINE executable seam: one admitted capabilities
 * unit, a real MoodleClient, existing ACQ-1 source operation and C2B1
 * normalization. No fetch override, live URL, caller credential, shared
 * provider counter, scheduler runner or authoritative journal writer exists.
 *
 * Observation callbacks are only synthetic test state. They MUST NOT be
 * construed as current production grant, kill-switch or World State evidence.
 */
export function createOfflineScheduledMoodleCapabilitiesBridge(input = {}) {
  if (!safeOwnKeys(input, KEYS) || input.simulationOnly !== true ||
    typeof input.dbPath !== "string" || !disposableDbPath(input.dbPath) ||
    !Array.isArray(input.offlineReplies) ||
    !plain(input.observations) ||
    Reflect.ownKeys(input.observations).length !== OBSERVATIONS.length ||
    !OBSERVATIONS.every(k => typeof Object.getOwnPropertyDescriptor(input.observations, k)?.value === "function") ||
    !Number.isSafeInteger(input.nowUnix) || input.nowUnix < 0 ||
    (input.maxRetries !== undefined && (!Number.isInteger(input.maxRetries) ||
      input.maxRetries < 0 || input.maxRetries > 4)) ||
    (input.cacheTtlMs !== undefined && (!Number.isInteger(input.cacheTtlMs) ||
      input.cacheTtlMs < 0 || input.cacheTtlMs > 300000)) ||
    (input.readNowMs !== undefined && typeof input.readNowMs !== "function") ||
    (input.sleep !== undefined && typeof input.sleep !== "function") ||
    process.env.JARVIS_OPERATION_MODE !== "halt" ||
    process.env.JARVIS_ALLOW_NETWORK !== "false") reject();

  // The starting World State is checked against the *real* disposable SQLite
  // database, not merely against the currentWorldState simulation callback.
  let planBinding;
  try {
    const actual = inspectMoodleSourceWorldBinding({ dbPath: input.dbPath });
    if (actual.ownerPresent || actual.barrierPresent ||
      !sameBinding(actual.binding, input.initialStateBinding)) reject();
    planBinding = deriveUntrustedScheduledMoodlePlanBinding({
      candidatePlan: input.candidatePlan,
      reconciliation: input.reconciliation,
      expectedRunId: input.schedulerContext?.runId,
      sourceAccount: input.sourceAccount,
      initialStateBinding: input.initialStateBinding,
    });
    if (planBinding.selectedUnitIds.length !== 1 ||
      planBinding.selectedUnitIds[0] !== UNIT ||
      planBinding.sourcePlanInputs.sourceKeys.length !== 1 ||
      planBinding.sourcePlanInputs.sourceKeys[0] !== "capabilities" ||
      planBinding.sourcePlanInputs.scopes.length !== 1 ||
      planBinding.sourcePlanInputs.scopes[0] !== "source_capabilities" ||
      planBinding.providerReadAuthorized !== false ||
      planBinding.providerWriteAuthorized !== false ||
      planBinding.trust !== "untrusted" ||
      planBinding.authoritative !== false) reject();
  } catch { reject(); }

  const cap = input.reconciliation.invocationCapability;
  const selected = cap.selectedOperations[0];
  const bounds = cap.requestBounds[UNIT];
  const ctx = input.schedulerContext;
  if (!plain(ctx) || selected?.unitId !== UNIT ||
    selected.operationId !== planBinding.selectedMoodleUnits[0].operationId ||
    cap.schedulerRunId !== ctx.runId ||
    cap.installationId !== ctx.installationId ||
    cap.databaseIdentity !== ctx.databaseIdentity ||
    cap.grantRef !== ctx.grantRef ||
    cap.runtimeEpoch !== ctx.runtimeEpoch ||
    cap.policyIdentity !== ctx.policyIdentity ||
    ctx.accounts?.moodle !== input.sourceAccount ||
    cap.candidatePlanDigest !== ctx.candidatePlanDigest ||
    cap.effectivePlanDigest !== ctx.effectivePlanDigest ||
    !Number.isInteger(bounds?.httpAttempts) ||
    bounds.httpAttempts < 1 || bounds.httpAttempts > 100 ||
    !Number.isInteger(bounds.runtimeMs) || bounds.runtimeMs < 1 ||
    cap.expiresAtUnix <= input.nowUnix ||
    !Number.isFinite(cap.monotonicIssuedMs)) reject();

  const approved = Object.freeze({
    version: SCHEDULED_MOODLE_GATE_VERSION,
    operationId: selected.operationId,
    grantRef: cap.grantRef,
    installationId: cap.installationId,
    sourceAccount: input.sourceAccount,
    runId: ctx.runId,
    planDigest: cap.effectivePlanDigest,
    worldStateDigest: input.initialStateBinding.durableFingerprint,
    runtimeEpoch: cap.runtimeEpoch,
    unitId: UNIT,
    allowedFunctions: Object.freeze([FUNCTION]),
    // A single-unit ceiling is NOT a cross-unit/global ledger.
    totalHttpLimit: bounds.httpAttempts,
    unitHttpLimit: bounds.httpAttempts,
    deadlineUnix: cap.expiresAtUnix,
    startedMonotonicMs: cap.monotonicIssuedMs,
    runtimeLimitMs: bounds.runtimeMs,
  });
  let gate, client;
  try {
    gate = createScheduledAcquisitionMoodleRequestGate({
      approved, offlineReplies: input.offlineReplies,
      ...Object.fromEntries(OBSERVATIONS.map(k => [k, input.observations[k]])),
    });
    client = new MoodleClient({
      // Reserved, synthetic origin; C2A fetchImpl NEVER delegates to network.
      baseUrl: "https://moodle.invalid",
      token: "dummy-offline-no-credential",
      fetchImpl: gate.fetchImpl,
      beforeHttpAttempt: gate.beforeHttpAttempt,
      requestOperationId: selected.operationId,
      cacheTtlMs: input.cacheTtlMs ?? 0,
      maxRetries: input.maxRetries ?? 2,
      retryBaseDelayMs: 1,
      nowImpl: input.readNowMs ?? (() => input.nowUnix * 1000),
      sleepImpl: input.sleep ?? (async () => {}),
    });
  } catch { reject(); }

  let executed = false, probed = false;
  const snapshot = () => gate.snapshot();
  return Object.freeze({
    version: OFFLINE_MOODLE_TRANSPORT_BRIDGE_VERSION,
    trust: "simulation_only",
    authoritative: false,
    planBinding,
    snapshot,
    // Explicit probe is only for testing allowed/forbidden simulated
    // functions, retry accounting and cache. It cannot certify freshness.
    async probeReadOnlyFunction(functionName, params = {}) {
      if (executed) reject();
      probed = true;
      return client.call(functionName, params);
    },
    async runCycle() {
      if (executed || probed || gate.snapshot().attemptedHttp !== 0 ||
        gate.snapshot().simulatedResponses !== 0) reject();
      executed = true;
      const sourcePlanning = Object.freeze({
        candidatePlan: input.candidatePlan, reconciliation: input.reconciliation, planBinding,
      });
      const cycle = await runSupervisedAcademicAcquisitionCycle({
        dbPath: input.dbPath, cycleId: ctx.runId,
        initialReplayDigest: input.initialStateBinding.replayDigest,
        plan: buildSupervisedAcademicAcquisitionPlan({
          moodleRefreshSources: planBinding.sourcePlanInputs.sourceKeys,
        }),
        executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
        operations: createExistingAcademicSourceOperations({
          moodle: { account: input.sourceAccount, client, logger: quiet, sourceEvidence: true },
        }),
        nowUnix: input.nowUnix, publicationMaxWaitMs: 0,
        includeMoodleSourceEvidence: true, moodleSourceAccount: input.sourceAccount,
        completionNowUnix: () => input.nowUnix + 1,
      });
      // A denial/failure can leave recovery artifacts without a trustworthy
      // source receipt. Never invent a successful outcome from that case.
      if (!cycle.moodleSourceEvidence) reject();
      let sourceOutcome;
      try {
        sourceOutcome = buildUntrustedScheduledMoodleSourceOutcomes({
          dbPath: input.dbPath, cycle, schedulerContext: ctx, sourcePlanning,
        });
      } catch { reject(); }
      if (sourceOutcome.trust !== "untrusted" ||
        sourceOutcome.authoritative !== false ||
        sourceOutcome.cycleStatus !== "recovery_required" ||
        sourceOutcome.sourceEvidence.httpAttempts !== null ||
        sourceOutcome.sourceEvidence.oauthAttempts !== null ||
        sourceOutcome.units.length !== 1 ||
        sourceOutcome.units[0].providerContact !== "unknown" ||
        sourceOutcome.units[0].publication !== "unknown" ||
        sourceOutcome.units[0].httpAttempts !== null ||
        sourceOutcome.units[0].oauthAttempts !== null ||
        sourceOutcome.units[0].finalStateBinding !== null) reject();
      // Transport counts only leave this seam as simulation_only, never as
      // provider-contact evidence or C1b-J journal consumption.
      return Object.freeze({
        version: OFFLINE_MOODLE_TRANSPORT_BRIDGE_VERSION,
        trust: "untrusted", authoritative: false,
        cycle, sourceOutcome, transportSimulation: snapshot(),
      });
    },
  });
}
