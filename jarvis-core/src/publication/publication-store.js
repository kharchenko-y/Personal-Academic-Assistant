// Published World State generations (#181): metadata, owner operations, publisher commit,
// retention, pin cleanup and the reader's admission. Every metadata change and every admission
// happens while holding the publication lock; nothing ever selects a file by directory scan.
//
// Layout of a publication root:
//   authorization.json   owner-controlled: installation, epoch, enabled/revoked, exact binding
//   manifest.json        publisher-controlled: current generation, attempt, per-source restrictions
//   generations\gen-<unix>-<8 hex>.sqlite   immutable self-contained copies (journal_mode DELETE)
//   pins\<serverInstanceId>.<requestId>.pin   reader pins; content = the pinned generation name
//   staging\             publisher work area (candidates before the final rename)
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  computeBindingSetId,
  validatePublicationBinding,
} from "../mcp/academic-refresh-config.js";
import { ACADEMIC_FRESHNESS_POLICY } from "../freshness.js";
import { acquirePublicationLock, publicationLockName } from "./publication-lock.js";

export const PUBLICATION_AUTHORIZATION_VERSION = "jarvis-publication-authorization-v1";
export const PUBLICATION_MANIFEST_VERSION = "jarvis-publication-manifest-v4";
export const PUBLICATION_SCHEMA_VERSION = 3;
export const PUBLICATION_SOURCES = Object.freeze(["moodle", "calendar", "gmail"]);
export const PUBLICATION_LIMITS = Object.freeze({
  maxMetadataBytes: 64 * 1024,
  // One supported size: the REV6 prototype bound. A larger World State is refused before staging.
  maxGenerationBytes: 64 * 1024 * 1024,
  // Total bytes of generations + staging + the new candidate (contract: 4 x the supported size).
  maxPublicationRootBytes: 4 * 64 * 1024 * 1024,
  maxPinBytes: 64,
  maxCleanupOperationsPerHold: 64,
  maxRetentionDeleteAttemptsPerHold: 4,
  maxRetentionPinEntries: 300,
  maxRetentionGenerationEntries: 64,
  maxRootEntries: 64,
  maxTempRemovalsPerHold: 8,
  maxConfirmedPerRequest: 64,
  defaultLockWaitMs: 500,
});

/**
 * The canonical, configuration-defined scope set of every source (never taken from a copy): the
 * scopes the standard summary's freshness policy and SDR-1 actually plan. Moodle grades
 * (`active_grade_items`) are not refreshed by SDR-1 and are not part of this set; any separate
 * grade read keeps its own access/freshness contract.
 */
export const PUBLICATION_CANONICAL_SCOPES = Object.freeze({
  moodle: Object.freeze({
    sourceType: "vu_moodle",
    scopes: Object.freeze(Object.values(ACADEMIC_FRESHNESS_POLICY.sources).map((entry) => entry.scope)),
  }),
  calendar: Object.freeze({
    sourceType: "google_calendar",
    scopes: Object.freeze(["calendar_registry", "calendar_occurrences"]),
  }),
  gmail: Object.freeze({
    sourceType: "gmail",
    scopes: Object.freeze(["academic_mail_receipts"]),
  }),
});

export const PUBLICATION_RESTRICTION_REASONS = Object.freeze([
  "refresh_failed", "refresh_blocked", "refresh_unconfirmed", "publication_not_applied", "publication_reset",
  "writer_recovery_required",
]);
const RESTRICTION_REASONS = new Set(PUBLICATION_RESTRICTION_REASONS);
const OUTCOMES = new Set(["started", "completed", "no_op", "stopped", "recovery_required"]);
const PUBLICATIONS = new Set(["published", "unchanged", "not_attempted", "failed"]);
const SOURCE_RESULTS = new Set(["unknown", "verified", "failed", "blocked", "excluded_error", "not_due"]);
const GENERATION_NAME = /^gen-\d{10}-[0-9a-f]{8}\.sqlite$/;
const SERVER_INSTANCE_ID = /^[0-9a-f]{32}$/;
const REQUEST_ID = /^[1-9][0-9]{0,14}$/;
const PIN_NAME = /^([0-9a-f]{32})\.([1-9][0-9]{0,14})\.pin$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX24 = /^[0-9a-f]{24}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const TEMP_NAME = /^(?:authorization|manifest)\.json\.tmp-[0-9a-f-]{36}$/;
const SIDECARS = Object.freeze(["-journal", "-wal", "-shm"]);

export class PublicationError extends Error {
  constructor(code, { pinState = null } = {}) {
    super(code);
    this.name = "PublicationError";
    this.code = code;
    this.pinState = pinState;
  }
}

function fail(code, options) {
  throw new PublicationError(code, options);
}

const nowUnixDefault = () => Math.floor(Date.now() / 1_000);

export function publicationPaths(root) {
  return Object.freeze({
    root,
    authorization: path.join(root, "authorization.json"),
    manifest: path.join(root, "manifest.json"),
    generations: path.join(root, "generations"),
    pins: path.join(root, "pins"),
    staging: path.join(root, "staging"),
  });
}

export function isValidServerInstanceId(value) {
  return typeof value === "string" && SERVER_INSTANCE_ID.test(value);
}

export function isValidRequestId(value) {
  return typeof value === "string" && REQUEST_ID.test(value);
}

export function newServerInstanceId() {
  return randomUUID().replaceAll("-", "");
}

function pinPath(root, sid, rid) {
  if (!isValidServerInstanceId(sid) || !isValidRequestId(rid)) fail("publication_pin_identity_invalid");
  return path.join(publicationPaths(root).pins, `${sid}.${rid}.pin`);
}

/** Fault injection for crash tests only: the hosting process exits at the named point. */
function faultPoint(faults, name) {
  if (faults && faults.crashAt === name) process.exit(91);
  if (faults && faults.throwAt === name) fail("publication_fault_injected");
}

// ------------------------------------------------------------------ bounded file helpers

function readBoundedRegularFile(file, maxBytes, { missingCode, invalidCode }) {
  let fd;
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile() || st.size < 1 || st.size > maxBytes) fail(invalidCode);
    fd = fs.openSync(file, "r");
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size < 1 || fst.size > maxBytes) fail(invalidCode);
    const buffer = Buffer.alloc(fst.size);
    let offset = 0;
    while (offset < buffer.length) {
      const read = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (read === 0) fail(invalidCode);
      offset += read;
    }
    return buffer.toString("utf8");
  } catch (error) {
    if (error instanceof PublicationError) throw error;
    if (error?.code === "ENOENT") fail(missingCode);
    fail(invalidCode);
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* bounded */ }
  }
}

function readMetadataJson(file, { missingCode, invalidCode }) {
  const text = readBoundedRegularFile(file, PUBLICATION_LIMITS.maxMetadataBytes, { missingCode, invalidCode });
  try {
    return JSON.parse(text);
  } catch {
    fail(invalidCode);
  }
}

function writeJsonAtomic(file, value) {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text, "utf8") > PUBLICATION_LIMITS.maxMetadataBytes) fail("publication_metadata_too_large");
  const temp = `${file}.tmp-${randomUUID()}`;
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
}

export function sha256File(file, { deadlineAt = Infinity, now = Date.now, chunkBytes = 1 << 20 } = {}) {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  let total = 0;
  try {
    const buffer = Buffer.allocUnsafe(chunkBytes);
    for (;;) {
      if (now() >= deadlineAt) fail("request_deadline_exceeded");
      const read = fs.readSync(fd, buffer, 0, chunkBytes, null);
      if (read === 0) break;
      total += read;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return { sha256: hash.digest("hex"), bytes: total };
}

// ------------------------------------------------------------------ metadata validation

function plain(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactKeys(value, keys) {
  if (!plain(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

const unix = (value) => Number.isSafeInteger(value) && value >= 0;

export function validateAuthorization(value) {
  if (!exactKeys(value, ["version", "installationId", "epoch", "state", "binding", "bindingSetId", "changedAtUnix"])) return null;
  if (value.version !== PUBLICATION_AUTHORIZATION_VERSION || typeof value.installationId !== "string"
    || !UUID.test(value.installationId) || !Number.isSafeInteger(value.epoch) || value.epoch < 1
    || !["enabled", "revoked"].includes(value.state) || !unix(value.changedAtUnix)
    || typeof value.bindingSetId !== "string" || !HEX24.test(value.bindingSetId)) return null;
  let binding;
  try {
    binding = validatePublicationBinding(value.binding);
  } catch {
    return null;
  }
  if (computeBindingSetId(binding) !== value.bindingSetId) return null;
  return value;
}

function boundSourcesOf(binding) {
  return PUBLICATION_SOURCES.filter((source) => binding[source].mode === "bound");
}

function validRestriction(source, value) {
  if (value === null) return true;
  if (!exactKeys(value, ["reason", "sinceUnix", "scopes"])) return false;
  if (!RESTRICTION_REASONS.has(value.reason) || !unix(value.sinceUnix) || !plain(value.scopes)) return false;
  const canonical = PUBLICATION_CANONICAL_SCOPES[source].scopes;
  const keys = Object.keys(value.scopes);
  if (keys.length < 1 || keys.length > canonical.length) return false;
  return keys.every((scope) => canonical.includes(scope)
    && exactKeys(value.scopes[scope], ["afterUnix"])
    && unix(value.scopes[scope].afterUnix)
    && value.scopes[scope].afterUnix >= value.sinceUnix);
}

export function validateManifest(value, authorization) {
  if (!exactKeys(value, ["version", "installationId", "epoch", "bindingSetId", "generation", "attempt", "sourceState", "operational"])) return null;
  if (!exactKeys(value.operational, ["writerRecoveryRequiredSinceUnix"])
    || !(value.operational.writerRecoveryRequiredSinceUnix === null || unix(value.operational.writerRecoveryRequiredSinceUnix))) return null;
  if (value.version !== PUBLICATION_MANIFEST_VERSION || typeof value.installationId !== "string"
    || !UUID.test(value.installationId) || !Number.isSafeInteger(value.epoch) || value.epoch < 1
    || typeof value.bindingSetId !== "string" || !HEX24.test(value.bindingSetId)) return null;
  const generation = value.generation;
  if (generation !== null) {
    if (!exactKeys(generation, ["name", "fileSha256", "sizeBytes", "schemaVersion", "publishedAtUnix", "durableFingerprint"])) return null;
    if (typeof generation.name !== "string" || !GENERATION_NAME.test(generation.name)
      || typeof generation.fileSha256 !== "string" || !HEX64.test(generation.fileSha256)
      || !Number.isSafeInteger(generation.sizeBytes) || generation.sizeBytes < 1
      || generation.sizeBytes > PUBLICATION_LIMITS.maxGenerationBytes
      || generation.schemaVersion !== PUBLICATION_SCHEMA_VERSION || !unix(generation.publishedAtUnix)
      || typeof generation.durableFingerprint !== "string" || !HEX64.test(generation.durableFingerprint)) return null;
  }
  const bound = authorization ? boundSourcesOf(authorization.binding) : PUBLICATION_SOURCES;
  const attempt = value.attempt;
  if (attempt !== null) {
    if (!exactKeys(attempt, ["seq", "startedAtUnix", "finishedAtUnix", "outcome", "publication", "boundSources", "sources"])) return null;
    if (!Number.isSafeInteger(attempt.seq) || attempt.seq < 1 || !unix(attempt.startedAtUnix)
      || !OUTCOMES.has(attempt.outcome) || !PUBLICATIONS.has(attempt.publication)
      || !Array.isArray(attempt.boundSources) || attempt.boundSources.length > PUBLICATION_SOURCES.length
      || new Set(attempt.boundSources).size !== attempt.boundSources.length
      || !attempt.boundSources.every((source) => bound.includes(source))
      || !exactKeys(attempt.sources, attempt.boundSources)
      || !Object.values(attempt.sources).every((result) => SOURCE_RESULTS.has(result))) return null;
    if (attempt.outcome === "started") {
      if (attempt.finishedAtUnix !== null || attempt.publication !== "not_attempted") return null;
    } else if (!unix(attempt.finishedAtUnix) || attempt.finishedAtUnix < attempt.startedAtUnix) {
      return null;
    }
  }
  if (!exactKeys(value.sourceState, PUBLICATION_SOURCES)) return null;
  for (const source of PUBLICATION_SOURCES) {
    const state = value.sourceState[source];
    if (!exactKeys(state, ["restriction"]) || !validRestriction(source, state.restriction)) return null;
    if (state.restriction !== null && !bound.includes(source)) return null;
  }
  return value;
}

/**
 * Under the lock: the authorization/manifest pair, validated with exact keys and bounded sizes.
 * Throws a bounded closed-failure code.
 */
export function readPublicationPair(root, { requireEnabled = true, readerBindingSetId = null } = {}) {
  const p = publicationPaths(root);
  const authorization = validateAuthorization(readMetadataJson(p.authorization, {
    missingCode: "publication_not_enabled",
    invalidCode: "publication_metadata_invalid",
  }));
  if (!authorization) fail("publication_metadata_invalid");
  if (requireEnabled && authorization.state !== "enabled") fail("publication_revoked");
  if (readerBindingSetId !== null && readerBindingSetId !== authorization.bindingSetId) fail("publication_binding_mismatch");
  const manifest = validateManifest(readMetadataJson(p.manifest, {
    missingCode: "publication_metadata_invalid",
    invalidCode: "publication_metadata_invalid",
  }), authorization);
  if (!manifest) fail("publication_metadata_invalid");
  if (manifest.installationId !== authorization.installationId || manifest.bindingSetId !== authorization.bindingSetId) {
    fail("publication_metadata_invalid");
  }
  if (manifest.epoch !== authorization.epoch) fail("publication_epoch_mismatch");
  return { authorization, manifest };
}

/** Temps are written only under the lock, so a temp seen by a new holder belongs to a dead one. */
function removeDeadTemps(root) {
  let dir;
  try {
    dir = fs.opendirSync(root);
  } catch {
    return;
  }
  try {
    let seen = 0;
    let removed = 0;
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      seen += 1;
      if (seen > PUBLICATION_LIMITS.maxRootEntries || removed >= PUBLICATION_LIMITS.maxTempRemovalsPerHold) break;
      if (!entry.isFile() || !TEMP_NAME.test(entry.name)) continue;
      removed += 1;
      try { fs.unlinkSync(path.join(root, entry.name)); } catch { /* next holder retries */ }
    }
  } finally {
    dir.closeSync();
  }
}

// ------------------------------------------------------------------ lock

export async function withPublicationLock(root, {
  deadlineAt, waitMs = PUBLICATION_LIMITS.defaultLockWaitMs, now = Date.now, housekeeping = true,
}, fn) {
  let endpoint;
  try {
    endpoint = publicationLockName(root).endpoint;
  } catch (error) {
    fail(typeof error?.code === "string" && error.code.startsWith("publication_") ? error.code : "publication_root_invalid");
  }
  const lockDeadline = Math.min(deadlineAt, now() + Math.max(0, waitMs));
  const lock = await acquirePublicationLock(endpoint, { deadlineAt: lockDeadline, now });
  if (lock.status === "contended") fail("publication_lock_contended");
  if (lock.status !== "acquired") fail(lock.code === "publication_lock_name_invalid" ? lock.code : "publication_lock_unavailable");
  try {
    if (housekeeping) removeDeadTemps(root);
    return await fn();
  } finally {
    await lock.release();
  }
}

// ------------------------------------------------------------------ restrictions

function canonicalScopeSet(source, scopes) {
  const canonical = PUBLICATION_CANONICAL_SCOPES[source].scopes;
  if (scopes === "*") return [...canonical];
  if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every((scope) => canonical.includes(scope))) {
    fail("publication_restriction_scope_invalid");
  }
  return [...new Set(scopes)];
}

/**
 * Add or advance a restriction. The displayed `sinceUnix` keeps the earliest start; every listed
 * scope's re-verification watermark advances to `atUnix` (a new failure of the same scope moves the
 * threshold forward). Scopes are taken from the canonical configuration, never from a copy.
 */
export function addRestriction(manifest, source, reason, atUnix, scopes = "*") {
  if (!RESTRICTION_REASONS.has(reason) || !unix(atUnix)) fail("publication_restriction_invalid");
  const state = manifest.sourceState[source];
  const current = state.restriction;
  const next = current
    ? { reason, sinceUnix: Math.min(current.sinceUnix, atUnix), scopes: { ...current.scopes } }
    : { reason, sinceUnix: atUnix, scopes: {} };
  for (const scope of canonicalScopeSet(source, scopes)) {
    const previous = next.scopes[scope]?.afterUnix ?? 0;
    next.scopes[scope] = { afterUnix: Math.max(previous, atUnix) };
  }
  state.restriction = next;
}

/**
 * Lift per scope, only with evidence from the final copy: a complete verified commit of that exact
 * scope (bound account) committed strictly after the scope's watermark. Equal seconds do not prove
 * order, so they keep the restriction. A missing scope keeps it regardless of the others' age.
 */
export function liftRestrictionWithEvidence(manifest, source, evidence) {
  const restriction = manifest.sourceState[source].restriction;
  if (!restriction) return;
  const remaining = {};
  for (const [scope, watermark] of Object.entries(restriction.scopes)) {
    const verifiedAt = evidence?.[source]?.[scope]?.committedAtUnix;
    if (!(unix(verifiedAt) && verifiedAt > watermark.afterUnix)) remaining[scope] = watermark;
  }
  manifest.sourceState[source].restriction = Object.keys(remaining).length === 0
    ? null
    : { ...restriction, scopes: remaining };
}

// ------------------------------------------------------------------ owner operations

function freshManifest(authorization, nowUnix) {
  const sourceState = {};
  for (const source of PUBLICATION_SOURCES) sourceState[source] = { restriction: null };
  const manifest = {
    version: PUBLICATION_MANIFEST_VERSION,
    installationId: authorization.installationId,
    epoch: authorization.epoch,
    bindingSetId: authorization.bindingSetId,
    generation: null,
    attempt: null,
    sourceState,
    operational: { writerRecoveryRequiredSinceUnix: null },
  };
  for (const source of boundSourcesOf(authorization.binding)) addRestriction(manifest, source, "publication_reset", nowUnix, "*");
  return manifest;
}

function initRoot(root) {
  const p = publicationPaths(root);
  for (const dir of [p.generations, p.pins, p.staging]) fs.mkdirSync(dir, { recursive: true });
  return p;
}

/**
 * enable / reset: new epoch, authorization written FIRST, then the manifest of the same epoch, in
 * one lock hold. A crash between the two leaves a mismatched pair (closed failure); a repeat
 * completes a new consistent pair at a still newer epoch, never the old one.
 */
export async function ownerEnablePublication(root, {
  binding, fresh = false, nowUnix = nowUnixDefault(), faults = null, waitMs = 5_000,
} = {}) {
  let validBinding;
  try {
    validBinding = validatePublicationBinding(binding);
  } catch {
    fail("publication_binding_invalid");
  }
  try {
    publicationLockName(root); // canonical plain ASCII root (whole chain) before anything is created
  } catch (error) {
    fail(typeof error?.code === "string" && error.code.startsWith("publication_") ? error.code : "publication_root_invalid");
  }
  return withPublicationLock(root, { deadlineAt: Date.now() + waitMs, waitMs }, () => {
    const p = publicationPaths(root);
    let previous = null;
    let previousMissing = false;
    try {
      previous = validateAuthorization(readMetadataJson(p.authorization, {
        missingCode: "publication_not_enabled", invalidCode: "publication_metadata_invalid",
      }));
    } catch (error) {
      previousMissing = error?.code === "publication_not_enabled";
    }
    let installationId;
    let epoch;
    if (previous) {
      installationId = previous.installationId;
      epoch = previous.epoch + 1;
    } else if (previousMissing || fresh) {
      installationId = randomUUID();
      epoch = 1;
    } else {
      fail("authorization_invalid_full_enable_required");
    }
    initRoot(root); // working folders only after every check passed, under the lock
    return writeNewEpoch(p, { installationId, epoch, binding: validBinding, nowUnix, faults });
  });
}

/** Authorization FIRST, then the manifest of the same epoch. Called only while holding the lock. */
function writeNewEpoch(p, { installationId, epoch, binding, nowUnix, faults }) {
  const authorization = {
    version: PUBLICATION_AUTHORIZATION_VERSION,
    installationId,
    epoch,
    state: "enabled",
    binding: structuredClone(binding),
    bindingSetId: computeBindingSetId(binding),
    changedAtUnix: nowUnix,
  };
  writeJsonAtomic(p.authorization, authorization);
  faultPoint(faults, "after_authorization");
  writeJsonAtomic(p.manifest, freshManifest(authorization, nowUnix));
  return Object.freeze({ action: "enabled", state: "enabled", epoch, bindingSetId: authorization.bindingSetId, changedAtUnix: nowUnix });
}

/**
 * Reset never enables: it reads the authorization, checks `enabled` and uses the CURRENT binding
 * inside the same lock hold that writes the new epoch, so a concurrent revoke or binding change
 * can never be undone by a stale read. A pair left mismatched by an interrupted write is
 * recovered: the valid enabled authorization moves to a still newer epoch.
 */
export async function ownerResetPublication(root, { nowUnix = nowUnixDefault(), faults = null, waitMs = 5_000 } = {}) {
  return withPublicationLock(root, { deadlineAt: Date.now() + waitMs, waitMs }, () => {
    const p = publicationPaths(root);
    let authorization = null;
    try {
      authorization = validateAuthorization(readMetadataJson(p.authorization, {
        missingCode: "publication_not_enabled", invalidCode: "publication_metadata_invalid",
      }));
    } catch {
      authorization = null;
    }
    if (!authorization) fail("authorization_invalid_full_enable_required");
    if (authorization.state !== "enabled") fail("publication_revoked");
    const result = writeNewEpoch(p, {
      installationId: authorization.installationId,
      epoch: authorization.epoch + 1,
      binding: authorization.binding,
      nowUnix,
      faults,
    });
    return Object.freeze({ ...result, action: "reset" });
  });
}

export async function ownerRevokePublication(root, { nowUnix = nowUnixDefault(), holdInsideLockMs = 0, waitMs = 5_000 } = {}) {
  return withPublicationLock(root, { deadlineAt: Date.now() + waitMs, waitMs }, async () => {
    const p = publicationPaths(root);
    const authorization = validateAuthorization(readMetadataJson(p.authorization, {
      missingCode: "publication_not_enabled", invalidCode: "publication_metadata_invalid",
    }));
    if (!authorization) fail("publication_metadata_invalid");
    if (holdInsideLockMs > 0) await new Promise((resolve) => setTimeout(resolve, holdInsideLockMs));
    writeJsonAtomic(p.authorization, { ...authorization, state: "revoked", changedAtUnix: nowUnix });
    return Object.freeze({ action: "revoked", state: "revoked", epoch: authorization.epoch, bindingSetId: authorization.bindingSetId, changedAtUnix: nowUnix });
  });
}

// ------------------------------------------------------------------ publisher

/**
 * Record the start of a refresh attempt. A previous attempt that never finished becomes a
 * `refresh_unconfirmed` restriction of its bound sources: a restart never yields refresh evidence.
 */
export async function startPublicationAttempt(root, {
  boundSources: requested, onlyBound = false, requireAllBound = false, nowUnix = nowUnixDefault(), waitMs = 2_000, deadlineAt = Date.now() + waitMs,
} = {}) {
  return withPublicationLock(root, { deadlineAt, waitMs }, () => {
    const { authorization, manifest } = readPublicationPair(root);
    // An observed writer recovery blocks new attempts until the owner's confirmed reset.
    if (manifest.operational.writerRecoveryRequiredSinceUnix !== null) fail("publication_writer_recovery_required");
    const bound = boundSourcesOf(authorization.binding);
    // A publication-coupled writer may touch only bound sources: one verified set for the attempt
    // and for every writer stage. A requested source outside the binding refuses the start.
    if (requireAllBound && (!Array.isArray(requested) || requested.some((source) => !bound.includes(source)))) {
      fail("publication_grant_outside_binding");
    }
    const boundSources = onlyBound && Array.isArray(requested) ? requested.filter((source) => bound.includes(source)) : requested;
    if (!Array.isArray(boundSources) || boundSources.length === 0
      || new Set(boundSources).size !== boundSources.length
      || !boundSources.every((source) => bound.includes(source))) fail("publication_attempt_sources_invalid");
    const next = structuredClone(manifest);
    if (next.attempt && next.attempt.outcome === "started") {
      for (const source of next.attempt.boundSources) addRestriction(next, source, "refresh_unconfirmed", nowUnix, "*");
    }
    const seq = (next.attempt?.seq ?? 0) + 1;
    const ordered = PUBLICATION_SOURCES.filter((source) => boundSources.includes(source));
    next.attempt = {
      seq,
      startedAtUnix: nowUnix,
      finishedAtUnix: null,
      outcome: "started",
      publication: "not_attempted",
      boundSources: ordered,
      sources: Object.fromEntries(ordered.map((source) => [source, "unknown"])),
    };
    writeJsonAtomic(publicationPaths(root).manifest, next);
    return Object.freeze({
      installationId: authorization.installationId,
      epoch: authorization.epoch,
      bindingSetId: authorization.bindingSetId,
      seq,
      binding: authorization.binding,
      boundSources: Object.freeze([...ordered]),
    });
  });
}

function removeQuietly(file) {
  try { fs.rmSync(file, { force: true }); } catch { /* staging is retried by the next attempt */ }
}

/**
 * Commit an attempt in one lock hold: confirm the authorization and the exact attempt, rename the
 * finished candidate (if any) to its final generation name, apply restrictions, lift them only with
 * evidence from that final copy, commit the manifest, then one bounded retention pass.
 *
 * candidate: null | { stagingPath, fileSha256, sizeBytes, durableFingerprint, evidence }
 * sources:   { [boundSource]: "verified" | "failed" | "blocked" | "excluded_error" | "not_due" | "unknown" }
 */
export async function commitPublicationAttempt(root, identity, {
  outcome, sources, failureScopes = {}, candidate = null, nowUnix = nowUnixDefault(), faults = null,
  waitMs = 2_000, deadlineAt = Date.now() + waitMs, testHooks = null,
} = {}) {
  const releaseCandidate = () => {
    if (!candidate) return;
    if (fs.existsSync(candidate.stagingPath)) removeQuietly(candidate.stagingPath);
    if (candidate.reservationPath) removeQuietly(candidate.reservationPath);
  };
  if (!OUTCOMES.has(outcome) || outcome === "started") {
    releaseCandidate();
    fail("publication_attempt_outcome_invalid");
  }
  const p = publicationPaths(root);
  try {
    // Two-phase `unchanged` (revision 12): the full SHA-256 of the current final file never runs
    // under the shared lock. Phase A reads the pair in a short hold; phase B verifies the file
    // outside the lock; phase C (the commit hold) accepts `unchanged` only for exactly the same
    // installation, epoch and generation (name + SHA-256 + size) that phase B verified. Names are
    // never reused, so a generation that is still current in phase C was never deleted between.
    let verifiedCurrent = null;
    if (candidate) {
      const observed = await withPublicationLock(root, { deadlineAt, waitMs }, () => {
        const { authorization, manifest } = readPublicationPair(root);
        return { installationId: authorization.installationId, epoch: authorization.epoch, generation: manifest.generation };
      });
      if (observed.generation && observed.generation.fileSha256 === candidate.fileSha256) {
        if (testHooks?.afterUnchangedPrecheck) await testHooks.afterUnchangedPrecheck();
        try {
          // The caller's absolute deadline stays the upper bound of every phase.
          verifyPinnedGeneration(root, observed.generation, { deadlineAt: Math.min(deadlineAt, Date.now() + 10_000) });
          verifiedCurrent = observed;
        } catch {
          verifiedCurrent = null;
        }
      }
    }
    return await withPublicationLock(root, { deadlineAt, waitMs }, () => {
      const { authorization, manifest } = readPublicationPair(root);
      const attempt = manifest.attempt;
      if (!identity || authorization.epoch !== identity.epoch || authorization.installationId !== identity.installationId
        || authorization.bindingSetId !== identity.bindingSetId || !attempt || attempt.seq !== identity.seq
        || attempt.outcome !== "started") fail("attempt_finish_rejected");
      if (!plain(sources) || !exactKeys(sources, attempt.boundSources)
        || !Object.values(sources).every((result) => SOURCE_RESULTS.has(result))) fail("publication_attempt_sources_invalid");
      const next = structuredClone(manifest);
      let publication = "not_attempted";
      if (candidate) {
        // `unchanged` only for the very generation verified outside the lock (phase B), in the same
        // installation and epoch; any change in between publishes the verified candidate instead.
        const g = next.generation;
        const currentVerified = verifiedCurrent !== null && g !== null
          && verifiedCurrent.installationId === authorization.installationId
          && verifiedCurrent.epoch === authorization.epoch
          && verifiedCurrent.generation.name === g.name
          && verifiedCurrent.generation.fileSha256 === g.fileSha256
          && verifiedCurrent.generation.sizeBytes === g.sizeBytes
          && g.fileSha256 === candidate.fileSha256;
        if (currentVerified) {
          removeQuietly(candidate.stagingPath);
          publication = "unchanged";
        } else {
          const name = `gen-${String(nowUnix).padStart(10, "0")}-${randomUUID().slice(0, 8)}.sqlite`;
          fs.renameSync(candidate.stagingPath, path.join(p.generations, name));
          faultPoint(faults, "after_rename");
          next.generation = {
            name,
            fileSha256: candidate.fileSha256,
            sizeBytes: candidate.sizeBytes,
            schemaVersion: PUBLICATION_SCHEMA_VERSION,
            publishedAtUnix: nowUnix,
            durableFingerprint: candidate.durableFingerprint,
          };
          publication = "published";
        }
      }
      // New failures first (they advance watermarks), then lifts with evidence of the final copy.
      // A failure restricts the scopes it is known to cover (the planned scopes), else all of them.
      const scopesOf = (source) => (Array.isArray(failureScopes?.[source]) && failureScopes[source].length > 0
        ? failureScopes[source] : "*");
      for (const source of attempt.boundSources) {
        const result = sources[source];
        if (result === "failed" || result === "excluded_error") addRestriction(next, source, "refresh_failed", nowUnix, scopesOf(source));
        else if (result === "blocked") addRestriction(next, source, "refresh_blocked", nowUnix, scopesOf(source));
        else if (result === "verified" && publication === "not_attempted") {
          addRestriction(next, source, "publication_not_applied", nowUnix, "*");
        }
      }
      // Lifts use only the final copy's evidence, which is writer-independent (revision 10): every
      // bound source of the authorization may be lifted, including sources outside this attempt
      // (e.g. Gmail updated by its own path), except a source that failed, was blocked or was
      // excluded in this attempt. A source outside the attempt never gets a new restriction here.
      if (candidate && publication !== "not_attempted") {
        for (const source of boundSourcesOf(authorization.binding)) {
          if (["failed", "excluded_error", "blocked"].includes(sources[source])) continue;
          liftRestrictionWithEvidence(next, source, candidate.evidence);
        }
      }
      if (candidate?.reservationPath) removeQuietly(candidate.reservationPath); // capacity now held by the generation
      next.attempt = { ...attempt, finishedAtUnix: Math.max(nowUnix, attempt.startedAtUnix), outcome, publication, sources: { ...sources } };
      if (outcome === "recovery_required" && next.operational.writerRecoveryRequiredSinceUnix === null) {
        next.operational = { writerRecoveryRequiredSinceUnix: nowUnix };
      }
      writeJsonAtomic(p.manifest, next);
      const retention = runPublicationRetention(root, next);
      return Object.freeze({
        publication,
        generation: next.generation?.name ?? null,
        restrictedSources: PUBLICATION_SOURCES.filter((source) => next.sourceState[source].restriction !== null),
        retention,
      });
    });
  } catch (error) {
    releaseCandidate();
    throw error;
  }
}

/**
 * Record an observed writer recovery state (SDR-1 latch or ownership residue) without an attempt
 * sequence number and without any provider access, holding the lock. It stays until the owner's
 * confirmed reset (a fresh manifest); meanwhile attempts are refused and readers downgrade.
 */
export async function recordWriterRecoveryObservation(root, {
  nowUnix = nowUnixDefault(), waitMs = 2_000, deadlineAt = Date.now() + waitMs,
} = {}) {
  return withPublicationLock(root, { deadlineAt, waitMs }, () => {
    const { manifest } = readPublicationPair(root, { requireEnabled: false });
    if (manifest.operational.writerRecoveryRequiredSinceUnix !== null) return Object.freeze({ recorded: false });
    const next = structuredClone(manifest);
    next.operational = { writerRecoveryRequiredSinceUnix: nowUnix };
    writeJsonAtomic(publicationPaths(root).manifest, next);
    return Object.freeze({ recorded: true });
  });
}

/**
 * Under the lock only. Deletes generations that are neither current nor pinned, at most a few
 * delete attempts per hold. The pin evidence must be complete and valid: any unreadable, empty,
 * truncated, oversized or malformed pin, any foreign entry, or more pins than the budget skips the
 * whole pass (nothing is deleted). Reading pins and scanning generations are bounded too.
 */
export function runPublicationRetention(root, manifest, { deadlineAt = Infinity, now = Date.now } = {}) {
  const p = publicationPaths(root);
  const skip = (reason) => Object.freeze({ deleted: 0, failed: 0, skipped: reason });
  const pinned = new Set();
  let dir;
  try {
    dir = fs.opendirSync(p.pins);
  } catch {
    return skip("pin_evidence_incomplete");
  }
  try {
    let entries = 0;
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      entries += 1;
      if (entries > PUBLICATION_LIMITS.maxRetentionPinEntries) return skip("pin_evidence_over_budget");
      if (now() >= deadlineAt) return skip("retention_deadline");
      if (!entry.isFile() || !PIN_NAME.test(entry.name)) return skip("pin_evidence_invalid");
      let content;
      try {
        content = readBoundedRegularFile(path.join(p.pins, entry.name), PUBLICATION_LIMITS.maxPinBytes, {
          missingCode: "pin_vanished", invalidCode: "pin_invalid",
        });
      } catch (error) {
        if (error?.code === "pin_vanished") continue; // released between listing and read
        return skip("pin_evidence_invalid");
      }
      if (!GENERATION_NAME.test(content)) return skip("pin_evidence_invalid");
      pinned.add(content);
    }
  } catch {
    return skip("pin_evidence_incomplete");
  } finally {
    try { dir.closeSync(); } catch { /* bounded */ }
  }

  const current = manifest.generation?.name ?? null;
  let deleted = 0;
  let failed = 0;
  let gens;
  try {
    gens = fs.opendirSync(p.generations);
  } catch {
    return Object.freeze({ deleted, failed, skipped: "generation_scan_failed" });
  }
  try {
    let scanned = 0;
    for (let entry = gens.readSync(); entry !== null; entry = gens.readSync()) {
      scanned += 1;
      if (scanned > PUBLICATION_LIMITS.maxRetentionGenerationEntries
        || deleted + failed >= PUBLICATION_LIMITS.maxRetentionDeleteAttemptsPerHold
        || now() >= deadlineAt) break;
      if (!entry.isFile() || !GENERATION_NAME.test(entry.name)) continue;
      if (entry.name === current || pinned.has(entry.name)) continue;
      try {
        fs.unlinkSync(path.join(p.generations, entry.name));
        deleted += 1;
      } catch {
        failed += 1; // sharing violation etc.: a later pass retries
      }
    }
  } finally {
    try { gens.closeSync(); } catch { /* bounded */ }
  }
  return Object.freeze({ deleted, failed, skipped: null });
}

// ------------------------------------------------------------------ pins (reader side)

/**
 * Exact-path cleanup of pins whose readers have confirmed exits. No directory listing. Every
 * unlink attempt (success or error) counts against the per-hold budget.
 */
export function cleanConfirmedPins(root, sid, confirmed, { maxOperations = PUBLICATION_LIMITS.maxCleanupOperationsPerHold } = {}) {
  const removed = [];
  const absent = [];
  let operations = 0;
  let errors = 0;
  let deferred = 0;
  for (const rid of confirmed) {
    if (operations >= maxOperations) {
      deferred += 1;
      continue;
    }
    operations += 1;
    let file;
    try {
      file = pinPath(root, sid, rid);
    } catch {
      errors += 1;
      continue;
    }
    try {
      fs.unlinkSync(file);
      removed.push(rid);
    } catch (error) {
      if (error?.code === "ENOENT") absent.push(rid);
      else errors += 1; // the entry stays until a later exact cleanup proves absence
    }
  }
  return { removed, absent, errors, deferred, operations };
}

/**
 * Write the pin (create-new). If anything fails after the file may exist, the pin is removed by its
 * exact path; the result says whether its absence is proven.
 */
function writePin(root, sid, rid, generationName) {
  const file = pinPath(root, sid, rid);
  let fd;
  let maybeCreated = false;
  try {
    fd = fs.openSync(file, "wx", 0o600);
    maybeCreated = true;
    const data = Buffer.from(generationName, "utf8");
    let offset = 0;
    while (offset < data.length) offset += fs.writeSync(fd, data, offset, data.length - offset);
    fs.fsyncSync(fd);
    const closing = fd;
    fd = undefined;
    fs.closeSync(closing);
  } catch (error) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* evidence below decides */ }
    const cleared = maybeCreated || error?.code !== "ENOENT" ? releaseOwnPin(root, sid, rid) : true;
    fail("publication_pin_write_failed", { pinState: cleared ? "clear" : "uncertain" });
  }
}

/** Remove the own pin by its exact path. true = absence proven (removed or not found). */
export function releaseOwnPin(root, sid, rid) {
  try {
    fs.unlinkSync(pinPath(root, sid, rid));
    return true;
  } catch (error) {
    return error?.code === "ENOENT";
  }
}

/**
 * Admission, holding the lock: exact-path cleanup of confirmed exits, the pair check with the
 * reader's own binding set, then the pin of exactly manifest.generation. The pin write is the
 * admission moment for revocation, epoch change and deletion.
 */
export async function admitPublishedRead({
  root, deadlineAt, readerBindingSetId, sid, rid, confirmed = [], onCleanupReport = null,
  lockWaitMs = PUBLICATION_LIMITS.defaultLockWaitMs, now = Date.now,
}) {
  const remaining = deadlineAt - now();
  if (remaining <= 0) fail("request_deadline_exceeded", { pinState: "clear" });
  try {
    return await withPublicationLock(root, { deadlineAt, waitMs: Math.min(lockWaitMs, remaining), now }, () => {
      const report = cleanConfirmedPins(root, sid, confirmed.slice(0, PUBLICATION_LIMITS.maxConfirmedPerRequest));
      onCleanupReport?.(report);
      const { manifest } = readPublicationPair(root, { readerBindingSetId });
      if (manifest.generation === null) return Object.freeze({ manifest, generation: null });
      writePin(root, sid, rid, manifest.generation.name);
      return Object.freeze({ manifest, generation: manifest.generation });
    });
  } catch (error) {
    if (error instanceof PublicationError) {
      throw new PublicationError(error.code, { pinState: error.pinState ?? "clear" });
    }
    fail("publication_admission_failed", { pinState: "uncertain" });
  }
}

/**
 * Outside the lock: the pinned file must be a plain regular file of the recorded size without
 * SQLite sidecars, and its SHA-256 (checked against the deadline per chunk) must match.
 */
export function verifyPinnedGeneration(root, generation, { deadlineAt, now = Date.now } = {}) {
  const p = publicationPaths(root);
  const file = path.join(p.generations, generation.name);
  for (const dir of [p.root, p.generations]) {
    let st;
    try { st = fs.lstatSync(dir); } catch { fail("generation_missing"); }
    if (st.isSymbolicLink() || !st.isDirectory()) fail("generation_path_invalid");
  }
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (error) {
    fail(error?.code === "ENOENT" ? "generation_missing" : "generation_open_failed");
  }
  if (st.isSymbolicLink() || !st.isFile()) fail("generation_path_invalid");
  if (st.size !== generation.sizeBytes || st.size > PUBLICATION_LIMITS.maxGenerationBytes) fail("generation_size_invalid");
  for (const suffix of SIDECARS) {
    if (fs.existsSync(file + suffix)) fail("generation_sidecar_present");
  }
  let digest;
  try {
    digest = sha256File(file, { deadlineAt, now });
  } catch (error) {
    if (error instanceof PublicationError) throw error;
    fail(error?.code === "ENOENT" ? "generation_missing" : "generation_open_failed");
  }
  if (digest.bytes !== generation.sizeBytes || digest.sha256 !== generation.fileSha256) fail("generation_checksum_mismatch");
  return file;
}

/**
 * The per-source publication view the reader applies as a downgrade-only overlay: an active
 * restriction, or an attempt that started and never finished (refresh_unconfirmed).
 */
export function publicationSourceView(manifest) {
  const unconfirmed = manifest.attempt?.outcome === "started" ? new Set(manifest.attempt.boundSources) : new Set();
  const writerRecovery = manifest.operational.writerRecoveryRequiredSinceUnix !== null;
  const view = {};
  for (const source of PUBLICATION_SOURCES) {
    const restriction = manifest.sourceState[source].restriction;
    view[source] = Object.freeze({
      restriction: writerRecovery ? "writer_recovery_required" : restriction ? restriction.reason : null,
      unconfirmed: unconfirmed.has(source),
    });
  }
  return Object.freeze(view);
}
