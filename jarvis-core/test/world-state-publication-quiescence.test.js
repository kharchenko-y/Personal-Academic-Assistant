import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { durableNonGmailDigest } from "../src/academic/gmail-readonly-stage-digest.js";
import { verifyGmailReadonlyWorldState } from "../src/academic/gmail-readonly-world-state-verifier.js";
import { executeGmailReadonlyProductionPromotion } from "../src/academic/gmail-readonly-production-promotion.js";
import { executeGoogleCalendarProductionPromotion } from "../src/academic/google-calendar-production-promotion.js";
import { openReadOnlySnapshotGuard } from "../src/read-only-snapshot-guard.js";
import { openReadOnlyStore } from "../src/read-only-store.js";
import { verifyReplay } from "../src/replay.js";
import { openStore } from "../src/store.js";
import {
  abortWorldStatePublication,
  acquireWorldStateOwnership,
  completeWorldStatePublication,
  establishWorldStatePublicationBarrier,
  assertWorldStatePublicationReady,
  inspectWorldStateAccess,
  releaseWorldStateOwnership,
} from "../src/world-state-access-ownership.js";

test("publication barrier denies new true readers and expanded direct Gmail readers", async (t) => {
  const fixture = createFixture(t, "deny-readers");
  const owner = await own(fixture, 100);
  const barrier = await readyBarrier(fixture, owner);

  assert.throws(() => openReadOnlyStore(fixture.dbPath), { code: "database_read_failed" });
  assert.throws(() => openReadOnlySnapshotGuard(fixture.dbPath), { code: "database_read_failed" });
  assert.throws(() => durableNonGmailDigest(fixture.dbPath), { code: "non_gmail_digest_failed" });
  assert.throws(
    () => verifyGmailReadonlyWorldState({ dbPath: fixture.dbPath, account: "gmail.test" }),
    { code: "gmail_world_state_read_failed" },
  );

  await abortWorldStatePublication({
    dbPath: fixture.dbPath,
    ownerProof: owner.ownerProof,
    publicationBarrierId: barrier.barrierId,
  });
  await releaseWorldStateOwnership({
    dbPath: fixture.dbPath,
    ownerProof: owner.ownerProof,
    finalReplayDigest: fixture.digest,
    maxWaitMs: 0,
  });
});

test("existing reader prevents publication until deterministic bounded refusal without force-close or deletion", async (t) => {
  const fixture = createFixture(t, "bounded-quiescence");
  const owner = await own(fixture, 200);
  const reader = openReadOnlyStore(fixture.dbPath);

  const accessDir = `${fixture.dbPath}.acq-access`;
  const leasesDir = path.join(accessDir, "leases");
  const leaseName = fs.readdirSync(leasesDir).find((name) => name.startsWith("read-"));
  const leasePath = path.join(leasesDir, leaseName);
  const leaseRecord = JSON.parse(fs.readFileSync(leasePath, "utf8"));
  leaseRecord.acquiredAtUnix = 0;
  fs.writeFileSync(leasePath, `${JSON.stringify(leaseRecord)}\n`);

  let monotonic = 0;
  await assert.rejects(
    establishWorldStatePublicationBarrier({
      dbPath: fixture.dbPath,
      ownerProof: owner.ownerProof,
      maxWaitMs: 5_000,
      nowMs: () => 1_800_000_000_000,
      monotonicNowMs: () => monotonic,
      wait: async (milliseconds) => { monotonic += milliseconds; },
    }),
    { code: "publication_quiescence_unavailable" },
  );

  assert.equal(fs.existsSync(leasePath), true, "old lease must not be reclaimed by age");
  assert.equal(reader.integrityCheck(), "ok", "reader must not be force-closed");
  assert.equal(inspectWorldStateAccess(fixture.dbPath).publication, null);
  reader.close();

  await releaseWorldStateOwnership({
    dbPath: fixture.dbPath,
    ownerProof: owner.ownerProof,
    finalReplayDigest: fixture.digest,
    maxWaitMs: 0,
  });
});

test("F9 publication barrier times out at the monotonic deadline under either one-hour UTC jump", async (t) => {
  for (const direction of [-1, 1]) {
    const fixture = createFixture(t, "pub-wall-jump-" + direction);
    const owner = await own(fixture, 201);
    const reader = openReadOnlyStore(fixture.dbPath);
    const barrierPath = fixture.dbPath + ".acq-access/publication.json";
    const initialUtcMs = 1_800_000_000_000;
    let wall = initialUtcMs;
    let monotonic = 400;
    let waits = 0;
    await assert.rejects(establishWorldStatePublicationBarrier({
      dbPath: fixture.dbPath,
      ownerProof: owner.ownerProof,
      maxWaitMs: 75,
      nowMs: () => wall,
      monotonicNowMs: () => monotonic,
      wait: async (duration) => {
        waits += 1;
        const record = JSON.parse(fs.readFileSync(barrierPath, "utf8"));
        assert.equal(record.createdAtUnix, initialUtcMs / 1_000);
        assert.equal(record.state, "acquiring");
        assert.equal(record.ownerId, owner.ownerId);
        if (waits === 1) wall += direction * 3_600_000;
        monotonic += duration;
      },
    }), { code: "publication_quiescence_unavailable" });
    assert.equal(waits, 3, "three 25ms monotonic waits must be sufficient");
    assert.equal(monotonic, 475);
    assert.equal(inspectWorldStateAccess(fixture.dbPath).publication, null);
    assert.equal(inspectWorldStateAccess(fixture.dbPath).owner.ownerId, owner.ownerId);
    assert.deepEqual(inspectWorldStateAccess(fixture.dbPath).leases.map(x => x.kind), ["read"]);
    assert.equal(reader.integrityCheck(), "ok", "publication must never force-close reader");
    reader.close();
    await releaseWorldStateOwnership({
      dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
      finalReplayDigest: fixture.digest, maxWaitMs: 0,
    });
  }
});

test("F9 publication barrier fails closed on bad or reversed monotonic observations", async (t) => {
  for (const [label, samples] of [
    ["reverse", [500, 499]],
    ["nan", [500, NaN]],
    ["infinity", [500, Infinity]],
    ["negative", [500, -1]],
    ["string", [500, "501"]],
  ]) {
    const fixture = createFixture(t, "pub-invalid-" + label);
    const owner = await own(fixture, 202);
    let index = 0;
    await assert.rejects(establishWorldStatePublicationBarrier({
      dbPath: fixture.dbPath, ownerProof: owner.ownerProof, maxWaitMs: 50,
      nowMs: () => 1_800_000_000_000,
      monotonicNowMs: () => samples[Math.min(index++, samples.length - 1)],
      wait: async () => { throw new Error("unexpected wait"); },
    }), { code: "invalid_publication_wait" });
    assert.equal(inspectWorldStateAccess(fixture.dbPath).publication, null);
    assert.equal(inspectWorldStateAccess(fixture.dbPath).owner.ownerId, owner.ownerId);
    await releaseWorldStateOwnership({
      dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
      finalReplayDigest: fixture.digest, maxWaitMs: 0,
    });
  }
});

test("F9 publication barrier rejects invalid injector and nonadvancing fake clocks without loops", async (t) => {
  const fixture = createFixture(t, "pub-stall");
  const owner = await own(fixture, 203);
  await assert.rejects(establishWorldStatePublicationBarrier({
    dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
    monotonicNowMs: 123, maxWaitMs: 50,
  }), { code: "invalid_publication_wait" });
  assert.equal(inspectWorldStateAccess(fixture.dbPath).publication, null);

  const reader = openReadOnlyStore(fixture.dbPath);
  let waits = 0;
  await assert.rejects(establishWorldStatePublicationBarrier({
    dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
    monotonicNowMs: () => 100, nowMs: () => 1_800_000_000_000,
    maxWaitMs: 50, wait: async () => { waits += 1; },
  }), { code: "invalid_publication_wait" });
  assert.equal(waits, 1, "frozen monotonic clock must not spin");
  assert.equal(reader.integrityCheck(), "ok");
  assert.equal(inspectWorldStateAccess(fixture.dbPath).publication, null);
  reader.close();
  await releaseWorldStateOwnership({
    dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
    finalReplayDigest: fixture.digest, maxWaitMs: 0,
  });
});

test("F9 publication equality expires even when blocked reader exits at deadline", async (t) => {
  const fixture = createFixture(t, "pub-equality");
  const owner = await own(fixture, 204);
  const reader = openReadOnlyStore(fixture.dbPath);
  let monotonic = 1_000;
  let waits = 0;
  await assert.rejects(establishWorldStatePublicationBarrier({
    dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
    maxWaitMs: 25, monotonicNowMs: () => monotonic,
    nowMs: () => 1_800_000_000_000,
    wait: async (ms) => { waits++; monotonic += ms; reader.close(); },
  }), { code: "publication_quiescence_unavailable" });
  assert.equal(waits, 1);
  assert.equal(monotonic, 1_025);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).publication, null);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).leases.length, 0);
  await releaseWorldStateOwnership({
    dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
    finalReplayDigest: fixture.digest, maxWaitMs: 0,
  });
});

test("F9 publication success records separate fresh durable UTC timestamps, never monotonic ticks", async (t) => {
  const fixture = createFixture(t, "pub-fresh-utc");
  const owner = await own(fixture, 205);
  const wallSamples = [1_800_000_010_000, 1_800_000_012_000];
  let wallCalls = 0;
  const barrier = await establishWorldStatePublicationBarrier({
    dbPath: fixture.dbPath, ownerProof: owner.ownerProof, maxWaitMs: 0,
    nowMs: () => wallSamples[wallCalls++],
    monotonicNowMs: () => 17,
    wait: async () => { throw new Error("maxWait=0 must not wait without leases"); },
  });
  const record = JSON.parse(fs.readFileSync(fixture.dbPath + ".acq-access/publication.json", "utf8"));
  assert.equal(wallCalls, 2);
  assert.equal(record.createdAtUnix, wallSamples[0] / 1_000);
  assert.equal(record.readyAtUnix, wallSamples[1] / 1_000);
  assert.equal(record.verifiedReplayDigest, fixture.digest);
  assert.notEqual(record.readyAtUnix, 17);
  assert.equal(record.state, "ready");
  await abortWorldStatePublication({
    dbPath: fixture.dbPath, ownerProof: owner.ownerProof, publicationBarrierId: barrier.barrierId,
  });
  await releaseWorldStateOwnership({
    dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
    finalReplayDigest: fixture.digest, maxWaitMs: 0,
  });
});

test("F9 publication cannot clean up a foreign changed barrier after clock fault", async (t) => {
  const fixture = createFixture(t, "pub-foreign-barrier");
  const owner = await own(fixture, 206);
  const reader = openReadOnlyStore(fixture.dbPath);
  const barrierPath = fixture.dbPath + ".acq-access/publication.json";
  let monotonic = 500;
  await assert.rejects(establishWorldStatePublicationBarrier({
    dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
    maxWaitMs: 25, nowMs: () => 1_800_000_000_000,
    monotonicNowMs: () => monotonic,
    wait: async (ms) => {
      const existing = JSON.parse(fs.readFileSync(barrierPath, "utf8"));
      existing.barrierId = "00000000-0000-4000-8000-000000000000";
      fs.writeFileSync(barrierPath, JSON.stringify(existing) + "\n");
      monotonic -= ms;
    },
  }), { code: "recovery_required" });
  assert.equal(inspectWorldStateAccess(fixture.dbPath).publication.barrierId,
    "00000000-0000-4000-8000-000000000000");
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner.ownerId, owner.ownerId);
  assert.equal(reader.integrityCheck(), "ok");
  reader.close();
});

test("verified publication advances owned generation before barrier release", async (t) => {
  const fixture = createFixture(t, "generation");
  const owner = await own(fixture, 300);
  const barrier = await readyBarrier(fixture, owner);

  const completed = await completeWorldStatePublication({
    dbPath: fixture.dbPath,
    ownerProof: owner.ownerProof,
    publicationBarrierId: barrier.barrierId,
    nextReplayDigest: fixture.digest,
  });
  assert.equal(completed.generation, 1);

  const state = inspectWorldStateAccess(fixture.dbPath);
  assert.equal(state.owner.generation, 1);
  assert.equal(state.owner.expectedReplayDigest, fixture.digest);
  assert.equal(state.publication, null);

  await releaseWorldStateOwnership({
    dbPath: fixture.dbPath,
    ownerProof: owner.ownerProof,
    finalReplayDigest: fixture.digest,
    maxWaitMs: 0,
  });
});

test("generation mismatch ignores caller-supplied fake inspector and remains fail-closed", async (t) => {
  const fixture = createFixture(t, "generation-mismatch");
  const owner = await own(fixture, 400);
  const observedAt = new Date(1_800_000_300 * 1000).toISOString();
  const store = openStore(fixture.dbPath, { ownerProof: owner.ownerProof });
  try {
    store.startRun({
      id: "publication-mismatch-run",
      triggerName: "publication-mismatch",
      sourceType: "vu_moodle",
      sourceAccount: "emokymai.vu.lt",
      scope: "active_courses",
      operationMode: "read_only",
      startedAt: observedAt,
    });
    store.commitCompleteScope({
      runId: "publication-mismatch-run",
      sourceType: "vu_moodle",
      sourceAccount: "emokymai.vu.lt",
      scope: "active_courses",
      observedAt,
      cursor: { changed: true },
      events: [],
    });
    store.finishRun({
      id: "publication-mismatch-run",
      status: "verified",
      finishedAt: observedAt,
    });
  } finally {
    store.close();
  }
  const changed = verifyReplay(fixture.dbPath);
  assert.notEqual(changed.actualDigest, fixture.digest);

  await assert.rejects(
    establishWorldStatePublicationBarrier({
      dbPath: fixture.dbPath,
      ownerProof: owner.ownerProof,
      inspectGeneration: async () => ({ matched: true, actualDigest: fixture.digest }),
      maxWaitMs: 0,
    }),
    { code: "recovery_required" },
  );

  const state = inspectWorldStateAccess(fixture.dbPath);
  assert.equal(state.owner.ownerId, owner.ownerId);
  assert.equal(state.publication.state, "acquiring");
});

test("Calendar and Gmail promotion cannot bypass an active owner without exact proof and ready barrier", async (t) => {
  const fixture = createFixture(t, "promotion-proof");
  const owner = await own(fixture, 500);
  const calendarManifest = createCalendarManifest(fixture);
  const gmailManifest = createGmailManifest(fixture);

  assert.throws(
    () => executeGoogleCalendarProductionPromotion({ promotionManifestPath: calendarManifest }),
    { code: "owner_proof_invalid" },
  );
  assert.throws(
    () => executeGmailReadonlyProductionPromotion({ promotionManifestPath: gmailManifest }),
    { code: "owner_proof_invalid" },
  );

  assert.throws(
    () => executeGoogleCalendarProductionPromotion({
      promotionManifestPath: calendarManifest,
      ownerProof: owner.ownerProof,
    }),
    { code: "publication_barrier_required" },
  );
  assert.throws(
    () => executeGmailReadonlyProductionPromotion({
      promotionManifestPath: gmailManifest,
      ownerProof: owner.ownerProof,
    }),
    { code: "publication_barrier_required" },
  );

  await releaseWorldStateOwnership({
    dbPath: fixture.dbPath,
    ownerProof: owner.ownerProof,
    finalReplayDigest: fixture.digest,
    maxWaitMs: 0,
  });
});

test("release crash residue with barrier but no owner blocks reacquisition fail-closed", async (t) => {
  const fixture = createFixture(t, "release-crash-residue");
  const owner = await own(fixture, 525);
  await readyBarrier(fixture, owner);

  const ownerPath = `${fixture.dbPath}.acq-access/owner.json`;
  fs.unlinkSync(ownerPath);

  const residue = inspectWorldStateAccess(fixture.dbPath);
  assert.equal(residue.owner, null);
  assert.ok(residue.publication);

  await assert.rejects(
    acquireWorldStateOwnership({
      dbPath: fixture.dbPath,
      initialReplayDigest: fixture.digest,
      nowUnix: 526,
    }),
    { code: "recovery_required" },
  );
  assert.throws(() => openReadOnlyStore(fixture.dbPath), { code: "database_read_failed" });
});

test("owner generation update with an old ready barrier remains recovery_required", async (t) => {
  const fixture = createFixture(t, "owner-barrier-generation-residue");
  const owner = await own(fixture, 550);
  const barrier = await readyBarrier(fixture, owner);

  const ownerPath = `${fixture.dbPath}.acq-access/owner.json`;
  const ownerRecord = JSON.parse(fs.readFileSync(ownerPath, "utf8"));
  ownerRecord.generation += 1;
  fs.writeFileSync(ownerPath, `${JSON.stringify(ownerRecord)}\n`);

  assert.throws(
    () => assertWorldStatePublicationReady({
      dbPath: fixture.dbPath,
      ownerProof: owner.ownerProof,
      publicationBarrierId: barrier.barrierId,
    }),
    { code: "recovery_required" },
  );
  assert.throws(
    () => openStore(fixture.dbPath, { ownerProof: owner.ownerProof }),
    { code: "publication_barrier_active" },
  );
});

test("generation-advance barrier residue cannot be reused as publication complete or abort authority", async (t) => {
  const fixture = createFixture(t, "purpose-residue");
  const owner = await own(fixture, 575);
  const barrier = await readyBarrier(fixture, owner);
  const barrierPath = `${fixture.dbPath}.acq-access/publication.json`;
  const record = JSON.parse(fs.readFileSync(barrierPath, "utf8"));
  const successor = fixture.digest === "f".repeat(64) ? "e".repeat(64) : "f".repeat(64);
  record.purpose = "owned_generation_advance";
  record.targetReplayDigest = successor;
  record.verifiedReplayDigest = successor;
  fs.writeFileSync(barrierPath, `${JSON.stringify(record)}\n`);

  assert.throws(
    () => assertWorldStatePublicationReady({
      dbPath: fixture.dbPath,
      ownerProof: owner.ownerProof,
      publicationBarrierId: barrier.barrierId,
    }),
    { code: "recovery_required" },
  );
  await assert.rejects(
    completeWorldStatePublication({
      dbPath: fixture.dbPath,
      ownerProof: owner.ownerProof,
      publicationBarrierId: barrier.barrierId,
      nextReplayDigest: successor,
    }),
    { code: "recovery_required" },
  );
  await assert.rejects(
    abortWorldStatePublication({
      dbPath: fixture.dbPath,
      ownerProof: owner.ownerProof,
      publicationBarrierId: barrier.barrierId,
    }),
    { code: "recovery_required" },
  );
});

test("MCP remains directly free of ownership, acquisition and provider imports", () => {
  const core = path.join(import.meta.dirname, "..", "src");
  const mcpDir = path.join(core, "mcp");
  for (const name of [
    "academic-refresh-contract.js",
    "academic-refresh-config.js",
    "academic-refresh-runtime.js",
    "academic-refresh-worker.js",
    "academic-refresh-server.js",
  ]) {
    const source = fs.readFileSync(path.join(mcpDir, name), "utf8");
    assert.doesNotMatch(source, /world-state-access-ownership/);
    assert.doesNotMatch(source, /academic-acquisition/i);
    assert.doesNotMatch(source, /connectors\//);
  }
  const ownership = fs.readFileSync(path.join(core, "world-state-access-ownership.js"), "utf8");
  assert.doesNotMatch(ownership, /connectors\//);
  assert.doesNotMatch(ownership, /oauth/i);
  assert.doesNotMatch(ownership, /mcp\//i);

  const localGate = fs.readFileSync(
    path.join(import.meta.dirname, "..", "..", "scripts", "gates", "local-world-state.mjs"),
    "utf8",
  );
  assert.match(localGate, /acquireWorldStateReadLease/);
});

async function readyBarrier(fixture, owner) {
  return establishWorldStatePublicationBarrier({
    dbPath: fixture.dbPath,
    ownerProof: owner.ownerProof,
    maxWaitMs: 0,
  });
}

function createFixture(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jarvis-acq1a-pub-${label}-`));
  const dbPath = path.join(dir, "world-state.sqlite");
  const store = openStore(dbPath);
  store.close();
  const replay = verifyReplay(dbPath);
  assert.equal(replay.matched, true);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, dbPath, digest: replay.actualDigest };
}

async function own(fixture, nowUnix) {
  return acquireWorldStateOwnership({
    dbPath: fixture.dbPath,
    initialReplayDigest: fixture.digest,
    nowUnix,
  });
}

function createCalendarManifest(fixture) {
  const paths = artifactPaths(fixture, "calendar");
  touchArtifacts(paths);
  const digest = "a".repeat(64);
  const manifest = {
    version: "google-calendar-production-promotion-v1",
    schemaVersion: 3,
    account: "default",
    sourcePath: fixture.dbPath,
    stagePath: paths.stage,
    stageManifestPath: paths.stageManifest,
    backupPath: paths.backup,
    candidatePath: paths.candidate,
    originalArchivePath: paths.archive,
    failedCandidatePath: paths.failed,
    sourceExpectedDigest: digest,
    sourceActualDigest: digest,
    sourceDurableFingerprint: digest,
    stageExpectedDigest: digest,
    stageActualDigest: digest,
    backupExpectedDigest: digest,
    backupActualDigest: digest,
    candidateExpectedDigest: digest,
    candidateActualDigest: digest,
    nonCalendarDigest: digest,
  };
  fs.writeFileSync(paths.manifest, JSON.stringify(manifest));
  return paths.manifest;
}

function createGmailManifest(fixture) {
  const paths = artifactPaths(fixture, "gmail");
  touchArtifacts(paths);
  const digest = "b".repeat(64);
  const manifest = {
    version: "gmail-readonly-production-promotion-v1",
    schemaVersion: 3,
    account: "gmail.test",
    sourcePath: fixture.dbPath,
    stagePath: paths.stage,
    stageManifestPath: paths.stageManifest,
    backupPath: paths.backup,
    candidatePath: paths.candidate,
    originalArchivePath: paths.archive,
    failedCandidatePath: paths.failed,
    sourceExpectedDigest: digest,
    sourceActualDigest: digest,
    sourceDurableFingerprint: digest,
    stageExpectedDigest: digest,
    stageActualDigest: digest,
    backupExpectedDigest: digest,
    backupActualDigest: digest,
    candidateExpectedDigest: digest,
    candidateActualDigest: digest,
    nonGmailDigest: digest,
    gmailEvidenceDigest: digest,
    entityCount: 0,
    receiptCount: 0,
    healthCount: 0,
    healthState: "healthy",
    zeroMatchingMessages: true,
  };
  fs.writeFileSync(paths.manifest, JSON.stringify(manifest));
  return paths.manifest;
}

function artifactPaths(fixture, name) {
  return {
    stage: path.join(fixture.dir, `${name}-stage.sqlite`),
    stageManifest: path.join(fixture.dir, `${name}-stage.json`),
    backup: path.join(fixture.dir, `${name}-backup.sqlite`),
    candidate: path.join(fixture.dir, `${name}-candidate.sqlite`),
    archive: path.join(fixture.dir, `${name}-archive.sqlite`),
    failed: path.join(fixture.dir, `${name}-failed.sqlite`),
    manifest: path.join(fixture.dir, `${name}-promotion.json`),
  };
}

function touchArtifacts(paths) {
  fs.writeFileSync(paths.stage, "");
  fs.writeFileSync(paths.stageManifest, "{}");
  fs.writeFileSync(paths.backup, "");
  fs.writeFileSync(paths.candidate, "");
}
