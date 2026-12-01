// Publisher side of #181: build a self-contained candidate generation from the live World State.
// The World State write slot is held while the copy and the source fingerprint are taken, so no
// writer can change the source in between. The finished candidate must be journal_mode DELETE
// without sidecars, replay-verified, integrity-checked, and have the same durable fingerprint as
// the verified source; its SHA-256 is taken over exactly the bytes that will be renamed.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createVerifiedSnapshot } from "../backup.js";
import { verifyReplay } from "../replay.js";
import { computeWorldStateDurableFingerprint } from "../world-state-durable-fingerprint.js";
import { acquireWorldStateWriteLease, WorldStateOwnershipError } from "../world-state-access-ownership.js";
import {
  PUBLICATION_CANONICAL_SCOPES,
  PUBLICATION_LIMITS,
  PUBLICATION_SCHEMA_VERSION,
  PUBLICATION_SOURCES,
  PublicationError,
  publicationPaths,
  readPublicationPair,
  sha256File,
  withPublicationLock,
} from "./publication-store.js";

const SIDECARS = Object.freeze(["-journal", "-wal", "-shm"]);

function fail(code) {
  throw new PublicationError(code);
}

function removeCandidate(file) {
  for (const suffix of ["", ...SIDECARS]) {
    try { fs.rmSync(file + suffix, { force: true }); } catch { /* next attempt retries */ }
  }
}

const STAGING_NAME = /^cand-([0-9a-f]{16})-([0-9a-f-]{36})\.sqlite(?:-journal|-wal|-shm)?$/;
const RESERVATION_NAME = /^res-([0-9a-f]{16})-([0-9a-f-]{36})\.json$/;
const MAX_BUDGET_ENTRIES = 64;

/** Bytes of regular files in a directory; null when the scan is not complete within its bound. */
function directoryBytes(dir) {
  let handle;
  try { handle = fs.opendirSync(dir); } catch (error) { return error?.code === "ENOENT" ? 0 : null; }
  try {
    let total = 0;
    let entries = 0;
    for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
      entries += 1;
      if (entries > MAX_BUDGET_ENTRIES) return null;
      if (!entry.isFile()) continue;
      try { total += fs.statSync(path.join(dir, entry.name)).size; } catch { return null; }
    }
    return total;
  } catch {
    return null;
  } finally {
    handle.closeSync();
  }
}

/**
 * Staging usage for the budget, under the publication lock: every reservation counts its reserved
 * bytes and replaces the size of its own (still growing) candidate; any other file counts its
 * actual size. null when the scan or a reservation is not readable within its bounds.
 */
function stagingBytes(dir, limits) {
  let handle;
  try { handle = fs.opendirSync(dir); } catch (error) { return error?.code === "ENOENT" ? 0 : null; }
  const reserved = new Map();
  const files = [];
  try {
    let entries = 0;
    for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
      entries += 1;
      if (entries > MAX_BUDGET_ENTRIES) return null;
      if (!entry.isFile()) continue;
      const reservation = RESERVATION_NAME.exec(entry.name);
      if (reservation) {
        let bytes;
        bytes = readReservationBytes(path.join(dir, entry.name));
        if (bytes === null) return null;
        if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > limits.maxGenerationBytes) return null;
        reserved.set(`${reservation[1]}-${reservation[2]}`, bytes);
      } else {
        files.push(entry.name);
      }
    }
  } catch {
    return null;
  } finally {
    handle.closeSync();
  }
  let total = 0;
  for (const bytes of reserved.values()) total += bytes;
  for (const name of files) {
    const candidate = STAGING_NAME.exec(name);
    if (candidate && reserved.has(`${candidate[1]}-${candidate[2]}`)) continue;
    try { total += fs.statSync(path.join(dir, name)).size; } catch (error) { if (error?.code !== "ENOENT") return null; }
  }
  return total;
}

/**
 * Bounded read of one reservation through its handle: at most 256 bytes are read; the content
 * must be exactly {"bytes": <positive safe integer>}. Anything else is null (scan incomplete).
 */
function readReservationBytes(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(257);
    let length = 0;
    for (;;) {
      const read = fs.readSync(fd, buffer, length, buffer.length - length, length);
      if (read === 0) break;
      length += read;
      if (length > 256) return null;
    }
    const value = JSON.parse(buffer.subarray(0, length).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const keys = Object.keys(value);
    if (keys.length !== 1 || keys[0] !== "bytes" || !Number.isSafeInteger(value.bytes) || value.bytes < 1) return null;
    return value.bytes;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* bounded */ }
  }
}

/** Size of the source (main file + WAL), measured while the World State write slot is held. */
function sourceBytes(dbPath) {
  let total = 0;
  for (const suffix of ["", "-wal"]) {
    try { total += fs.statSync(dbPath + suffix).size; } catch (error) { if (suffix === "" || error?.code !== "ENOENT") return null; }
  }
  return total;
}

/**
 * Atomic reservation of the candidate's bytes against the root budget, holding the publication
 * lock (briefly: no copy happens under it). Two publishers can never both pass the check.
 */
async function reserveBudget(root, { reservationPath, bytes, limits, waitMs }) {
  return withPublicationLock(root, { deadlineAt: Date.now() + waitMs, waitMs }, () => {
    const p = publicationPaths(root);
    const generations = directoryBytes(p.generations);
    const staging = stagingBytes(p.staging, limits);
    if (generations === null || staging === null) fail("publication_budget_unknown");
    if (generations + staging + bytes > limits.maxPublicationRootBytes) fail("publication_budget_exceeded");
    fs.writeFileSync(reservationPath, JSON.stringify({ bytes }), { flag: "wx", mode: 0o600 });
  });
}

/**
 * Per-scope verification evidence of a finished copy: a complete verified commit of exactly the
 * bound source/account/scope, whose run is the projection's last complete run.
 */
export function readScopeEvidence(file, binding) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON");
    const projection = db.prepare(`
      SELECT status, last_complete_run_id FROM projection_scope
      WHERE source_type = ? AND source_account = ? AND scope = ?
    `);
    const latest = db.prepare(`
      SELECT run_id, committed_at, commit_kind FROM scope_commit
      WHERE source_type = ? AND source_account = ? AND scope = ?
      ORDER BY id DESC LIMIT 1
    `);
    const evidence = {};
    for (const source of PUBLICATION_SOURCES) {
      if (binding[source].mode !== "bound") continue;
      const { sourceType, scopes } = PUBLICATION_CANONICAL_SCOPES[source];
      const account = binding[source].account;
      evidence[source] = {};
      for (const scope of scopes) {
        const p = projection.get(sourceType, account, scope);
        const c = latest.get(sourceType, account, scope);
        const committedMs = c ? Date.parse(c.committed_at) : Number.NaN;
        const valid = p && c && p.status === "verified" && c.commit_kind === "complete_scope"
          && c.run_id === p.last_complete_run_id && Number.isFinite(committedMs) && committedMs >= 0;
        evidence[source][scope] = valid ? { committedAtUnix: Math.floor(committedMs / 1_000) } : null;
      }
    }
    return evidence;
  } finally {
    db.close();
  }
}

/**
 * The candidate is private to its owner until commit: it is named with the owner's id, no other
 * publisher ever removes it, and on failure only the own path is removed. Orphans of crashed
 * publishers are removed only by ownerClearStaging (publication revoked, publishers stopped).
 */
export async function createPublicationCandidate({
  root, dbPath, binding, ownerId = randomUUID().replaceAll("-", "").slice(0, 16), limits = PUBLICATION_LIMITS,
  reservationWaitMs = 2_000, afterReservation = null,
}) {
  const p = publicationPaths(root);
  if (typeof ownerId !== "string" || !/^[0-9a-f]{16}$/.test(ownerId)) fail("publication_owner_invalid");
  fs.mkdirSync(p.staging, { recursive: true });
  const id = `${ownerId}-${randomUUID()}`;
  const stagingPath = path.join(p.staging, `cand-${id}.sqlite`);
  const reservationPath = path.join(p.staging, `res-${id}.json`);
  let reservedBytes = null;
  try {
    let writeSlot;
    try {
      writeSlot = acquireWorldStateWriteLease(path.resolve(dbPath));
    } catch (error) {
      if (error instanceof WorldStateOwnershipError && error.code === "write_lease_busy") fail("publication_write_slot_busy");
      fail("publication_source_unavailable");
    }
    let sourceFingerprint;
    try {
      // Stable view: no writer can change the source while the slot is held.
      const source = sourceBytes(path.resolve(dbPath));
      if (source === null) fail("publication_source_unavailable");
      if (source > limits.maxGenerationBytes) fail("publication_source_too_large");
      await reserveBudget(root, { reservationPath, bytes: source, limits, waitMs: reservationWaitMs });
      reservedBytes = source;
      if (afterReservation) await afterReservation();
      try {
        await createVerifiedSnapshot({ sourcePath: dbPath, targetPath: stagingPath, replace: false });
      } catch {
        fail("publication_snapshot_failed");
      }
      try {
        sourceFingerprint = computeWorldStateDurableFingerprint(path.resolve(dbPath));
      } catch {
        fail("publication_source_fingerprint_failed");
      }
    } finally {
      writeSlot.release();
    }

    // Self-contained: rollback journal, no WAL, no sidecars.
    const writer = new DatabaseSync(stagingPath);
    try {
      const mode = writer.prepare("PRAGMA journal_mode=DELETE").get();
      if (String(Object.values(mode)[0]).toLowerCase() !== "delete") fail("publication_journal_mode_invalid");
    } finally {
      writer.close();
    }
    for (const suffix of SIDECARS) if (fs.existsSync(stagingPath + suffix)) fail("generation_sidecar_present");

    const check = new DatabaseSync(stagingPath, { readOnly: true });
    try {
      if (Number(check.prepare("PRAGMA user_version").get().user_version) !== PUBLICATION_SCHEMA_VERSION) fail("generation_schema_invalid");
      if (check.prepare("PRAGMA integrity_check").get().integrity_check !== "ok") fail("generation_integrity_failed");
    } finally {
      check.close();
    }
    let replay;
    try {
      replay = verifyReplay(stagingPath);
    } catch {
      fail("generation_replay_failed");
    }
    if (replay.matched !== true) fail("generation_replay_mismatch");
    let candidateFingerprint;
    try {
      candidateFingerprint = computeWorldStateDurableFingerprint(stagingPath);
    } catch {
      fail("generation_fingerprint_failed");
    }
    if (candidateFingerprint !== sourceFingerprint) fail("generation_fingerprint_mismatch");
    const evidence = readScopeEvidence(stagingPath, binding);
    for (const suffix of SIDECARS) if (fs.existsSync(stagingPath + suffix)) fail("generation_sidecar_present");
    const size = fs.statSync(stagingPath).size;
    if (size < 1 || size > limits.maxGenerationBytes) fail("generation_size_invalid");
    if (size > reservedBytes) fail("publication_budget_exceeded");
    const digest = sha256File(stagingPath);
    if (digest.bytes !== size) fail("generation_size_invalid");
    return Object.freeze({
      stagingPath,
      reservationPath,
      fileSha256: digest.sha256,
      sizeBytes: size,
      durableFingerprint: candidateFingerprint,
      evidence,
    });
  } catch (error) {
    // Only the own candidate and the own reservation; releasing capacity needs no lock.
    removeCandidate(stagingPath);
    try { fs.rmSync(reservationPath, { force: true }); } catch { /* counted until owner cleanup */ }
    if (error instanceof PublicationError) throw error;
    fail("publication_candidate_failed");
  }
}

/**
 * Owner-only removal of orphaned staging candidates. Allowed only while publication is revoked
 * (no publisher can commit) and the owner confirms that every publisher is stopped. Bounded.
 */
export async function ownerClearStaging(root, { publishersStopped = false, waitMs = 2_000 } = {}) {
  if (publishersStopped !== true) fail("publication_publishers_not_confirmed_stopped");
  return withPublicationLock(root, { deadlineAt: Date.now() + waitMs, waitMs }, () => {
    const { authorization } = readPublicationPair(root, { requireEnabled: false });
    if (authorization.state !== "revoked") fail("publication_staging_cleanup_requires_revoked");
    const dir = publicationPaths(root).staging;
    let handle;
    try {
      handle = fs.opendirSync(dir);
    } catch (error) {
      if (error?.code === "ENOENT") return Object.freeze({ removed: 0, failed: 0, complete: true });
      fail("publication_staging_scan_failed");
    }
    let removed = 0;
    let failed = 0;
    let complete = true;
    try {
      let seen = 0;
      for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
        seen += 1;
        if (seen > 32) {
          complete = false; // bounded pass: run again
          break;
        }
        if (!entry.isFile() || !(STAGING_NAME.test(entry.name) || RESERVATION_NAME.test(entry.name))) continue;
        try { fs.unlinkSync(path.join(dir, entry.name)); removed += 1; } catch { failed += 1; }
      }
    } catch {
      fail("publication_staging_scan_failed");
    } finally {
      handle.closeSync();
    }
    return Object.freeze({ removed, failed, complete: complete && failed === 0 });
  });
}
