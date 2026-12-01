import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";

export const WORLD_STATE_OWNERSHIP_VERSION = "world-state-ownership-v1";
export const WORLD_STATE_OWNER_PROOF_VERSION = "world-state-owner-proof-v1";
export const WORLD_STATE_ACCESS_LEASE_VERSION = "world-state-access-lease-v1";
export const WORLD_STATE_PUBLICATION_BARRIER_VERSION = "world-state-publication-barrier-v1";
export const WORLD_STATE_PUBLICATION_MAX_WAIT_MS = 5_000;

const PUBLICATION_BARRIER_PURPOSE = "publication";
const OWNED_GENERATION_ADVANCE_BARRIER_PURPOSE = "owned_generation_advance";

const ACCESS_SUFFIX = ".acq-access";
const OWNER_FILE = "owner.json";
const BARRIER_FILE = "publication.json";
const LEASE_DIRECTORY = "leases";
const WRITE_SLOT_FILE = "write.json";
const MAX_JSON_BYTES = 16 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;
const OWNER_ID = /^[0-9a-f-]{36}$/i;
const READ_LEASE_FILE = /^read-([0-9a-f-]{36})\.json$/i;
const PROOF_SECRET = /^[A-Za-z0-9_-]{32,128}$/;

export class WorldStateOwnershipError extends Error {
  constructor(message, code = "world_state_ownership_error", cause) {
    super(message, { cause });
    this.name = "WorldStateOwnershipError";
    this.code = code;
  }
}

export async function acquireWorldStateOwnership({
  dbPath,
  initialReplayDigest,
  nowUnix = Math.floor(Date.now() / 1_000),
} = {}) {
  const target = canonicalDatabaseIdentity(dbPath, { mustExist: true });
  requireDigest(initialReplayDigest, "initialReplayDigest");
  requireUnix(nowUnix, "nowUnix");
  const paths = ensureAccessArea(target.canonicalPath);

  if (fs.existsSync(paths.ownerPath) || fs.existsSync(paths.barrierPath)) {
    throw recoveryRequired("World State ownership residue requires explicit recovery");
  }
  const before = readLeases(paths);
  if (before.some((lease) => lease.kind === "write")) {
    throw new WorldStateOwnershipError("World State has an active write-capable handle", "ownership_busy");
  }

  const ownerId = randomUUID();
  const secret = randomBytes(32).toString("base64url");
  const record = {
    version: WORLD_STATE_OWNERSHIP_VERSION,
    database: target,
    ownerId,
    generation: 0,
    initialReplayDigest,
    expectedReplayDigest: initialReplayDigest,
    acquiredAtUnix: nowUnix,
    proofVerifier: ownerProofVerifier(target.canonicalPath, ownerId, secret),
  };

  try {
    writeExclusiveJson(paths.ownerPath, record);
  } catch (cause) {
    if (cause?.code === "EEXIST") {
      throw recoveryRequired("World State already has ownership evidence", cause);
    }
    throw new WorldStateOwnershipError("Could not establish World State ownership", "ownership_acquire_failed", cause);
  }

  try {
    const after = readLeases(paths);
    if (after.some((lease) => lease.kind === "write")) {
      removeExactOwner(paths.ownerPath, ownerId);
      cleanupAccessArea(paths);
      throw new WorldStateOwnershipError("A write-capable handle raced World State ownership", "ownership_busy");
    }
    if (fs.existsSync(paths.barrierPath)) {
      throw recoveryRequired("Publication barrier appeared during ownership acquisition");
    }
  } catch (error) {
    if (error instanceof WorldStateOwnershipError && error.code === "ownership_busy") throw error;
    // Do not guess away an owner record after structural ambiguity.
    throw error;
  }

  let initialGeneration;
  try {
    initialGeneration = await inspectCanonicalReplayGeneration({
      dbPath: target.canonicalPath,
    });
  } catch (cause) {
    // The owner record remains as recovery evidence because generation zero
    // could not be established unambiguously.
    throw recoveryRequired("Initial World State replay generation could not be verified", cause);
  }
  requireGenerationEvidence(initialGeneration);
  if (initialGeneration.actualDigest !== initialReplayDigest) {
    throw recoveryRequired("Initial World State replay generation does not match the requested generation");
  }

  return Object.freeze({
    version: WORLD_STATE_OWNERSHIP_VERSION,
    database: Object.freeze({ ...target }),
    ownerId,
    generation: 0,
    initialReplayDigest,
    expectedReplayDigest: initialReplayDigest,
    acquiredAtUnix: nowUnix,
    ownerProof: Object.freeze({
      version: WORLD_STATE_OWNER_PROOF_VERSION,
      ownerId,
      secret,
    }),
  });
}

export async function releaseWorldStateOwnership({
  dbPath,
  ownerProof,
  finalReplayDigest,
  maxWaitMs = WORLD_STATE_PUBLICATION_MAX_WAIT_MS,
} = {}) {
  const target = canonicalDatabaseIdentity(dbPath, { mustExist: true });
  requireDigest(finalReplayDigest, "finalReplayDigest");
  const paths = ensureAccessArea(target.canonicalPath);
  const owner = requireExactOwner(paths, target, ownerProof);
  if (fs.existsSync(paths.barrierPath)) {
    throw recoveryRequired("Publication barrier must be resolved before ownership release");
  }
  if (owner.expectedReplayDigest !== finalReplayDigest) {
    throw recoveryRequired("Final production generation does not match owned generation");
  }

  // Reuse the quiescence barrier for the final release check. This prevents
  // a new repository-controlled handle from racing between replay inspection
  // and removal of durable owner evidence.
  const barrier = await establishWorldStatePublicationBarrier({
    dbPath: target.canonicalPath,
    ownerProof,
    maxWaitMs,
  });

  const releaseOwner = requireExactOwner(paths, target, ownerProof);
  requireBarrier(paths, target, releaseOwner, barrier.barrierId, "ready");
  requireZeroAccessLeases(paths);
  if (countActiveIngestionLocks(target.canonicalPath) !== 0) {
    throw recoveryRequired("Ingestion lock state changed during ownership release");
  }
  if (releaseOwner.expectedReplayDigest !== finalReplayDigest) {
    throw recoveryRequired("Owned generation changed during ownership release");
  }

  // Remove owner first while the barrier is still present. A crash between
  // these removals leaves a barrier-without-owner residue, which fails closed.
  removeExactOwner(paths.ownerPath, releaseOwner.ownerId);
  removeExactBarrier(paths.barrierPath, barrier.barrierId);
  cleanupAccessArea(paths);
  return Object.freeze({
    released: true,
    ownerId: releaseOwner.ownerId,
    generation: releaseOwner.generation,
    finalReplayDigest,
    generationVerified: true,
  });
}

export function acquireWorldStateReadLease(dbPath, {
  ownerProof = null,
  requireOwnerProofWhenOwned = false,
  nowUnix = Math.floor(Date.now() / 1_000),
} = {}) {
  return acquireLease(dbPath, {
    kind: "read",
    ownerProof,
    requireOwnerProofWhenOwned,
    nowUnix,
  });
}

export function acquireWorldStateWriteLease(dbPath, {
  ownerProof = null,
  nowUnix = Math.floor(Date.now() / 1_000),
} = {}) {
  return acquireLease(dbPath, {
    kind: "write",
    ownerProof,
    requireOwnerProofWhenOwned: true,
    nowUnix,
  });
}

export async function establishWorldStatePublicationBarrier({
  dbPath,
  ownerProof,
  maxWaitMs = WORLD_STATE_PUBLICATION_MAX_WAIT_MS,
  nowMs = Date.now,
  monotonicNowMs = () => performance.now(),
  wait = defaultWait,
} = {}) {
  if (!Number.isInteger(maxWaitMs) || maxWaitMs < 0 || maxWaitMs > WORLD_STATE_PUBLICATION_MAX_WAIT_MS) {
    throw new WorldStateOwnershipError("Publication quiescence wait is out of bounds", "invalid_publication_wait");
  }
  if (typeof nowMs !== "function" || typeof monotonicNowMs !== "function" || typeof wait !== "function") {
    throw new WorldStateOwnershipError("Publication clock/wait contract is invalid", "invalid_publication_wait");
  }

  const target = canonicalDatabaseIdentity(dbPath, { mustExist: true });
  const paths = ensureAccessArea(target.canonicalPath);
  const owner = requireExactOwner(paths, target, ownerProof);
  if (fs.existsSync(paths.barrierPath)) {
    throw recoveryRequired("A publication barrier already exists");
  }

  const barrierId = randomUUID();
  const acquiring = {
    version: WORLD_STATE_PUBLICATION_BARRIER_VERSION,
    purpose: PUBLICATION_BARRIER_PURPOSE,
    databasePathHash: target.pathHash,
    barrierId,
    ownerId: owner.ownerId,
    ownerGeneration: owner.generation,
    expectedReplayDigest: owner.expectedReplayDigest,
    state: "acquiring",
    createdAtUnix: Math.floor(finiteNow(nowMs) / 1_000),
  };
  try {
    writeExclusiveJson(paths.barrierPath, acquiring);
  } catch (cause) {
    if (cause?.code === "EEXIST") throw recoveryRequired("A publication barrier already exists", cause);
    throw new WorldStateOwnershipError("Could not establish publication barrier", "publication_barrier_failed", cause);
  }

  await awaitOwnedQuiescence({
    paths, target, ownerProof, barrierId, purpose: PUBLICATION_BARRIER_PURPOSE,
    maxWaitMs, monotonicNowMs, wait,
    timeoutMessage: "Production handles did not quiesce within the bounded publication window",
  });

  const activeLocks = countActiveIngestionLocks(target.canonicalPath);
  if (activeLocks !== 0) {
    throw recoveryRequired("Ingestion lock state is not publication-safe");
  }

  let generation;
  try {
    generation = await inspectCanonicalReplayGeneration({
      dbPath: target.canonicalPath,
      ownerProof,
      publicationBarrierId: barrierId,
    });
  } catch (cause) {
    throw recoveryRequired("Production generation could not be verified under publication barrier", cause);
  }
  requireGenerationEvidence(generation);
  if (generation.matched !== true || generation.actualDigest !== owner.expectedReplayDigest) {
    throw recoveryRequired("Production generation changed before publication");
  }

  const ready = {
    ...acquiring,
    state: "ready",
    verifiedReplayDigest: generation.actualDigest,
    readyAtUnix: Math.floor(finiteNow(nowMs) / 1_000),
  };
  replaceJson(paths.barrierPath, ready);

  return Object.freeze({
    version: WORLD_STATE_PUBLICATION_BARRIER_VERSION,
    barrierId,
    ownerId: owner.ownerId,
    ownerGeneration: owner.generation,
    expectedReplayDigest: owner.expectedReplayDigest,
    state: "ready",
  });
}

export async function completeWorldStatePublication({
  dbPath,
  ownerProof,
  publicationBarrierId,
  nextReplayDigest,
} = {}) {
  requireDigest(nextReplayDigest, "nextReplayDigest");
  const target = canonicalDatabaseIdentity(dbPath, { mustExist: true });
  const paths = ensureAccessArea(target.canonicalPath);
  const owner = requireExactOwner(paths, target, ownerProof);
  const barrier = requireBarrier(paths, target, owner, publicationBarrierId, "ready");
  requireZeroAccessLeases(paths);
  if (countActiveIngestionLocks(target.canonicalPath) !== 0) {
    throw recoveryRequired("Ingestion lock state changed during publication");
  }

  let generation;
  try {
    generation = await inspectCanonicalReplayGeneration({
      dbPath: target.canonicalPath,
      ownerProof,
      publicationBarrierId: barrier.barrierId,
    });
  } catch (cause) {
    throw recoveryRequired("Published production generation could not be verified", cause);
  }
  requireGenerationEvidence(generation);
  if (generation.matched !== true || generation.actualDigest !== nextReplayDigest) {
    throw recoveryRequired("Published production generation does not match the verified successor");
  }

  const updatedOwner = {
    ...owner,
    generation: owner.generation + 1,
    expectedReplayDigest: nextReplayDigest,
  };
  replaceJson(paths.ownerPath, updatedOwner);
  removeExactBarrier(paths.barrierPath, barrier.barrierId);

  return Object.freeze({
    completed: true,
    ownerId: owner.ownerId,
    previousGeneration: owner.generation,
    generation: updatedOwner.generation,
    previousReplayDigest: barrier.expectedReplayDigest,
    expectedReplayDigest: nextReplayDigest,
  });
}

export async function advanceWorldStateOwnedGeneration({
  dbPath,
  ownerProof,
  previousReplayDigest,
  nextReplayDigest,
  maxWaitMs = WORLD_STATE_PUBLICATION_MAX_WAIT_MS,
  nowMs = Date.now,
  monotonicNowMs = () => performance.now(),
  wait = defaultWait,
} = {}) {
  requireDigest(previousReplayDigest, "previousReplayDigest");
  requireDigest(nextReplayDigest, "nextReplayDigest");
  if (previousReplayDigest === nextReplayDigest) {
    throw new WorldStateOwnershipError(
      "Owned generation advance requires a distinct successor digest",
      "invalid_generation_advance",
    );
  }
  if (!Number.isInteger(maxWaitMs) || maxWaitMs < 0 || maxWaitMs > WORLD_STATE_PUBLICATION_MAX_WAIT_MS) {
    throw new WorldStateOwnershipError(
      "Owned generation quiescence wait is out of bounds",
      "invalid_publication_wait",
    );
  }
  if (typeof nowMs !== "function" || typeof monotonicNowMs !== "function" || typeof wait !== "function") {
    throw new WorldStateOwnershipError(
      "Owned generation clock/wait contract is invalid",
      "invalid_publication_wait",
    );
  }

  const target = canonicalDatabaseIdentity(dbPath, { mustExist: true });
  const paths = ensureAccessArea(target.canonicalPath);
  const owner = requireExactOwner(paths, target, ownerProof);
  if (owner.expectedReplayDigest !== previousReplayDigest) {
    throw recoveryRequired("Owned generation advance does not start from the current owned generation");
  }
  if (fs.existsSync(paths.barrierPath)) {
    throw recoveryRequired("A World State quiescence barrier already exists");
  }

  const barrierId = randomUUID();
  const acquiring = {
    version: WORLD_STATE_PUBLICATION_BARRIER_VERSION,
    purpose: OWNED_GENERATION_ADVANCE_BARRIER_PURPOSE,
    databasePathHash: target.pathHash,
    barrierId,
    ownerId: owner.ownerId,
    ownerGeneration: owner.generation,
    expectedReplayDigest: owner.expectedReplayDigest,
    targetReplayDigest: nextReplayDigest,
    state: "acquiring",
    createdAtUnix: Math.floor(finiteNow(nowMs) / 1_000),
  };
  try {
    writeExclusiveJson(paths.barrierPath, acquiring);
  } catch (cause) {
    if (cause?.code === "EEXIST") throw recoveryRequired("A World State quiescence barrier already exists", cause);
    throw new WorldStateOwnershipError(
      "Could not establish owned generation quiescence barrier",
      "publication_barrier_failed",
      cause,
    );
  }

  await awaitOwnedQuiescence({
    paths, target, ownerProof, barrierId, purpose: OWNED_GENERATION_ADVANCE_BARRIER_PURPOSE,
    maxWaitMs, monotonicNowMs, wait,
    timeoutMessage: "Production handles did not quiesce within the bounded owned-generation window",
  });

  if (countActiveIngestionLocks(target.canonicalPath) !== 0) {
    throw recoveryRequired("Ingestion lock state is not safe for owned generation advancement");
  }

  let generation;
  try {
    generation = await inspectCanonicalReplayGeneration({
      dbPath: target.canonicalPath,
      ownerProof,
      publicationBarrierId: barrierId,
    });
  } catch (cause) {
    throw recoveryRequired("Owned successor generation could not be verified", cause);
  }
  requireGenerationEvidence(generation);
  if (generation.actualDigest !== nextReplayDigest) {
    throw recoveryRequired("Owned successor generation does not match the requested successor");
  }

  const ready = {
    ...acquiring,
    state: "ready",
    verifiedReplayDigest: generation.actualDigest,
    readyAtUnix: Math.floor(finiteNow(nowMs) / 1_000),
  };
  replaceJson(paths.barrierPath, ready);

  const currentOwner = requireExactOwner(paths, target, ownerProof);
  requireBarrier(
    paths,
    target,
    currentOwner,
    barrierId,
    "ready",
    OWNED_GENERATION_ADVANCE_BARRIER_PURPOSE,
  );
  requireZeroAccessLeases(paths);
  if (countActiveIngestionLocks(target.canonicalPath) !== 0) {
    throw recoveryRequired("Ingestion lock state changed during owned generation advancement");
  }
  if (currentOwner.generation !== owner.generation
    || currentOwner.expectedReplayDigest !== previousReplayDigest) {
    throw recoveryRequired("Owned generation changed during successor verification");
  }

  const updatedOwner = {
    ...currentOwner,
    generation: currentOwner.generation + 1,
    expectedReplayDigest: nextReplayDigest,
  };
  replaceJson(paths.ownerPath, updatedOwner);
  removeExactBarrier(paths.barrierPath, barrierId);

  return Object.freeze({
    advanced: true,
    ownerId: currentOwner.ownerId,
    previousGeneration: currentOwner.generation,
    generation: updatedOwner.generation,
    previousReplayDigest,
    expectedReplayDigest: nextReplayDigest,
  });
}

export async function abortWorldStatePublication({
  dbPath,
  ownerProof,
  publicationBarrierId,
} = {}) {
  const target = canonicalDatabaseIdentity(dbPath, { mustExist: true });
  const paths = ensureAccessArea(target.canonicalPath);
  const owner = requireExactOwner(paths, target, ownerProof);
  const barrier = requireBarrier(paths, target, owner, publicationBarrierId, null);
  requireZeroAccessLeases(paths);
  if (countActiveIngestionLocks(target.canonicalPath) !== 0) {
    throw recoveryRequired("Ingestion lock state is uncertain while aborting publication");
  }

  let generation;
  try {
    generation = await inspectCanonicalReplayGeneration({
      dbPath: target.canonicalPath,
      ownerProof,
      publicationBarrierId: barrier.barrierId,
    });
  } catch (cause) {
    throw recoveryRequired("Original production generation could not be verified", cause);
  }
  requireGenerationEvidence(generation);
  if (generation.matched !== true || generation.actualDigest !== barrier.expectedReplayDigest
    || owner.expectedReplayDigest !== barrier.expectedReplayDigest) {
    throw recoveryRequired("Publication abort cannot prove the original production generation");
  }

  removeExactBarrier(paths.barrierPath, barrier.barrierId);
  return Object.freeze({
    aborted: true,
    ownerId: owner.ownerId,
    generation: owner.generation,
    expectedReplayDigest: owner.expectedReplayDigest,
  });
}

export function assertWorldStateOwnerProofOrUnowned({ dbPath, ownerProof = null } = {}) {
  const target = canonicalDatabaseIdentity(dbPath, { mustExist: true });
  const paths = accessPaths(target.canonicalPath);
  if (!fs.existsSync(paths.accessDir)) return Object.freeze({ owned: false, database: target });
  if (fs.existsSync(paths.barrierPath)) {
    if (!fs.existsSync(paths.ownerPath)) throw recoveryRequired("Publication barrier exists without owner evidence");
  }
  if (!fs.existsSync(paths.ownerPath)) return Object.freeze({ owned: false, database: target });
  const owner = requireExactOwner(paths, target, ownerProof);
  return Object.freeze({
    owned: true,
    database: target,
    ownerId: owner.ownerId,
    generation: owner.generation,
    expectedReplayDigest: owner.expectedReplayDigest,
  });
}

export function assertWorldStatePublicationInspection({
  dbPath,
  ownerProof,
  publicationBarrierId,
} = {}) {
  const target = canonicalDatabaseIdentity(dbPath, { mustExist: true });
  const paths = ensureAccessArea(target.canonicalPath);
  const owner = requireExactOwner(paths, target, ownerProof);
  const barrier = requireBarrier(paths, target, owner, publicationBarrierId, null, null);
  return Object.freeze({
    database: target,
    ownerId: owner.ownerId,
    generation: owner.generation,
    barrierId: barrier.barrierId,
    barrierState: barrier.state,
    barrierPurpose: barrier.purpose,
    expectedReplayDigest: barrier.expectedReplayDigest,
  });
}

export function assertWorldStatePublicationReady({
  dbPath,
  ownerProof,
  publicationBarrierId,
} = {}) {
  const target = canonicalDatabaseIdentity(dbPath, { mustExist: true });
  const paths = ensureAccessArea(target.canonicalPath);
  const owner = requireExactOwner(paths, target, ownerProof);
  const barrier = requireBarrier(paths, target, owner, publicationBarrierId, "ready");
  requireZeroAccessLeases(paths);
  if (countActiveIngestionLocks(target.canonicalPath) !== 0) {
    throw new WorldStateOwnershipError("Active ingestion locks block publication", "publication_quiescence_unavailable");
  }
  return Object.freeze({
    database: target,
    ownerId: owner.ownerId,
    generation: owner.generation,
    barrierId: barrier.barrierId,
    expectedReplayDigest: barrier.expectedReplayDigest,
  });
}

export function inspectWorldStateAccess(dbPath) {
  const target = canonicalDatabaseIdentity(dbPath, { mustExist: false });
  const paths = accessPaths(target.canonicalPath);
  if (!fs.existsSync(paths.accessDir)) {
    return Object.freeze({
      version: WORLD_STATE_OWNERSHIP_VERSION,
      database: target,
      owner: null,
      publication: null,
      leases: Object.freeze([]),
    });
  }
  const owner = fs.existsSync(paths.ownerPath) ? readOwner(paths.ownerPath, target) : null;
  const barrier = fs.existsSync(paths.barrierPath) ? readBarrier(paths.barrierPath, target) : null;
  const leases = readLeases(paths).map((lease) => Object.freeze({
    kind: lease.kind,
    leaseId: lease.leaseId,
    ownerId: lease.ownerId,
    acquiredAtUnix: lease.acquiredAtUnix,
  }));
  return Object.freeze({
    version: WORLD_STATE_OWNERSHIP_VERSION,
    database: target,
    owner: owner ? Object.freeze({
      ownerId: owner.ownerId,
      generation: owner.generation,
      initialReplayDigest: owner.initialReplayDigest,
      expectedReplayDigest: owner.expectedReplayDigest,
      acquiredAtUnix: owner.acquiredAtUnix,
    }) : null,
    publication: barrier ? Object.freeze({
      barrierId: barrier.barrierId,
      ownerId: barrier.ownerId,
      ownerGeneration: barrier.ownerGeneration,
      expectedReplayDigest: barrier.expectedReplayDigest,
      purpose: barrier.purpose,
      state: barrier.state,
    }) : null,
    leases: Object.freeze(leases),
  });
}

function acquireLease(dbPath, {
  kind,
  ownerProof,
  requireOwnerProofWhenOwned,
  nowUnix,
}) {
  requireUnix(nowUnix, "nowUnix");
  const target = canonicalDatabaseIdentity(dbPath, { mustExist: false });
  const paths = ensureAccessArea(target.canonicalPath);

  if (fs.existsSync(paths.barrierPath)) {
    throw new WorldStateOwnershipError("World State quiescence barrier is active", "publication_barrier_active");
  }

  let owner = fs.existsSync(paths.ownerPath) ? readOwner(paths.ownerPath, target) : null;
  if (owner && requireOwnerProofWhenOwned) verifyOwnerProof(owner, target, ownerProof);

  const leaseId = randomUUID();
  const leasePath = kind === "write"
    ? paths.writeLeasePath
    : path.join(paths.leasesDir, `read-${leaseId}.json`);
  const lease = {
    version: WORLD_STATE_ACCESS_LEASE_VERSION,
    databasePathHash: target.pathHash,
    kind,
    leaseId,
    ownerId: owner && ownerProof ? owner.ownerId : null,
    acquiredAtUnix: nowUnix,
  };
  try {
    writeExclusiveJson(leasePath, lease);
  } catch (cause) {
    if (kind === "write" && cause?.code === "EEXIST") {
      throw new WorldStateOwnershipError(
        "World State already has an active write-capable handle",
        "write_lease_busy",
        cause,
      );
    }
    throw new WorldStateOwnershipError("Could not establish World State access lease", "access_lease_failed", cause);
  }

  try {
    if (fs.existsSync(paths.barrierPath)) {
      removeExactLease(leasePath, leaseId);
      cleanupAccessArea(paths);
      throw new WorldStateOwnershipError("World State quiescence barrier is active", "publication_barrier_active");
    }
    const ownerAfter = fs.existsSync(paths.ownerPath) ? readOwner(paths.ownerPath, target) : null;
    if (requireOwnerProofWhenOwned && ownerAfter) verifyOwnerProof(ownerAfter, target, ownerProof);
    if (requireOwnerProofWhenOwned && owner && !ownerAfter) {
      removeExactLease(leasePath, leaseId);
      cleanupAccessArea(paths);
      throw recoveryRequired("World State owner changed during write access admission");
    }
  } catch (error) {
    try { if (fs.existsSync(leasePath)) removeExactLease(leasePath, leaseId); } catch {}
    cleanupAccessArea(paths);
    throw error;
  }

  let released = false;
  return Object.freeze({
    version: WORLD_STATE_ACCESS_LEASE_VERSION,
    kind,
    leaseId,
    database: target,
    release() {
      if (released) return;
      released = true;
      removeExactLease(leasePath, leaseId);
      cleanupAccessArea(paths);
    },
  });
}

function canonicalDatabaseIdentity(dbPath, { mustExist }) {
  if (typeof dbPath !== "string" || dbPath.length < 1 || dbPath.length > 4_096 || !path.isAbsolute(dbPath)) {
    throw new WorldStateOwnershipError("A bounded absolute World State path is required", "invalid_database_path");
  }
  const resolved = path.resolve(dbPath);
  let canonicalPath = resolved;
  if (fs.existsSync(resolved)) {
    try {
      if (!fs.statSync(resolved).isFile()) {
        throw new WorldStateOwnershipError("World State path is not a file", "invalid_database_path");
      }
      canonicalPath = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
    } catch (cause) {
      if (cause instanceof WorldStateOwnershipError) throw cause;
      throw new WorldStateOwnershipError("Could not resolve World State path", "invalid_database_path", cause);
    }
  } else if (mustExist) {
    throw new WorldStateOwnershipError("World State database does not exist", "database_not_found");
  }
  if ((canonicalPath + ACCESS_SUFFIX).length > 4_096) {
    throw new WorldStateOwnershipError("World State access path is too long", "invalid_database_path");
  }
  return Object.freeze({
    version: "world-state-database-identity-v1",
    canonicalPath,
    pathHash: hashText(canonicalPathKey(canonicalPath)),
  });
}

function accessPaths(canonicalPath) {
  const accessDir = canonicalPath + ACCESS_SUFFIX;
  return Object.freeze({
    accessDir,
    ownerPath: path.join(accessDir, OWNER_FILE),
    barrierPath: path.join(accessDir, BARRIER_FILE),
    leasesDir: path.join(accessDir, LEASE_DIRECTORY),
    writeLeasePath: path.join(accessDir, WRITE_SLOT_FILE),
  });
}

function ensureAccessArea(canonicalPath) {
  const paths = accessPaths(canonicalPath);
  try {
    fs.mkdirSync(paths.accessDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(paths.leasesDir, { recursive: true, mode: 0o700 });
  } catch (cause) {
    throw new WorldStateOwnershipError("Could not establish World State access area", "access_area_failed", cause);
  }
  return paths;
}

function cleanupAccessArea(paths) {
  try {
    if (!fs.existsSync(paths.accessDir)) return;
    if (fs.existsSync(paths.ownerPath) || fs.existsSync(paths.barrierPath) || fs.existsSync(paths.writeLeasePath)) return;
    if (fs.existsSync(paths.leasesDir) && fs.readdirSync(paths.leasesDir).length === 0) {
      fs.rmdirSync(paths.leasesDir);
    }
    if (fs.readdirSync(paths.accessDir).length === 0) fs.rmdirSync(paths.accessDir);
  } catch {
    // Cleanup is best-effort only. Residue is intentionally never reclaimed as authority.
  }
}

function readLeases(paths) {
  const leases = [];
  if (fs.existsSync(paths.writeLeasePath)) {
    const value = readBoundedJson(paths.writeLeasePath, "access_lease_invalid");
    if (!value || value.version !== WORLD_STATE_ACCESS_LEASE_VERSION
      || value.kind !== "write"
      || value.databasePathHash === undefined
      || typeof value.databasePathHash !== "string"
      || !OWNER_ID.test(value.leaseId)
      || !Number.isInteger(value.acquiredAtUnix) || value.acquiredAtUnix < 0
      || (value.ownerId !== null && !OWNER_ID.test(value.ownerId))) {
      throw recoveryRequired("World State write lease is malformed");
    }
    leases.push(value);
  }

  if (!fs.existsSync(paths.leasesDir)) return leases;
  const names = fs.readdirSync(paths.leasesDir).sort();
  for (const name of names) {
    const match = name.match(READ_LEASE_FILE);
    if (!match) throw recoveryRequired("Unrecognized World State access lease residue");
    const value = readBoundedJson(path.join(paths.leasesDir, name), "access_lease_invalid");
    if (!value || value.version !== WORLD_STATE_ACCESS_LEASE_VERSION
      || value.kind !== "read" || value.leaseId !== match[1]
      || value.databasePathHash === undefined
      || typeof value.databasePathHash !== "string"
      || !OWNER_ID.test(value.leaseId)
      || !Number.isInteger(value.acquiredAtUnix) || value.acquiredAtUnix < 0
      || (value.ownerId !== null && !OWNER_ID.test(value.ownerId))) {
      throw recoveryRequired("World State read lease is malformed");
    }
    leases.push(value);
  }
  return leases;
}

function readOwner(filePath, target) {
  const value = readBoundedJson(filePath, "owner_record_invalid");
  if (!value || value.version !== WORLD_STATE_OWNERSHIP_VERSION
    || value.database?.version !== target.version
    || value.database?.canonicalPath !== target.canonicalPath
    || value.database?.pathHash !== target.pathHash
    || !OWNER_ID.test(value.ownerId || "")
    || !Number.isInteger(value.generation) || value.generation < 0
    || !SHA256.test(value.initialReplayDigest || "")
    || !SHA256.test(value.expectedReplayDigest || "")
    || !Number.isInteger(value.acquiredAtUnix) || value.acquiredAtUnix < 0
    || !SHA256.test(value.proofVerifier || "")) {
    throw recoveryRequired("World State owner record is invalid");
  }
  return value;
}

function readBarrier(filePath, target) {
  const value = readBoundedJson(filePath, "publication_barrier_invalid");
  if (!value || value.version !== WORLD_STATE_PUBLICATION_BARRIER_VERSION
    || ![PUBLICATION_BARRIER_PURPOSE, OWNED_GENERATION_ADVANCE_BARRIER_PURPOSE].includes(value.purpose)
    || value.databasePathHash !== target.pathHash
    || !OWNER_ID.test(value.barrierId || "")
    || !OWNER_ID.test(value.ownerId || "")
    || !Number.isInteger(value.ownerGeneration) || value.ownerGeneration < 0
    || !SHA256.test(value.expectedReplayDigest || "")
    || !["acquiring", "ready"].includes(value.state)
    || !Number.isInteger(value.createdAtUnix) || value.createdAtUnix < 0) {
    throw recoveryRequired("World State publication barrier is invalid");
  }
  if (value.purpose === PUBLICATION_BARRIER_PURPOSE && value.targetReplayDigest !== undefined) {
    throw recoveryRequired("Publication barrier unexpectedly contains a successor-generation target");
  }
  if (value.purpose === OWNED_GENERATION_ADVANCE_BARRIER_PURPOSE
    && !SHA256.test(value.targetReplayDigest || "")) {
    throw recoveryRequired("Owned generation barrier lacks a valid successor-generation target");
  }
  if (value.state === "ready") {
    if (!SHA256.test(value.verifiedReplayDigest || "")) {
      throw recoveryRequired("Ready publication barrier lacks verified generation evidence");
    }
    const expectedVerifiedDigest = value.purpose === PUBLICATION_BARRIER_PURPOSE
      ? value.expectedReplayDigest
      : value.targetReplayDigest;
    if (value.verifiedReplayDigest !== expectedVerifiedDigest) {
      throw recoveryRequired("Ready quiescence barrier verification does not match its purpose-bound generation");
    }
  }
  return value;
}

function requireExactOwner(paths, target, ownerProof) {
  if (!fs.existsSync(paths.ownerPath)) {
    throw new WorldStateOwnershipError("World State is not owned", "owner_not_established");
  }
  const owner = readOwner(paths.ownerPath, target);
  verifyOwnerProof(owner, target, ownerProof);
  return owner;
}

function verifyOwnerProof(owner, target, ownerProof) {
  if (!ownerProof || ownerProof.version !== WORLD_STATE_OWNER_PROOF_VERSION
    || ownerProof.ownerId !== owner.ownerId
    || typeof ownerProof.secret !== "string" || !PROOF_SECRET.test(ownerProof.secret)) {
    throw new WorldStateOwnershipError("Exact World State owner proof is required", "owner_proof_invalid");
  }
  const candidate = ownerProofVerifier(target.canonicalPath, owner.ownerId, ownerProof.secret);
  const expectedBytes = Buffer.from(owner.proofVerifier, "hex");
  const candidateBytes = Buffer.from(candidate, "hex");
  if (expectedBytes.length !== candidateBytes.length || !timingSafeEqual(expectedBytes, candidateBytes)) {
    throw new WorldStateOwnershipError("Exact World State owner proof is required", "owner_proof_invalid");
  }
}

function requireBarrier(paths, target, owner, barrierId, requiredState, requiredPurpose = PUBLICATION_BARRIER_PURPOSE) {
  if (!fs.existsSync(paths.barrierPath)) {
    throw new WorldStateOwnershipError("Publication barrier is not established", "publication_barrier_required");
  }
  const barrier = readBarrier(paths.barrierPath, target);
  if (barrier.ownerId !== owner.ownerId || barrier.ownerGeneration !== owner.generation
    || barrier.expectedReplayDigest !== owner.expectedReplayDigest
    || barrier.barrierId !== barrierId
    || (requiredState !== null && barrier.state !== requiredState)
    || (requiredPurpose !== null && barrier.purpose !== requiredPurpose)) {
    throw recoveryRequired("Publication barrier does not match current ownership generation");
  }
  return barrier;
}

function requireZeroAccessLeases(paths) {
  if (readLeases(paths).length !== 0) {
    throw new WorldStateOwnershipError("Production handles are not quiescent", "publication_quiescence_unavailable");
  }
}

function countActiveIngestionLocks(dbPath) {
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
    db.exec("PRAGMA query_only = ON; BEGIN");
    const value = Number(db.prepare("SELECT COUNT(*) AS count FROM ingestion_lock").get().count);
    db.exec("COMMIT");
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("invalid ingestion lock count");
    return value;
  } catch (cause) {
    try { db?.exec("ROLLBACK"); } catch {}
    throw recoveryRequired("Could not establish ingestion lock quiescence", cause);
  } finally {
    db?.close();
  }
}

async function inspectCanonicalReplayGeneration({
  dbPath,
  ownerProof = null,
  publicationBarrierId = null,
} = {}) {
  const { verifyReplay } = await import("./replay.js");
  return verifyReplay(dbPath, {
    ownerProof,
    publicationBarrierId,
  });
}

function requireGenerationEvidence(value) {
  if (!value || typeof value !== "object" || value.matched !== true || !SHA256.test(value.actualDigest || "")) {
    throw recoveryRequired("Production replay generation evidence is invalid");
  }
}

function ownerProofVerifier(canonicalPath, ownerId, secret) {
  return hashText(`jarvis:world-state-owner-proof:v1\0${canonicalPathKey(canonicalPath)}\0${ownerId}\0${secret}`);
}

function canonicalPathKey(value) {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function readBoundedJson(filePath, code) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 2 || stat.size > MAX_JSON_BYTES) {
      throw new Error("invalid bounded JSON artifact");
    }
    const value = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid JSON object");
    return value;
  } catch (cause) {
    throw new WorldStateOwnershipError("World State access evidence is invalid", code, cause);
  }
}

function writeExclusiveJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
}

function replaceJson(filePath, value) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r+", 0o600);
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, `${JSON.stringify(value)}\n`, { encoding: "utf8" });
    fs.fsyncSync(fd);
  } catch (cause) {
    throw recoveryRequired("Could not update World State ownership evidence", cause);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function removeExactOwner(filePath, ownerId) {
  const target = { version: "world-state-database-identity-v1", canonicalPath: "", pathHash: "" };
  let current;
  try {
    current = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (cause) {
    throw recoveryRequired("Could not verify owner evidence before removal", cause);
  }
  if (current?.ownerId !== ownerId) throw recoveryRequired("Owner evidence changed before removal");
  fs.unlinkSync(filePath);
}

function removeExactBarrier(filePath, barrierId) {
  let current;
  try {
    current = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (cause) {
    throw recoveryRequired("Could not verify publication barrier before removal", cause);
  }
  if (current?.barrierId !== barrierId) throw recoveryRequired("Publication barrier changed before removal");
  fs.unlinkSync(filePath);
}

function removeExactLease(filePath, leaseId) {
  let current;
  try {
    current = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (cause) {
    throw recoveryRequired("Could not verify access lease before removal", cause);
  }
  if (current?.leaseId !== leaseId) throw recoveryRequired("Access lease changed before removal");
  fs.unlinkSync(filePath);
}

function requireDigest(value, field) {
  if (typeof value !== "string" || !SHA256.test(value)) {
    throw new WorldStateOwnershipError(`${field} must be a lowercase SHA-256 digest`, "invalid_generation_digest");
  }
}

function requireUnix(value, field) {
  if (!Number.isInteger(value) || value < 0) {
    throw new WorldStateOwnershipError(`${field} must be a non-negative integer`, "invalid_ownership_time");
  }
}

// Only the process monotonic clock measures quiescence elapsed time. The
// separately injected nowMs is reserved for durable UTC evidence.
function finiteMonotonicNow(monotonicNowMs, previous = null) {
  const value = monotonicNowMs();
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0
    || !Number.isSafeInteger(Math.trunc(value))
    || (previous !== null && value < previous)) {
    throw new WorldStateOwnershipError(
      "Publication monotonic clock is invalid or reversed",
      "invalid_publication_wait",
    );
  }
  return value;
}

async function awaitOwnedQuiescence({
  paths, target, ownerProof, barrierId, purpose, maxWaitMs,
  monotonicNowMs, wait, timeoutMessage,
}) {
  let observed = null;
  try {
    // A fresh sample starts the *elapsed* domain only after the barrier
    // exists. Never serialize this monotonic reading in durable UTC fields.
    const startedAt = finiteMonotonicNow(monotonicNowMs);
    observed = startedAt;
    let waitedForReader = false;
    while (true) {
      const current = finiteMonotonicNow(monotonicNowMs, observed);
      const elapsed = current - startedAt;
      if (!Number.isFinite(elapsed) || elapsed < 0
        || !Number.isSafeInteger(Math.trunc(elapsed))) {
        throw new WorldStateOwnershipError("Publication elapsed clock is invalid", "invalid_publication_wait");
      }

      // Once a reader was observed, timeout equality wins even if it
      // released concurrently: elapsed deadline is never silently extended.
      if (waitedForReader && elapsed >= maxWaitMs) {
        throw new WorldStateOwnershipError(timeoutMessage, "publication_quiescence_unavailable");
      }
      const leases = readLeases(paths);
      if (leases.length === 0) return;
      if (elapsed >= maxWaitMs) {
        throw new WorldStateOwnershipError(timeoutMessage, "publication_quiescence_unavailable");
      }

      const remaining = maxWaitMs - elapsed;
      const pause = Math.min(25, Math.max(1, remaining));
      await wait(pause);
      const afterWait = finiteMonotonicNow(monotonicNowMs, current);
      if (afterWait <= current) {
        // A fake clock that does not advance must not spin without bound.
        // Genuine performance.now() advances across a nonzero async wait.
        throw new WorldStateOwnershipError(
          "Publication monotonic clock made no progress during the wait",
          "invalid_publication_wait",
        );
      }
      observed = afterWait;
      waitedForReader = true;
    }
  } catch (error) {
    if (!(error instanceof WorldStateOwnershipError)
      || !["invalid_publication_wait", "publication_quiescence_unavailable"].includes(error.code)) {
      // Malformed leases, foreign changes or other evidence ambiguity are
      // intentionally kept as recovery residue.
      throw error;
    }
    try {
      // Clear only the exact acquiring barrier of the same owner, generation,
      // replay digest, purpose and ID. On ANY mismatch preserve residue.
      const currentOwner = requireExactOwner(paths, target, ownerProof);
      requireBarrier(paths, target, currentOwner, barrierId, "acquiring", purpose);
      removeExactBarrier(paths.barrierPath, barrierId);
      cleanupAccessArea(paths);
    } catch (cause) {
      throw recoveryRequired("Publication clock/refusal barrier could not be safely cleared", cause);
    }
    throw error;
  }
}

function finiteNow(nowMs) {
  const value = nowMs();
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0
    || !Number.isSafeInteger(Math.floor(value / 1_000))) {
    throw new WorldStateOwnershipError("Publication clock is invalid", "invalid_publication_wait");
  }
  return value;
}

function hashText(value) {
  return createHash("sha256").update(value).digest("hex");
}

function recoveryRequired(message, cause) {
  return new WorldStateOwnershipError(message, "recovery_required", cause);
}

function defaultWait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
