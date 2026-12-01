// SDR-1: owner-granted, supervised, read-only academic refresh.
//
// One invocation runs at most ONE canonical supervised acquisition cycle
// (runSupervisedAcademicAcquisitionCycle) over the canonical due/skip plan
// (buildCurrentAcademicAcquisitionPlan), restricted to the sources an
// owner-written local grant file admits. It is intended to be invoked by an
// owner-registered Windows task a few times per day.
//
// Safeguards, all fail-closed:
// - kill switch: <stateDir>/STOP present -> nothing runs, no World State read;
// - recovery latch: <stateDir>/RECOVERY_REQUIRED present -> nothing runs until
//   the owner removes it; the latch is set whenever a cycle ends in recovery;
// - grant: exact-shape JSON with an expiry; expired/invalid -> nothing runs;
// - single-flight: exclusive <stateDir>/run.lock; a lock held by a live
//   process blocks the run; only a lock whose writer process is gone is
//   cleared (World State ownership remains the authoritative concurrency
//   guard and independently refuses a crashed owner);
// - minimum interval between started runs;
// - no retries: one cycle per invocation, the coordinator's own retry count
//   is zero;
// - one sanitized receipt per run: decisions, statuses, bounded error codes
//   and HTTP attempt counts only. No accounts, provider content, credential
//   values, paths or replay digests.

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { sha256 } from "../canonical.js";
import { ACADEMIC_FRESHNESS_POLICY } from "../freshness.js";
import { verifyReplay } from "../replay.js";
import { inspectWorldStateAccess } from "../world-state-access-ownership.js";
import {
  buildSupervisedAcademicAcquisitionPlan,
  createSupervisedAcquisitionAuthority,
  runSupervisedAcademicAcquisitionCycle,
} from "./supervised-acquisition-cycle.js";
import { buildCurrentAcademicAcquisitionPlan } from "./supervised-acquisition-existing-sources.js";
import {
  sdr1PublicationBindingMatches,
  sdr1PublicationFailureScopes,
  sdr1PublicationSourceResults,
  sdr1PublicationSummary,
} from "./sdr1-publication.js";

export const SDR1_VERSION = "sdr1-supervised-refresh-v1";
export const SDR1_GRANT_VERSION = "sdr1-supervised-refresh-grant-v1";
export const SDR1_RECEIPT_VERSION = "sdr1-supervised-refresh-receipt-v1";
export const SDR1_GRANT_SCOPE = "academic_readonly_refresh";
export const SDR1_SOURCES = Object.freeze(["moodle", "calendar", "gmail"]);
export const SDR1_MAX_GRANT_LIFETIME_SECONDS = 31 * 86_400;
export const SDR1_MIN_RUN_INTERVAL_SECONDS = 30 * 60;
export const SDR1_RECEIPT_RETENTION = 120;
export const SDR1_ARTIFACT_RETENTION = 8;
// Whole-database copies the Calendar/Gmail promotion moves aside next to the
// World State on every publication (<db>.pre-<kind>-promotion-<unix>). Each
// holds full personal data; the newest few per kind stay as rollback points.
export const SDR1_DATABASE_ARCHIVE_RETENTION = 3;
export const SDR1_GRANT_EXPIRY_WARNING_SECONDS = 3 * 86_400;
// A lock whose content cannot be read (crash between create and write) is
// only cleared once it is clearly older than any legitimate run.
export const SDR1_STUCK_LOCK_SECONDS = 2 * 3_600;
// Another repository-controlled owner younger than this is treated as a
// legitimately running cycle; older ownership evidence is residue.
export const SDR1_FOREIGN_OWNER_GRACE_SECONDS = 45 * 60;
export const SDR1_NOT_GRANTED_ACCOUNT = "sdr1-not-granted";

export const SDR1_FILES = Object.freeze({
  killSwitch: "STOP",
  recoveryLatch: "RECOVERY_REQUIRED",
  lock: "run.lock",
  lastRun: "last-run.json",
  latestReceipt: "latest-receipt.json",
  receipts: "receipts",
  artifacts: "artifacts",
  moodleIdentity: "moodle-identity.json",
});

const GRANT_KEYS = Object.freeze(["version", "scope", "allowedSources", "issuedAt", "expiresAt"]);
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const ERROR_CODE = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const MAX_GRANT_BYTES = 4_096;
const MAX_ENV_BYTES = 65_536;
const SAFE_COUNTER_KEYS = Object.freeze([
  "providerHttpAttempts",
  "oauthHttpAttempts",
  "totalHttpAttempts",
  "providerHttpLimitReached",
  "oauthHttpLimitReached",
]);

export class Sdr1RefreshError extends Error {
  constructor(message, code = "sdr1_refresh_error", cause) {
    super(message, { cause });
    this.name = "Sdr1RefreshError";
    this.code = code;
  }
}

// ---------------------------------------------------------------- grant

export function parseSdr1Grant(text, { nowUnix } = {}) {
  requireUnix(nowUnix);
  if (typeof text !== "string" || text.length < 2 || Buffer.byteLength(text, "utf8") > MAX_GRANT_BYTES) {
    throw new Sdr1RefreshError("Refresh grant is missing or oversized", "sdr1_grant_invalid");
  }
  let value;
  try {
    value = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    throw new Sdr1RefreshError("Refresh grant is not valid JSON", "sdr1_grant_invalid");
  }
  if (!isPlainObject(value) || !hasExactKeys(value, GRANT_KEYS)
    || value.version !== SDR1_GRANT_VERSION
    || value.scope !== SDR1_GRANT_SCOPE
    || !Array.isArray(value.allowedSources)
    || value.allowedSources.length < 1
    || value.allowedSources.length > SDR1_SOURCES.length) {
    throw new Sdr1RefreshError("Refresh grant shape is not admitted", "sdr1_grant_invalid");
  }
  const unique = new Set();
  for (const source of value.allowedSources) {
    if (typeof source !== "string" || !SDR1_SOURCES.includes(source) || unique.has(source)) {
      throw new Sdr1RefreshError("Refresh grant source list is not admitted", "sdr1_grant_invalid");
    }
    unique.add(source);
  }
  const issuedAtUnix = parseIsoUtc(value.issuedAt);
  const expiresAtUnix = parseIsoUtc(value.expiresAt);
  if (issuedAtUnix === null || expiresAtUnix === null || expiresAtUnix <= issuedAtUnix
    || expiresAtUnix - issuedAtUnix > SDR1_MAX_GRANT_LIFETIME_SECONDS) {
    throw new Sdr1RefreshError("Refresh grant validity window is not admitted", "sdr1_grant_invalid");
  }
  if (nowUnix < issuedAtUnix) {
    throw new Sdr1RefreshError("Refresh grant is not yet valid", "sdr1_grant_not_yet_valid");
  }
  if (nowUnix >= expiresAtUnix) {
    throw new Sdr1RefreshError("Refresh grant has expired", "sdr1_grant_expired");
  }
  return Object.freeze({
    version: SDR1_GRANT_VERSION,
    scope: SDR1_GRANT_SCOPE,
    allowedSources: Object.freeze(SDR1_SOURCES.filter((source) => unique.has(source))),
    issuedAtUnix,
    expiresAtUnix,
  });
}

// ---------------------------------------------------------------- plan

// Restricts the canonical due/skip plan to the granted sources. Only the
// canonical planner's own due evidence is used; a source that is not granted
// is always "skip" and never contacted.
export function restrictPlanToGrant(current, allowedSources) {
  if (!current || typeof current !== "object" || !current.evidence || typeof current.evidence !== "object") {
    throw new Sdr1RefreshError("Canonical plan evidence is unavailable", "sdr1_plan_invalid");
  }
  const allowed = new Set(allowedSources);
  const evidence = current.evidence;
  const moodleRefreshSources = allowed.has("moodle")
    ? Object.keys(ACADEMIC_FRESHNESS_POLICY.sources).filter((key) => evidence.moodle?.[key]?.due !== false)
    : [];
  return buildSupervisedAcademicAcquisitionPlan({
    moodleRefreshSources,
    calendarRegistryDue: allowed.has("calendar") && evidence.calendar?.registry?.due !== false,
    calendarOccurrencesDue: allowed.has("calendar") && evidence.calendar?.occurrences?.due !== false,
    gmailDue: allowed.has("gmail") && evidence.gmail?.due !== false,
  });
}

// ---------------------------------------------------------------- Moodle env

// Extracts only VU_MOODLE_TOKEN from a local env file. Other keys are ignored
// and never applied to the process. Diagnostics name line numbers only.
export function loadMoodleTokenFromEnvFile(filePath) {
  if (typeof filePath !== "string" || filePath.length < 1) {
    throw new Sdr1RefreshError("Moodle credential env path is required", "sdr1_moodle_env_missing");
  }
  let text;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_ENV_BYTES) throw new Error("not a bounded file");
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    throw new Sdr1RefreshError("Moodle credential env file is unavailable", "sdr1_moodle_env_unavailable");
  }
  let token = null;
  for (const rawLine of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (!match || match[1] !== "VU_MOODLE_TOKEN") continue;
    if (token !== null) {
      throw new Sdr1RefreshError("Moodle credential env file repeats the token key", "sdr1_moodle_env_invalid");
    }
    token = unquoteEnvValue(match[2]);
  }
  if (typeof token !== "string" || token.length < 8 || /\s|\0/.test(token)) {
    throw new Sdr1RefreshError("Moodle credential env file has no usable token", "sdr1_moodle_env_invalid");
  }
  return token;
}

function unquoteEnvValue(raw) {
  const value = raw.trim();
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"'))
    || (value.startsWith("'") && value.endsWith("'")))) {
    return value.slice(1, -1);
  }
  return value;
}

// ---------------------------------------------------------------- run

export async function runSdr1SupervisedRefresh({
  stateDir,
  grantPath,
  dbPath,
  resolveAccount,
  createOperations,
  nowUnix = () => Math.floor(Date.now() / 1_000),
  createRunId = () => "sdr1-" + randomUUID(),
  isProcessAlive = defaultIsProcessAlive,
  pid = process.pid,
  publicationMaxWaitMs = 5_000,
  buildPlan = buildCurrentAcademicAcquisitionPlan,
  preflights = {},
  publisher = null,
} = {}) {
  const root = requireAbsoluteDirectory(stateDir, "stateDir");
  const grantFile = requireAbsolutePath(grantPath, "grantPath");
  const databasePath = requireAbsolutePath(dbPath, "dbPath");
  if (typeof resolveAccount !== "function" || typeof createOperations !== "function"
    || typeof nowUnix !== "function" || typeof createRunId !== "function"
    || typeof isProcessAlive !== "function" || typeof buildPlan !== "function"
    || preflights === null || typeof preflights !== "object"
    || Object.values(preflights).some((check) => typeof check !== "function")
    || (publisher !== null && (typeof publisher?.begin !== "function" || typeof publisher?.complete !== "function"))) {
    throw new Sdr1RefreshError("SDR-1 run dependencies are invalid", "sdr1_invalid_configuration");
  }
  const runId = createRunId();
  if (typeof runId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(runId)) {
    throw new Sdr1RefreshError("SDR-1 run id is invalid", "sdr1_invalid_configuration");
  }
  const startedAtUnix = sampleUnix(nowUnix);
  const receipt = createReceiptBuilder({ runId, startedAtUnix });

  const finish = (fields) => {
    const completedAtUnix = safeSample(nowUnix, startedAtUnix);
    const written = receipt.finish({ ...fields, completedAtUnix });
    writeReceipt(root, written);
    return written;
  };

  // Published generation (#181): an observed recovery state is recorded under the publication lock
  // without an attempt number and without any provider access.
  const observePublicationRecovery = async () => {
    if (!publisher) return;
    const observed = await publisher.observeRecovery({ nowUnix: startedAtUnix });
    receipt.setPublication(observed);
    if (observed?.status !== "recovery_observed") receipt.addWarning(`publication_${observed?.status ?? "failed"}`);
  };

  if (fs.existsSync(path.join(root, SDR1_FILES.killSwitch))) {
    return finish({ status: "halted_kill_switch", stopReason: "kill_switch_present" });
  }
  if (fs.existsSync(path.join(root, SDR1_FILES.recoveryLatch))) {
    await observePublicationRecovery();
    return finish({ status: "blocked_recovery_required", stopReason: "recovery_latch_present" });
  }

  let grant;
  try {
    grant = parseSdr1Grant(readBoundedText(grantFile, MAX_GRANT_BYTES), { nowUnix: startedAtUnix });
  } catch (error) {
    return finish({ status: "refused_grant", stopReason: safeErrorCode(error, "sdr1_grant_invalid") });
  }
  receipt.setGrant(grant);
  if (grant.expiresAtUnix - startedAtUnix < SDR1_GRANT_EXPIRY_WARNING_SECONDS) {
    receipt.addWarning("grant_expires_soon");
  }

  const lock = acquireRunLock(root, { pid, startedAtUnix, runId, isProcessAlive });
  if (!lock.acquired) {
    return finish({ status: "skipped_busy", stopReason: lock.reason });
  }
  receipt.setStaleLockCleared(lock.staleCleared);
  if (lock.staleCleared) receipt.addWarning("stale_run_lock_cleared");
  try {
    const last = readLastRun(root);
    if (last !== null && startedAtUnix - last < SDR1_MIN_RUN_INTERVAL_SECONDS && startedAtUnix >= last) {
      return finish({ status: "skipped_min_interval", stopReason: "min_run_interval_not_elapsed" });
    }
    writeJsonAtomic(path.join(root, SDR1_FILES.lastRun), { startedAtUnix });

    // World State must exist and must not carry ownership residue BEFORE any
    // credential is read or provider contacted. Residue blocks every reader
    // (including the Academic Refresh MCP); repeatedly failing into it twice a
    // day would only hide the problem, so it latches for owner recovery.
    const preState = inspectPreRunWorldState(databasePath, startedAtUnix);
    if (preState.status === "missing") {
      return finish({ status: "stopped", stopReason: "world_state_missing" });
    }
    if (preState.status === "owned_elsewhere") {
      return finish({ status: "skipped_busy", stopReason: "world_state_owned_elsewhere" });
    }
    if (preState.status === "residue") {
      writeRecoveryLatch(root, runId, "world_state_ownership_residue");
      await observePublicationRecovery();
      return finish({ status: "recovery_required", stopReason: "world_state_ownership_residue" });
    }

    // Per-source account resolution: a source whose local credential cannot
    // be loaded is excluded (never contacted) while other granted sources
    // still refresh. Excluded sources keep their last-known state, which the
    // canonical freshness policy reports as stale/expired on its own.
    const excluded = [];
    const accounts = {};
    let current;
    let plan;
    let coveragePlan = null;

    // Published generation (#181, off unless configured). The attempt is recorded HERE: after the
    // grant, single-flight and World State checks, before any credential read, preflight or
    // provider call. If it cannot be recorded, no source is contacted. Once started, every exit
    // below closes it with an honest per-source outcome.
    let publicationAttempt = null;
    if (publisher) {
      const begun = await publisher.begin({ sources: grant.allowedSources, nowUnix: startedAtUnix });
      if (begun.status !== "started") {
        receipt.setPublication(sdr1PublicationSummary(begun));
        receipt.addWarning(`publication_${begun.status}`);
        return finish({ status: "stopped", stopReason: `publication_start_${begun.status}` });
      }
      // Defensive: the recorded set must be exactly the granted set used by every later stage.
      const recorded = [...begun.identity.boundSources].sort().join(",");
      if (recorded !== [...grant.allowedSources].sort().join(",")) {
        await publisher.complete({
          attempt: begun, outcome: "stopped",
          sources: Object.fromEntries(begun.identity.boundSources.map((source) => [source, "blocked"])),
          publishCopy: false, nowUnix: startedAtUnix,
        });
        receipt.addWarning("publication_refused");
        return finish({ status: "stopped", stopReason: "publication_source_set_mismatch" });
      }
      publicationAttempt = begun;
    }
    const publish = async ({ outcome, cycle = null, publishCopy = false, override = null }) => {
      if (!publicationAttempt) return;
      const sources = sdr1PublicationSourceResults({ plan: plan ?? null, excluded, cycle, outcome, override });
      const failureScopes = sdr1PublicationFailureScopes(coveragePlan ?? plan ?? null);
      const published = await publisher.complete({
        attempt: publicationAttempt, outcome, sources, failureScopes, publishCopy,
        nowUnix: safeSample(nowUnix, startedAtUnix),
      });
      receipt.setPublication(published);
      if (published && ["deferred", "failed", "refused"].includes(published.status)) {
        receipt.addWarning(`publication_${published.status}`);
      }
    };
    const stopPublished = async (fields, options = {}) => {
      await publish({ outcome: "stopped", ...options });
      return finish(fields);
    };

    for (const source of SDR1_SOURCES) {
      if (!grant.allowedSources.includes(source)) {
        accounts[source] = SDR1_NOT_GRANTED_ACCOUNT;
        continue;
      }
      try {
        const account = await resolveAccount(source);
        if (typeof account !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(account)) {
          throw new Sdr1RefreshError("Granted source account is unavailable", `${source}_account_unavailable`);
        }
        accounts[source] = account;
      } catch (error) {
        accounts[source] = SDR1_NOT_GRANTED_ACCOUNT;
        excluded.push({ source, phase: "credentials", reason: safeErrorCode(error, `${source}_account_unavailable`) });
      }
    }
    const usable = () => grant.allowedSources.filter((source) => !excluded.some((entry) => entry.source === source));
    if (usable().length === 0) {
      receipt.setExcluded(excluded);
      return stopPublished({ status: "stopped", stopReason: excluded[0]?.reason ?? "sdr1_account_resolution_failed" });
    }
    // The writer must run under exactly the binding the publication is authorized for.
    if (publicationAttempt && !sdr1PublicationBindingMatches(publicationAttempt.identity, accounts,
      excluded.map((entry) => entry.source))) {
      receipt.setExcluded(excluded);
      return stopPublished({ status: "stopped", stopReason: "publication_binding_mismatch" }, { override: "blocked" });
    }

    try {
      current = buildPlan({
        dbPath: databasePath,
        moodleAccount: accounts.moodle,
        calendarAccount: accounts.calendar,
        gmailAccount: accounts.gmail,
        nowUnix: startedAtUnix,
      });
      plan = restrictPlanToGrant(current, usable());
    } catch (error) {
      receipt.setExcluded(excluded);
      plan = null;
      return stopPublished({ status: "stopped", stopReason: safeErrorCode(error, "sdr1_planning_failed") });
    }
    coveragePlan = plan;
    receipt.setPlanning({ current, plan, allowedSources: grant.allowedSources, excludedSources: excluded.map((entry) => entry.source) });

    // Per-source provider preflight BEFORE World State ownership is taken.
    // The canonical coordinator turns an in-cycle Moodle failure into
    // ownership residue (recovery_required) that blocks every World State
    // reader, and stops the whole cycle at the first failing source, so a
    // broken source (expired/revoked credential) is excluded here instead.
    for (const step of plan.sources) {
      const check = preflights?.[step.source];
      if (step.decision !== "refresh" || typeof check !== "function") continue;
      try {
        await check(Object.freeze({ plan, step }));
      } catch (error) {
        excluded.push({ source: step.source, phase: "preflight", reason: safeErrorCode(error, `${step.source}_preflight_failed`) });
      }
    }
    receipt.setExcluded(excluded);
    if (excluded.some((entry) => entry.phase === "preflight")) {
      const wasRefreshing = plan.sources.some((step) => step.decision === "refresh");
      try {
        plan = restrictPlanToGrant(current, usable());
      } catch (error) {
        plan = null;
        return stopPublished({ status: "stopped", stopReason: safeErrorCode(error, "sdr1_planning_failed") });
      }
      receipt.setPlanning({ current, plan, allowedSources: grant.allowedSources, excludedSources: excluded.map((entry) => entry.source) });
      if (wasRefreshing && !plan.sources.some((step) => step.decision === "refresh")) {
        // Nothing left to do only because sources were excluded: this is a
        // failed refresh, not an "all fresh" no-op.
        return stopPublished({ status: "stopped", stopReason: excluded.find((entry) => entry.phase === "preflight").reason });
      }
    }
    if (excluded.length > 0) receipt.addWarning("source_excluded");

    let bundle = null;
    if (plan.sources.some((step) => step.decision === "refresh")) {
      try {
        bundle = await createOperations(Object.freeze({
          runId,
          plan,
          artifactRoot: ensureDirectory(path.join(root, SDR1_FILES.artifacts)),
        }));
        if (!bundle || typeof bundle !== "object" || !bundle.operations) throw new Error("invalid bundle");
      } catch (error) {
        return stopPublished({ status: "stopped", stopReason: safeErrorCode(error, "sdr1_operations_unavailable") });
      }
    }

    let result;
    try {
      result = await runSupervisedAcademicAcquisitionCycle({
        dbPath: databasePath,
        cycleId: runId,
        executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
        initialReplayDigest: current.initialReplayDigest,
        plan,
        operations: bundle?.operations ?? Object.freeze({}),
        nowUnix: startedAtUnix,
        publicationMaxWaitMs,
      });
    } catch (error) {
      await publish({ outcome: "stopped" });
      return finish({ status: "stopped", stopReason: safeErrorCode(error, "sdr1_cycle_rejected") });
    }
    receipt.setCycle(result, snapshotTelemetry(bundle));

    if (result.recoveryRequired === true || result.status === "recovery_required") {
      await publish({ outcome: "recovery_required", cycle: result });
      writeRecoveryLatch(root, runId, result.stopReason);
      return finish({ status: "recovery_required", stopReason: safeErrorCode({ code: result.stopReason }, "recovery_required") });
    }
    if (result.status === "completed" || result.status === "no_op") {
      // Independent post-run verification: the coordinator's own "completed"
      // is not taken on trust. Ownership must be fully released and replay
      // must match; otherwise latch rather than run into the residue later.
      const post = verifyPostRunWorldState(databasePath);
      receipt.setPostRun(post);
      if (!post.ok) {
        await publish({ outcome: "recovery_required", cycle: result });
        writeRecoveryLatch(root, runId, post.reason);
        return finish({ status: "recovery_required", stopReason: post.reason });
      }
      await publish({ outcome: result.status, cycle: result, publishCopy: true });
      try {
        const after = buildPlan({
          dbPath: databasePath,
          moodleAccount: accounts.moodle,
          calendarAccount: accounts.calendar,
          gmailAccount: accounts.gmail,
          nowUnix: safeSample(nowUnix, startedAtUnix),
        });
        receipt.setFreshnessAfter({ current: after, plan, allowedSources: grant.allowedSources });
      } catch {
        receipt.addWarning("freshness_after_unavailable");
      }
      pruneArtifacts(path.join(root, SDR1_FILES.artifacts));
      pruneDatabaseArchives(databasePath);
      return finish({ status: result.status, stopReason: result.stopReason ?? null });
    }
    // An ordinary stop claims ownership was released. Verify that too: a stop
    // that silently left residue would block every World State reader.
    const postStop = verifyPostRunWorldState(databasePath);
    receipt.setPostRun(postStop);
    if (!postStop.ok) {
      await publish({ outcome: "recovery_required", cycle: result });
      writeRecoveryLatch(root, runId, postStop.reason);
      return finish({ status: "recovery_required", stopReason: postStop.reason });
    }
    await publish({ outcome: "stopped", cycle: result, publishCopy: true });
    // A verified-clean ordinary stop leaves no recovery evidence to keep;
    // without pruning here, a source failing every run (e.g. Gmail) would
    // accumulate World State staging copies twice a day.
    pruneArtifacts(path.join(root, SDR1_FILES.artifacts));
    pruneDatabaseArchives(databasePath);
    return finish({ status: "stopped", stopReason: safeErrorCode({ code: result.stopReason }, "sdr1_cycle_stopped") });
  } finally {
    lock.release();
  }
}

export function sdr1ExitCode(receipt) {
  if (!receipt || typeof receipt !== "object") return 1;
  if (receipt.status === "recovery_required" || receipt.status === "blocked_recovery_required") return 3;
  // A run that skipped a granted source because its credential/preflight
  // failed still refreshed the rest, but needs owner attention.
  if (Array.isArray(receipt.excludedSources) && receipt.excludedSources.length > 0) return 2;
  if (["completed", "no_op", "halted_kill_switch", "skipped_min_interval"].includes(receipt.status)) {
    return 0;
  }
  // Only a genuinely running sibling is benign; an unreadable lock blocks every
  // future run and must surface as a failure, not a silent skip.
  if (receipt.status === "skipped_busy" && receipt.stopReason === "run_already_in_progress") return 0;
  return 2;
}

// ---------------------------------------------------------------- receipt

function createReceiptBuilder({ runId, startedAtUnix }) {
  const state = {
    grant: null,
    staleLockCleared: false,
    freshnessBefore: null,
    freshnessAfter: null,
    plan: null,
    outcomes: null,
    coordinatorStatus: null,
    coordinatorRetryCount: null,
    worldStateAdvanced: null,
    postRunCheck: null,
    telemetry: null,
    publication: null,
    warnings: [],
    excludedSources: [],
  };
  const addWarning = (code) => {
    const safe = safeErrorCode({ code }, "unknown_warning");
    if (!state.warnings.includes(safe) && state.warnings.length < 16) state.warnings.push(safe);
  };
  return Object.freeze({
    addWarning,
    setGrant(grant) {
      state.grant = Object.freeze({
        allowedSources: grant.allowedSources,
        expiresAtUtc: isoUtc(grant.expiresAtUnix),
        expiresInHours: Math.max(0, Math.floor((grant.expiresAtUnix - startedAtUnix) / 3_600)),
      });
    },
    setExcluded(list) {
      state.excludedSources = (list || []).map((entry) => Object.freeze({
        source: SDR1_SOURCES.includes(entry.source) ? entry.source : "unknown",
        phase: entry.phase === "credentials" ? "credentials" : "preflight",
        reason: safeErrorCode({ code: entry.reason }, "unknown"),
      }));
    },
    setStaleLockCleared(value) {
      state.staleLockCleared = value === true;
    },
    setPlanning({ current, plan, allowedSources, excludedSources = [] }) {
      state.freshnessBefore = summarizeFreshness(current, allowedSources, excludedSources);
      state.plan = Object.freeze(plan.sources.map((step) => Object.freeze({
        source: step.source,
        decision: step.decision,
        sourceKeys: Object.freeze([...step.sourceKeys]),
      })));
    },
    setFreshnessAfter({ current, plan, allowedSources }) {
      state.freshnessAfter = summarizeFreshness(current, allowedSources);
      // Every scope this run refreshed should now evaluate as fresh. If not,
      // the run "completed" without producing usable freshness: surface it.
      const after = state.freshnessAfter;
      const moodleStep = plan.sources[0];
      const calendarStep = plan.sources[1];
      const gmailStep = plan.sources[2];
      const notFresh = (moodleStep.decision === "refresh"
          && moodleStep.sourceKeys.some((key) => after.moodle?.[key] !== "fresh"))
        || (calendarStep.decision === "refresh"
          && (after.calendar?.registry !== "fresh" || after.calendar?.occurrences !== "fresh"))
        || (gmailStep.decision === "refresh" && after.gmail !== "fresh");
      if (notFresh) addWarning("refreshed_scope_not_fresh");
    },
    setPublication(value) {
      state.publication = value ? Object.freeze({
        status: safeErrorCode({ code: value.status }, "unknown"),
        code: value.code == null ? null : safeErrorCode({ code: value.code }, "unknown"),
        generationChanged: value.generationChanged === true,
        restrictedSources: Object.freeze((value.restrictedSources || []).filter((source) => SDR1_SOURCES.includes(source))),
        retentionSkipped: value.retentionSkipped == null ? null : safeErrorCode({ code: value.retentionSkipped }, "unknown"),
      }) : null;
    },
    setPostRun(post) {
      state.postRunCheck = Object.freeze({
        ok: post.ok === true,
        ownershipReleased: post.ownershipReleased === true,
        replayMatched: post.replayMatched === true,
      });
    },
    setCycle(result, telemetry) {
      state.coordinatorStatus = safeErrorCode({ code: result.status }, "unknown");
      state.coordinatorRetryCount = Number.isInteger(result.coordinatorRetryCount) ? result.coordinatorRetryCount : null;
      state.worldStateAdvanced = typeof result.finalReplayDigest === "string"
        && result.finalReplayDigest !== result.initialReplayDigest;
      state.outcomes = Object.freeze((result.outcomes || []).map((outcome) => Object.freeze({
        source: SDR1_SOURCES.includes(outcome.source) ? outcome.source : "unknown",
        status: safeErrorCode({ code: outcome.status }, "unknown"),
        phase: safeErrorCode({ code: outcome.phase }, "unknown"),
        errorCode: outcome.errorCode == null ? null : safeErrorCode({ code: outcome.errorCode }, "unknown"),
      })));
      state.telemetry = telemetry;
      if (telemetry && Object.values(telemetry).some((entry) => entry?.providerHttpLimitReached === true
        || entry?.oauthHttpLimitReached === true)) {
        addWarning("provider_http_limit_reached");
      }
    },
    finish({ status, stopReason, completedAtUnix }) {
      return Object.freeze({
        version: SDR1_RECEIPT_VERSION,
        runId,
        status,
        stopReason: stopReason == null ? null : safeErrorCode({ code: stopReason }, "unknown"),
        startedAtUtc: isoUtc(startedAtUnix),
        completedAtUtc: isoUtc(completedAtUnix),
        warnings: Object.freeze([...state.warnings]),
        excludedSources: Object.freeze([...state.excludedSources]),
        grant: state.grant,
        staleLockCleared: state.staleLockCleared,
        freshnessBefore: state.freshnessBefore,
        plan: state.plan,
        coordinatorStatus: state.coordinatorStatus,
        coordinatorRetryCount: state.coordinatorRetryCount,
        worldStateAdvanced: state.worldStateAdvanced,
        outcomes: state.outcomes,
        postRunCheck: state.postRunCheck,
        freshnessAfter: state.freshnessAfter,
        telemetry: state.telemetry,
        publication: state.publication,
        recoveryLatchSet: status === "recovery_required",
        providerReadAuthorized: state.grant !== null,
        providerWriteAuthorized: false,
        externalWriteAuthorized: false,
        modelExecutionPerformed: false,
        credentialValuesReturned: false,
        providerContentReturned: false,
      });
    },
  });
}

function summarizeFreshness(current, allowedSources, excludedSources = []) {
  const excludedSet = new Set(excludedSources);
  const allowed = new Set(allowedSources.filter((source) => !excludedSet.has(source)));
  const ev = current?.evidence ?? {};
  return Object.freeze({
    moodle: allowed.has("moodle")
      ? Object.freeze(Object.fromEntries(Object.keys(ACADEMIC_FRESHNESS_POLICY.sources)
        .map((key) => [key, safeState(ev.moodle?.[key]?.state)])))
      : (excludedSet.has("moodle") ? "excluded" : "not_granted"),
    calendar: allowed.has("calendar")
      ? Object.freeze({
        registry: safeState(ev.calendar?.registry?.state),
        occurrences: safeState(ev.calendar?.occurrences?.state),
      })
      : (excludedSet.has("calendar") ? "excluded" : "not_granted"),
    gmail: allowed.has("gmail") ? safeState(ev.gmail?.state) : (excludedSet.has("gmail") ? "excluded" : "not_granted"),
  });
}

function snapshotTelemetry(bundle) {
  if (!bundle || typeof bundle.snapshotTelemetry !== "function") return null;
  try {
    const raw = bundle.snapshotTelemetry();
    const out = {};
    for (const source of SDR1_SOURCES) {
      const entry = raw?.[source];
      if (!entry || typeof entry !== "object") continue;
      const clean = {};
      for (const key of SAFE_COUNTER_KEYS) {
        const value = entry[key];
        if ((Number.isSafeInteger(value) && value >= 0) || typeof value === "boolean") clean[key] = value;
      }
      out[source] = Object.freeze(clean);
    }
    return Object.freeze(out);
  } catch {
    return null;
  }
}

function writeReceipt(root, receipt) {
  const receiptsDir = ensureDirectory(path.join(root, SDR1_FILES.receipts));
  const stamp = receipt.startedAtUtc.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  writeJsonAtomic(path.join(receiptsDir, `${stamp}-${receipt.runId}.json`), receipt);
  writeJsonAtomic(path.join(root, SDR1_FILES.latestReceipt), receipt);
  pruneByName(receiptsDir, /^\d{8}T\d{6}Z-[A-Za-z0-9._-]+\.json$/, SDR1_RECEIPT_RETENTION, (target) => fs.rmSync(target, { force: true }));
}

function writeRecoveryLatch(root, runId, stopReason) {
  writeJsonAtomic(path.join(root, SDR1_FILES.recoveryLatch), {
    version: SDR1_VERSION,
    runId,
    stopReason: safeErrorCode({ code: stopReason }, "recovery_required"),
    note: "Automatic refresh is paused. Inspect World State recovery, then delete this file to resume.",
  });
}

// Only artifact directories created by SDR-1 cycles are pruned, newest kept.
// Called only after a clean completion; recovery evidence is never pruned.
function pruneArtifacts(artifactRoot) {
  if (!fs.existsSync(artifactRoot)) return;
  pruneByName(
    artifactRoot,
    /^(?:calendar|gmail)-sdr1-[A-Za-z0-9._-]+$/,
    SDR1_ARTIFACT_RETENTION,
    (target) => fs.rmSync(target, { recursive: true, force: true }),
    { directories: true },
  );
}

// Only after a verified-clean run (ownership released, replay matched): keep
// the newest SDR1_DATABASE_ARCHIVE_RETENTION promotion archives per kind,
// ordered by the unix suffix in the name. Exact-name files of THIS database
// only; anything else (failed candidates, other databases, directories) is
// never touched. Best-effort: a failed prune never fails the run.
export function pruneDatabaseArchives(databasePath, keep = SDR1_DATABASE_ARCHIVE_RETENTION) {
  const dir = path.dirname(databasePath);
  const base = path.basename(databasePath);
  let names;
  try {
    names = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
  } catch {
    return [];
  }
  const removed = [];
  for (const kind of ["calendar", "gmail"]) {
    const prefix = `${base}.pre-${kind}-promotion-`;
    const archives = names
      .filter((name) => name.startsWith(prefix) && /^[0-9]{9,11}$/.test(name.slice(prefix.length)))
      .map((name) => ({ name, unix: Number(name.slice(prefix.length)) }))
      .sort((a, b) => b.unix - a.unix);
    for (const archive of archives.slice(keep)) {
      try {
        fs.rmSync(path.join(dir, archive.name));
        removed.push(archive.name);
      } catch {
        // Best-effort retention.
      }
    }
  }
  return removed;
}

function pruneByName(dir, pattern, keep, remove, { directories = false } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => (directories ? entry.isDirectory() : entry.isFile()) && pattern.test(entry.name))
      .map((entry) => {
        const target = path.join(dir, entry.name);
        return { target, mtimeMs: fs.statSync(target).mtimeMs, name: entry.name };
      });
  } catch {
    return;
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  for (const entry of entries.slice(keep)) {
    try {
      remove(entry.target);
    } catch {
      // Retention is best-effort; a failed prune never fails the run.
    }
  }
}

// ---------------------------------------------------------------- World State checks

export function inspectPreRunWorldState(databasePath, nowUnix) {
  try {
    if (!fs.statSync(databasePath).isFile()) return { status: "missing" };
  } catch {
    return { status: "missing" };
  }
  let access;
  try {
    access = inspectWorldStateAccess(databasePath);
  } catch {
    // Malformed ownership evidence is residue, never "probably fine".
    return { status: "residue" };
  }
  if (access.owner === null && access.publication === null) return { status: "clear" };
  if (access.owner !== null && access.publication === null
    && Number.isSafeInteger(access.owner.acquiredAtUnix)
    && nowUnix >= access.owner.acquiredAtUnix
    && nowUnix - access.owner.acquiredAtUnix < SDR1_FOREIGN_OWNER_GRACE_SECONDS) {
    return { status: "owned_elsewhere" };
  }
  return { status: "residue" };
}

export function verifyPostRunWorldState(databasePath) {
  let ownershipReleased = false;
  try {
    const access = inspectWorldStateAccess(databasePath);
    ownershipReleased = access.owner === null && access.publication === null;
  } catch {
    ownershipReleased = false;
  }
  if (!ownershipReleased) {
    return { ok: false, reason: "post_run_ownership_not_released", ownershipReleased, replayMatched: false };
  }
  let replayMatched = false;
  try {
    replayMatched = verifyReplay(databasePath).matched === true;
  } catch {
    replayMatched = false;
  }
  if (!replayMatched) {
    return { ok: false, reason: "post_run_replay_mismatch", ownershipReleased, replayMatched };
  }
  return { ok: true, reason: null, ownershipReleased, replayMatched };
}

// ---------------------------------------------------------------- Moodle preflight

// Read-only wsfunctions each Moodle freshness source needs (see adapters).
export const SDR1_MOODLE_REQUIRED_FUNCTIONS = Object.freeze({
  capabilities: Object.freeze(["core_webservice_get_site_info"]),
  courses: Object.freeze(["core_enrol_get_users_courses"]),
  assignments: Object.freeze(["mod_assign_get_assignments"]),
  submissions: Object.freeze(["mod_assign_get_submission_status"]),
  quizzes: Object.freeze(["mod_quiz_get_quizzes_by_courses"]),
  activityCompletion: Object.freeze(["core_completion_get_activities_completion_status"]),
  announcements: Object.freeze(["mod_forum_get_forums_by_courses", "mod_forum_get_forum_discussions"]),
  courseUpdates: Object.freeze(["core_course_get_updates_since"]),
});

const MOODLE_CREDENTIAL_ERRORS = new Set([
  "invalidtoken", "accessexception", "authentication_required",
]);

// Builds the pre-ownership Moodle check. One read-only site-info call:
// - the credential is accepted;
// - it belongs to the expected site host;
// - every wsfunction the due Moodle sources need is still enabled (a missing
//   function would otherwise fail mid-cycle and leave ownership residue);
// - the Moodle user is the same one this state directory was pinned to on
//   its first successful preflight (a token for another account must never
//   mix data into this World State). Only a salted hash is stored.
export function createMoodlePreflight({ getSiteInfo, expectedHost, stateDir } = {}) {
  if (typeof getSiteInfo !== "function" || typeof expectedHost !== "string" || expectedHost.length < 1) {
    throw new Sdr1RefreshError("Moodle preflight configuration is invalid", "sdr1_invalid_configuration");
  }
  const root = requireAbsoluteDirectory(stateDir, "stateDir");
  return async ({ plan }) => {
    const moodleStep = plan?.sources?.[0];
    if (!moodleStep || moodleStep.decision !== "refresh") return;
    let site;
    try {
      site = await getSiteInfo();
    } catch (error) {
      const code = typeof error?.code === "string" ? error.code : "";
      if (MOODLE_CREDENTIAL_ERRORS.has(code)) {
        throw new Sdr1RefreshError("Moodle rejected the credential", "moodle_credential_invalid");
      }
      throw new Sdr1RefreshError("Moodle preflight failed", code && ERROR_CODE.test("moodle_preflight_" + code)
        ? ("moodle_preflight_" + code).slice(0, 80)
        : "moodle_preflight_failed");
    }
    if (!isPlainObjectLike(site) || !Number.isSafeInteger(site.userid) || site.userid <= 0) {
      throw new Sdr1RefreshError("Moodle preflight returned no user identity", "moodle_credential_invalid");
    }
    let host = null;
    try {
      host = new URL(String(site.siteurl)).host.toLowerCase();
    } catch {
      host = null;
    }
    if (host !== expectedHost.toLowerCase()) {
      throw new Sdr1RefreshError("Moodle credential belongs to another site", "moodle_site_mismatch");
    }
    if (!Array.isArray(site.functions)) {
      throw new Sdr1RefreshError("Moodle function inventory is unavailable", "moodle_function_inventory_unavailable");
    }
    const available = new Set(site.functions
      .map((entry) => (typeof entry?.name === "string" ? entry.name : null))
      .filter(Boolean));
    for (const key of moodleStep.sourceKeys) {
      for (const name of SDR1_MOODLE_REQUIRED_FUNCTIONS[key] ?? ["__unknown_source__"]) {
        if (!available.has(name)) {
          throw new Sdr1RefreshError("A required Moodle function is not enabled", "moodle_function_unavailable");
        }
      }
    }
    const identityHash = sha256(`sdr1-moodle-identity-v1\0${host}\0${site.userid}`);
    const pinPath = path.join(root, SDR1_FILES.moodleIdentity);
    let pinned = null;
    if (fs.existsSync(pinPath)) {
      try {
        const value = JSON.parse(fs.readFileSync(pinPath, "utf8"));
        pinned = typeof value?.identityHash === "string" && /^[a-f0-9]{64}$/.test(value.identityHash)
          ? value.identityHash
          : null;
      } catch {
        pinned = null;
      }
      if (pinned === null) {
        throw new Sdr1RefreshError("Moodle identity pin is unreadable", "moodle_identity_pin_invalid");
      }
      if (pinned !== identityHash) {
        throw new Sdr1RefreshError("Moodle credential belongs to a different user", "moodle_identity_changed");
      }
      return;
    }
    writeJsonAtomic(pinPath, {
      version: "sdr1-moodle-identity-pin-v1",
      identityHash,
      note: "Hash of the Moodle site host and user id this refresh is bound to. Delete only when intentionally switching accounts.",
    });
  };
}

// ---------------------------------------------------------------- Calendar preflight

const OAUTH_CREDENTIAL_ERRORS = new Set(["authentication_required", "permission_denied", "token_refresh_failed"]);

// One OAuth access-token exchange (no Calendar API data read). A revoked or
// expired refresh grant excludes Calendar before ownership is taken, so the
// cycle does not stop at Calendar and still reaches Gmail.
export function createCalendarPreflight({ getAccessToken } = {}) {
  if (typeof getAccessToken !== "function") {
    throw new Sdr1RefreshError("Calendar preflight configuration is invalid", "sdr1_invalid_configuration");
  }
  return async ({ step } = {}) => {
    if (step && step.decision !== "refresh") return;
    let token;
    try {
      token = await getAccessToken();
    } catch (error) {
      const code = typeof error?.code === "string" ? error.code : "";
      if (OAUTH_CREDENTIAL_ERRORS.has(code)) {
        throw new Sdr1RefreshError("Calendar credential was rejected", "calendar_credential_invalid");
      }
      throw new Sdr1RefreshError("Calendar preflight failed", code && ERROR_CODE.test("calendar_preflight_" + code)
        ? ("calendar_preflight_" + code).slice(0, 80)
        : "calendar_preflight_failed");
    }
    if (typeof token !== "string" || token.length < 8) {
      throw new Sdr1RefreshError("Calendar preflight returned no access token", "calendar_credential_invalid");
    }
  };
}

function isPlainObjectLike(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// ---------------------------------------------------------------- failure receipts

// Used by the CLI when it refuses before a run could start (bad mode, bad
// configuration, CI). Writes only into an already existing state directory.
export function writeSdr1RefusalReceipt(stateDir, { errorCode, nowUnix = Math.floor(Date.now() / 1_000) } = {}) {
  if (typeof stateDir !== "string" || !path.isAbsolute(stateDir)) return false;
  try {
    if (!fs.statSync(stateDir).isDirectory()) return false;
    const receipt = Object.freeze({
      version: SDR1_RECEIPT_VERSION,
      runId: "sdr1-refused-" + randomUUID(),
      status: "refused_preflight",
      stopReason: safeErrorCode({ code: errorCode }, "sdr1_refresh_error"),
      startedAtUtc: isoUtc(nowUnix),
      completedAtUtc: isoUtc(nowUnix),
      warnings: Object.freeze([]),
      providerReadAuthorized: false,
      providerWriteAuthorized: false,
      externalWriteAuthorized: false,
      modelExecutionPerformed: false,
      credentialValuesReturned: false,
      providerContentReturned: false,
    });
    writeReceipt(stateDir, receipt);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- lock

function acquireRunLock(root, { pid, startedAtUnix, runId, isProcessAlive }) {
  const lockPath = path.join(root, SDR1_FILES.lock);
  let staleCleared = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeSync(fd, JSON.stringify({ version: SDR1_VERSION, pid, startedAtUnix, runId }));
      } finally {
        fs.closeSync(fd);
      }
      return {
        acquired: true,
        staleCleared,
        release() {
          try {
            const held = JSON.parse(fs.readFileSync(lockPath, "utf8"));
            if (held?.runId === runId) fs.rmSync(lockPath, { force: true });
          } catch {
            // A lock that cannot be read back is left for the next run's
            // stale-lock check rather than removed blindly.
          }
        },
      };
    } catch (error) {
      if (error?.code !== "EEXIST" || attempt > 0) {
        return { acquired: false, reason: "run_lock_unavailable", release() {} };
      }
    }
    let holder = null;
    try {
      holder = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    } catch {
      holder = null;
    }
    const holderPid = Number.isSafeInteger(holder?.pid) && holder.pid > 0 ? holder.pid : null;
    // Age of the lock: its own recorded start, else the file's mtime. A lock
    // older than any legitimate run (the task is killed after 30 minutes) is
    // stale even if its PID now belongs to an unrelated process (PID reuse
    // after a crash or reboot would otherwise block every run forever).
    let lockStartedAtUnix = Number.isSafeInteger(holder?.startedAtUnix) ? holder.startedAtUnix : null;
    if (lockStartedAtUnix === null) {
      try {
        lockStartedAtUnix = Math.floor(fs.statSync(lockPath).mtimeMs / 1_000);
      } catch {
        lockStartedAtUnix = null;
      }
    }
    const expired = lockStartedAtUnix !== null && startedAtUnix - lockStartedAtUnix > SDR1_STUCK_LOCK_SECONDS;
    if (!expired) {
      if (holderPid === null) {
        return { acquired: false, reason: "run_lock_unreadable", release() {} };
      }
      let alive = true;
      try {
        alive = isProcessAlive(holderPid) !== false;
      } catch {
        alive = true;
      }
      if (alive) {
        return { acquired: false, reason: "run_already_in_progress", release() {} };
      }
    }
    fs.rmSync(lockPath, { force: true });
    staleCleared = true;
  }
  return { acquired: false, reason: "run_lock_unavailable", release() {} };
}

function defaultIsProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

// ---------------------------------------------------------------- helpers


function readLastRun(root) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(root, SDR1_FILES.lastRun), "utf8"));
    return Number.isSafeInteger(value?.startedAtUnix) ? value.startedAtUnix : null;
  } catch {
    return null;
  }
}

function readBoundedText(filePath, maxBytes) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    throw new Sdr1RefreshError("Refresh grant file is missing", "sdr1_grant_missing");
  }
  if (!stat.isFile() || stat.size > maxBytes) {
    throw new Sdr1RefreshError("Refresh grant file is not admitted", "sdr1_grant_invalid");
  }
  return fs.readFileSync(filePath, "utf8");
}

function writeJsonAtomic(target, value) {
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(temp, target);
}

function ensureDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function requireAbsolutePath(value, label) {
  if (typeof value !== "string" || !path.isAbsolute(value)) {
    throw new Sdr1RefreshError(`${label} must be an absolute path`, "sdr1_invalid_configuration");
  }
  return path.resolve(value);
}

function requireAbsoluteDirectory(value, label) {
  const resolved = requireAbsolutePath(value, label);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Sdr1RefreshError(`${label} must be an existing directory`, "sdr1_invalid_configuration");
  }
  return resolved;
}

function parseIsoUtc(value) {
  if (typeof value !== "string" || !ISO_UTC.test(value)) return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? Math.floor(millis / 1_000) : null;
}

function isoUtc(unix) {
  return Number.isSafeInteger(unix) ? new Date(unix * 1_000).toISOString() : null;
}

function sampleUnix(nowUnix) {
  const value = nowUnix();
  requireUnix(value);
  return value;
}

function safeSample(nowUnix, floor) {
  try {
    const value = nowUnix();
    return Number.isSafeInteger(value) && value >= floor ? value : floor;
  } catch {
    return floor;
  }
}

function requireUnix(value) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Sdr1RefreshError("Clock value is invalid", "sdr1_invalid_clock");
  }
}

function safeState(value) {
  return typeof value === "string" && ERROR_CODE.test(value) ? value : "unknown";
}

function safeErrorCode(error, fallback) {
  const code = error?.code;
  return typeof code === "string" && ERROR_CODE.test(code) ? code : fallback;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function hasExactKeys(value, keys) {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}
