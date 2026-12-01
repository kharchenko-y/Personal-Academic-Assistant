import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { createVerifiedSnapshot } from "../src/backup.js";
import { canonicalJson, sha256 } from "../src/canonical.js";
import { openReadOnlyStore } from "../src/read-only-store.js";
import { rebuildReplay, verifyReplay } from "../src/replay.js";
import { openStore } from "../src/store.js";
import { computeWorldStateDurableFingerprint } from "../src/world-state-durable-fingerprint.js";
import {
  acquireWorldStateOwnership,
  advanceWorldStateOwnedGeneration,
  inspectWorldStateAccess,
  releaseWorldStateOwnership,
  WorldStateOwnershipError,
} from "../src/world-state-access-ownership.js";

if (process.env.ACQ1A_CRASH_CHILD === "true") {
  await acquireWorldStateOwnership({
    dbPath: process.env.ACQ1A_DB_PATH,
    initialReplayDigest: process.env.ACQ1A_REPLAY_DIGEST,
    nowUnix: 600,
  });
  process.exit(0);
}

if (process.env.ACQ1A_HOLD_OWNER_CHILD === "true") {
  const owner = await acquireWorldStateOwnership({
    dbPath: process.env.ACQ1A_DB_PATH,
    initialReplayDigest: process.env.ACQ1A_REPLAY_DIGEST,
    nowUnix: 700,
  });
  process.stdout.write("owner_ready\n");
  await waitForChildRelease();
  await releaseWorldStateOwnership({
    dbPath: process.env.ACQ1A_DB_PATH,
    ownerProof: owner.ownerProof,
    finalReplayDigest: process.env.ACQ1A_REPLAY_DIGEST,
    maxWaitMs: 0,
  });
  process.exit(0);
}

if (process.env.ACQ1A_HOLD_WRITER_CHILD === "true") {
  const ownerProof = JSON.parse(process.env.ACQ1A_OWNER_PROOF_JSON);
  const store = openStore(process.env.ACQ1A_DB_PATH, { ownerProof });
  process.stdout.write("writer_ready\n");
  await waitForChildRelease();
  store.close();
  process.exit(0);
}

if (process.env.ACQ1A_HOLD_READER_CHILD === "true") {
  const reader = openReadOnlyStore(process.env.ACQ1A_DB_PATH);
  process.stdout.write("reader_ready\n");
  await waitForChildRelease();
  reader.close();
  process.exit(0);
}

test("only one owner is admitted and raw owner proof is never persisted", async (t) => {
  const fixture = createFixture(t, "owner");
  const owner = await acquireWorldStateOwnership({
    dbPath: fixture.dbPath,
    initialReplayDigest: fixture.digest,
    nowUnix: 100,
  });

  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner.ownerId, owner.ownerId);
  await assert.rejects(
    acquireWorldStateOwnership({
      dbPath: fixture.dbPath,
      initialReplayDigest: fixture.digest,
      nowUnix: 101,
    }),
    { code: "recovery_required" },
  );

  const persisted = fs.readFileSync(`${fixture.dbPath}.acq-access/owner.json`, "utf8");
  assert.equal(persisted.includes(owner.ownerProof.secret), false);

  await releaseOwned(fixture, owner);
});

test("foreign writable store, replay rebuild and backup are blocked under ownership", async (t) => {
  const fixture = createFixture(t, "foreign-writes");
  const owner = await own(fixture, 200);

  assert.throws(
    () => openStore(fixture.dbPath),
    (error) => error instanceof WorldStateOwnershipError && error.code === "owner_proof_invalid",
  );
  assert.throws(() => rebuildReplay(fixture.dbPath), { code: "replay_ownership_conflict" });

  await assert.rejects(
    createVerifiedSnapshot({
      sourcePath: fixture.dbPath,
      targetPath: path.join(fixture.dir, "foreign-backup.sqlite"),
    }),
    { code: "owner_proof_invalid" },
  );

  const ownedStore = openStore(fixture.dbPath, { ownerProof: owner.ownerProof });
  assert.equal(ownedStore.getStatus().integrity, "ok");
  ownedStore.close();

  await releaseOwned(fixture, owner);
});

test("legacy manual ingestion process cannot mutate an owned production store", async (t) => {
  const fixture = createFixture(t, "legacy-ingest");
  const owner = await own(fixture, 300);
  const before = verifyReplay(fixture.dbPath);

  const input = path.join(fixture.dir, "manual.json");
  fs.writeFileSync(input, "[]\n");
  const result = spawnSync(process.execPath, [
    path.join(import.meta.dirname, "..", "src", "cli", "ingest-local-manual-commitments.js"),
    "--apply-local",
    "--file",
    input,
  ], {
    cwd: path.join(import.meta.dirname, ".."),
    env: jarvisEnv(fixture.dbPath),
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  });

  assert.notEqual(result.status, 0);
  assert.equal(result.signal, null);
  const after = verifyReplay(fixture.dbPath);
  assert.equal(after.actualDigest, before.actualDigest);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).leases.length, 0);

  await releaseOwned(fixture, owner);
});

test("real-process duplicate ownership admits exactly one live owner", async (t) => {
  const fixture = createFixture(t, "real-process-owner");
  const holder = spawn(process.execPath, [import.meta.filename], {
    cwd: path.join(import.meta.dirname, ".."),
    env: {
      ...process.env,
      ACQ1A_HOLD_OWNER_CHILD: "true",
      ACQ1A_DB_PATH: fixture.dbPath,
      ACQ1A_REPLAY_DIGEST: fixture.digest,
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  t.after(() => { if (!holder.killed) holder.kill(); });
  await waitForChildToken(holder, "owner_ready");

  const contender = spawnSync(process.execPath, [import.meta.filename], {
    cwd: path.join(import.meta.dirname, ".."),
    env: {
      ...process.env,
      ACQ1A_CRASH_CHILD: "true",
      ACQ1A_DB_PATH: fixture.dbPath,
      ACQ1A_REPLAY_DIGEST: fixture.digest,
    },
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  });
  assert.notEqual(contender.status, 0);
  assert.match(contender.stderr, /recovery_required|ownership/i);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner !== null, true);

  holder.stdin.write("release\n");
  const [code, signal] = await once(holder, "exit");
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
});

test("ownership acquisition rejects a fabricated initial generation before write authority escapes", async (t) => {
  const fixture = createFixture(t, "fabricated-initial-generation");
  const fakeDigest = fixture.digest === "f".repeat(64) ? "e".repeat(64) : "f".repeat(64);

  await assert.rejects(
    acquireWorldStateOwnership({
      dbPath: fixture.dbPath,
      initialReplayDigest: fakeDigest,
      nowUnix: 750,
    }),
    { code: "recovery_required" },
  );

  const residue = inspectWorldStateAccess(fixture.dbPath);
  assert.ok(residue.owner, "failed canonical generation-zero binding must remain fail-closed");
  assert.equal(residue.owner.expectedReplayDigest, fakeDigest);
});

test("real-process exact-proof second writer is denied until the writer slot is released", async (t) => {
  const fixture = createFixture(t, "real-process-writer-slot");
  const owner = await own(fixture, 775);
  const writer = spawn(process.execPath, [import.meta.filename], {
    cwd: path.join(import.meta.dirname, ".."),
    env: {
      ...process.env,
      ACQ1A_HOLD_WRITER_CHILD: "true",
      ACQ1A_DB_PATH: fixture.dbPath,
      ACQ1A_OWNER_PROOF_JSON: JSON.stringify(owner.ownerProof),
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  t.after(() => { if (!writer.killed) writer.kill(); });
  await waitForChildToken(writer, "writer_ready");

  assert.throws(
    () => openStore(fixture.dbPath, { ownerProof: owner.ownerProof }),
    { code: "write_lease_busy" },
  );

  writer.stdin.write("release\n");
  const [code, signal] = await once(writer, "exit");
  assert.equal(signal, null);
  assert.equal(code, 0);

  const second = openStore(fixture.dbPath, { ownerProof: owner.ownerProof });
  second.close();
  await releaseOwned(fixture, owner);
});

test("real-process read lease blocks publication without force-close", async (t) => {
  const fixture = createFixture(t, "real-process-reader");
  const owner = await own(fixture, 800);
  const reader = spawn(process.execPath, [import.meta.filename], {
    cwd: path.join(import.meta.dirname, ".."),
    env: {
      ...process.env,
      ACQ1A_HOLD_READER_CHILD: "true",
      ACQ1A_DB_PATH: fixture.dbPath,
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  t.after(() => { if (!reader.killed) reader.kill(); });
  await waitForChildToken(reader, "reader_ready");
  assert.deepEqual(inspectWorldStateAccess(fixture.dbPath).leases.map((lease) => lease.kind), ["read"]);

  await assert.rejects(
    import("../src/world-state-access-ownership.js").then(({ establishWorldStatePublicationBarrier }) =>
      establishWorldStatePublicationBarrier({
        dbPath: fixture.dbPath,
        ownerProof: owner.ownerProof,
        maxWaitMs: 0,
      })),
    { code: "publication_quiescence_unavailable" },
  );
  assert.equal(reader.exitCode, null, "reader process must remain alive after publication refusal");

  reader.stdin.write("release\n");
  const [code, signal] = await once(reader, "exit");
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).leases.length, 0);

  await releaseOwned(fixture, owner);
});

test("true read-only handles remain admitted during ordinary ownership", async (t) => {
  const fixture = createFixture(t, "reader");
  const owner = await own(fixture, 400);

  const reader = openReadOnlyStore(fixture.dbPath);
  assert.equal(reader.getStatus().integrity, "ok");
  assert.deepEqual(
    inspectWorldStateAccess(fixture.dbPath).leases.map((lease) => lease.kind),
    ["read"],
  );
  reader.close();
  assert.equal(inspectWorldStateAccess(fixture.dbPath).leases.length, 0);

  await releaseOwned(fixture, owner);
});

test("owner-authorized in-place mutation cannot release ownership against the stale generation", async (t) => {
  const fixture = createFixture(t, "owned-mutation-release");
  const owner = await own(fixture, 500);
  const observedAt = new Date(1_800_000_000 * 1000).toISOString();
  const runId = "owned-mutation-run";

  const store = openStore(fixture.dbPath, { ownerProof: owner.ownerProof });
  try {
    store.startRun({
      id: runId,
      triggerName: "acq1a-owned-mutation-test",
      sourceType: "vu_moodle",
      sourceAccount: "emokymai.vu.lt",
      scope: "active_courses",
      operationMode: "read_only",
      startedAt: observedAt,
    });
    store.commitCompleteScope({
      runId,
      sourceType: "vu_moodle",
      sourceAccount: "emokymai.vu.lt",
      scope: "active_courses",
      observedAt,
      cursor: { complete: true },
      events: [],
    });
    store.finishRun({
      id: runId,
      status: "verified",
      finishedAt: observedAt,
      stats: { fixture: true },
    });
  } finally {
    store.close();
  }

  const changed = verifyReplay(fixture.dbPath);
  assert.equal(changed.matched, true);
  assert.notEqual(changed.actualDigest, fixture.digest);

  await assert.rejects(
    releaseWorldStateOwnership({
      dbPath: fixture.dbPath,
      ownerProof: owner.ownerProof,
      finalReplayDigest: fixture.digest,
        maxWaitMs: 0,
    }),
    { code: "recovery_required" },
  );

  const state = inspectWorldStateAccess(fixture.dbPath);
  assert.equal(state.owner.ownerId, owner.ownerId);
  assert.ok(state.publication, "generation mismatch must leave fail-closed recovery residue");
});

test("owner-authorized in-place mutation can advance only through a purpose-bound verified successor generation", async (t) => {
  const fixture = createFixture(t, "owned-generation-advance");
  const owner = await own(fixture, 550);
  const observedAt = new Date(1_800_000_100 * 1000).toISOString();
  const runId = "owned-generation-advance-run";

  const store = openStore(fixture.dbPath, { ownerProof: owner.ownerProof });
  try {
    store.startRun({
      id: runId,
      triggerName: "acq1a-owned-generation-advance-test",
      sourceType: "vu_moodle",
      sourceAccount: "emokymai.vu.lt",
      scope: "active_courses",
      operationMode: "read_only",
      startedAt: observedAt,
    });
    store.commitCompleteScope({
      runId,
      sourceType: "vu_moodle",
      sourceAccount: "emokymai.vu.lt",
      scope: "active_courses",
      observedAt,
      cursor: { complete: true, generation: 1 },
      events: [],
    });
    store.finishRun({
      id: runId,
      status: "verified",
      finishedAt: observedAt,
      stats: { fixture: true },
    });
  } finally {
    store.close();
  }

  const changed = verifyReplay(fixture.dbPath);
  assert.equal(changed.matched, true);
  assert.notEqual(changed.actualDigest, fixture.digest);

  const advanced = await advanceWorldStateOwnedGeneration({
    dbPath: fixture.dbPath,
    ownerProof: owner.ownerProof,
    previousReplayDigest: fixture.digest,
    nextReplayDigest: changed.actualDigest,
    maxWaitMs: 0,
  });

  assert.equal(advanced.advanced, true);
  assert.equal(advanced.previousGeneration, 0);
  assert.equal(advanced.generation, 1);
  assert.equal(advanced.previousReplayDigest, fixture.digest);
  assert.equal(advanced.expectedReplayDigest, changed.actualDigest);

  const state = inspectWorldStateAccess(fixture.dbPath);
  assert.equal(state.owner.generation, 1);
  assert.equal(state.owner.expectedReplayDigest, changed.actualDigest);
  assert.equal(state.publication, null);

  await releaseWorldStateOwnership({
    dbPath: fixture.dbPath,
    ownerProof: owner.ownerProof,
    finalReplayDigest: changed.actualDigest,
    maxWaitMs: 0,
  });
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
});

test("F9 owned generation advance waits on monotonic time across both one-hour UTC jumps", async (t) => {
  for (const direction of [-1, 1]) {
    const fixture = createFixture(t, "advance-wall-" + direction);
    const owner = await own(fixture, 580);
    const next = prepareOwnedSuccessor(fixture, owner, "advance-wall-" + direction);
    const reader = openReadOnlyStore(fixture.dbPath);
    const barrierPath = fixture.dbPath + ".acq-access/publication.json";
    let wall = 1_800_000_000_000;
    let monotonic = 8_000;
    let waits = 0;
    await assert.rejects(advanceWorldStateOwnedGeneration({
      dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
      previousReplayDigest: fixture.digest, nextReplayDigest: next,
      maxWaitMs: 75, nowMs: () => wall,
      monotonicNowMs: () => monotonic,
      wait: async (duration) => {
        waits += 1;
        const barrier = JSON.parse(fs.readFileSync(barrierPath, "utf8"));
        assert.equal(barrier.state, "acquiring");
        assert.equal(barrier.purpose, "owned_generation_advance");
        assert.equal(barrier.targetReplayDigest, next);
        assert.equal(barrier.createdAtUnix, 1_800_000_000);
        if (waits === 1) wall += direction * 3_600_000;
        monotonic += duration;
      },
    }), { code: "publication_quiescence_unavailable" });
    assert.equal(waits, 3);
    assert.equal(monotonic, 8_075);
    const state = inspectWorldStateAccess(fixture.dbPath);
    assert.equal(state.publication, null);
    assert.equal(state.owner.generation, 0);
    assert.equal(state.owner.expectedReplayDigest, fixture.digest);
    assert.deepEqual(state.leases.map(x => x.kind), ["read"]);
    assert.equal(reader.getStatus().integrity, "ok");
    reader.close();
    // The valid successor remains unpromoted until exact owner proof and
    // a later separately verified generation-advance operation.
    const promoted = await advanceWorldStateOwnedGeneration({
      dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
      previousReplayDigest: fixture.digest, nextReplayDigest: next,
      maxWaitMs: 0,
    });
    assert.equal(promoted.generation, 1);
    await releaseWorldStateOwnership({
      dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
      finalReplayDigest: next, maxWaitMs: 0,
    });
  }
});

test("F9 owned generation rejects reversed, NaN, Infinity or negative monotonic clock", async (t) => {
  for (const [label, observations] of [
    ["reverse", [500, 499]],
    ["nan", [500, NaN]],
    ["infinite", [500, Infinity]],
    ["negative", [500, -3]],
  ]) {
    const fixture = createFixture(t, "advance-clock-" + label);
    const owner = await own(fixture, 581);
    const next = prepareOwnedSuccessor(fixture, owner, "advance-clock-" + label);
    let tick = 0;
    await assert.rejects(advanceWorldStateOwnedGeneration({
      dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
      previousReplayDigest: fixture.digest, nextReplayDigest: next,
      maxWaitMs: 75, nowMs: () => 1_800_000_000_000,
      monotonicNowMs: () => observations[Math.min(tick++, observations.length - 1)],
      wait: async () => { throw new Error("no wait expected"); },
    }), { code: "invalid_publication_wait" });
    const state = inspectWorldStateAccess(fixture.dbPath);
    assert.equal(state.publication, null);
    assert.equal(state.owner.generation, 0);
    assert.equal(state.owner.expectedReplayDigest, fixture.digest);
    const result = await advanceWorldStateOwnedGeneration({
      dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
      previousReplayDigest: fixture.digest, nextReplayDigest: next, maxWaitMs: 0,
    });
    assert.equal(result.generation, 1);
    await releaseWorldStateOwnership({
      dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
      finalReplayDigest: next, maxWaitMs: 0,
    });
  }
});

test("F9 owned generation enforces equality after reader release and rejects stalled fake clocks", async (t) => {
  const fixture = createFixture(t, "advance-equality");
  const owner = await own(fixture, 582);
  const next = prepareOwnedSuccessor(fixture, owner, "advance-equality");
  const reader = openReadOnlyStore(fixture.dbPath);
  let monotonic = 900;
  let waits = 0;
  await assert.rejects(advanceWorldStateOwnedGeneration({
    dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
    previousReplayDigest: fixture.digest, nextReplayDigest: next,
    maxWaitMs: 25, monotonicNowMs: () => monotonic,
    nowMs: () => 1_800_000_000_000,
    wait: async ms => { waits++; monotonic += ms; reader.close(); },
  }), { code: "publication_quiescence_unavailable" });
  assert.equal(monotonic, 925);
  assert.equal(waits, 1);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).publication, null);

  await assert.rejects(advanceWorldStateOwnedGeneration({
    dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
    previousReplayDigest: fixture.digest, nextReplayDigest: next,
    monotonicNowMs: 1, maxWaitMs: 50,
  }), { code: "invalid_publication_wait" });
  assert.equal(inspectWorldStateAccess(fixture.dbPath).publication, null);

  const reader2 = openReadOnlyStore(fixture.dbPath);
  let stalledWaits = 0;
  await assert.rejects(advanceWorldStateOwnedGeneration({
    dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
    previousReplayDigest: fixture.digest, nextReplayDigest: next,
    monotonicNowMs: () => 999, nowMs: () => 1_800_000_000_000,
    maxWaitMs: 50, wait: async () => { stalledWaits++; },
  }), { code: "invalid_publication_wait" });
  assert.equal(stalledWaits, 1);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).publication, null);
  assert.equal(reader2.getStatus().integrity, "ok");
  reader2.close();
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner.expectedReplayDigest, fixture.digest);
  const result = await advanceWorldStateOwnedGeneration({
    dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
    previousReplayDigest: fixture.digest, nextReplayDigest: next, maxWaitMs: 0,
  });
  assert.equal(result.generation, 1);
  await releaseWorldStateOwnership({
    dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
    finalReplayDigest: next, maxWaitMs: 0,
  });
});

test("F9 owned generation success separates fresh persisted UTC from process monotonic", async (t) => {
  const fixture = createFixture(t, "advance-utc");
  const owner = await own(fixture, 583);
  const next = prepareOwnedSuccessor(fixture, owner, "advance-utc");
  const wall = [1_800_000_200_000, 1_800_000_205_000];
  let calls = 0;
  const advanced = await advanceWorldStateOwnedGeneration({
    dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
    previousReplayDigest: fixture.digest, nextReplayDigest: next,
    maxWaitMs: 0, nowMs: () => wall[calls++],
    monotonicNowMs: () => 12,
    wait: async () => { throw new Error("no reader should cause a wait"); },
  });
  assert.equal(calls, 2);
  assert.equal(advanced.generation, 1);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).publication, null);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner.expectedReplayDigest, next);
  await releaseWorldStateOwnership({
    dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
    finalReplayDigest: next, maxWaitMs: 0,
  });
});

test("F9 owned generation ready barrier persists distinct fresh UTC under owner-generation race", async (t) => {
  const fixture = createFixture(t, "advance-ready-utc-residue");
  const owner = await own(fixture, 584);
  const next = prepareOwnedSuccessor(fixture, owner, "advance-ready-utc");
  const ownerPath = fixture.dbPath + ".acq-access/owner.json";
  const barrierPath = fixture.dbPath + ".acq-access/publication.json";
  const wall = [1_800_000_300_000, 1_800_000_304_000];
  let calls = 0;
  await assert.rejects(advanceWorldStateOwnedGeneration({
    dbPath: fixture.dbPath, ownerProof: owner.ownerProof,
    previousReplayDigest: fixture.digest, nextReplayDigest: next,
    maxWaitMs: 0, monotonicNowMs: () => 3.25,
    nowMs: () => {
      const index = calls++;
      if (index === 1) {
        // The ready timestamp is sampled *after* replay verification.
        // An independently modified owner generation must prevent advancing,
        // preserving purpose-bound ready residue for verification/recovery.
        const record = JSON.parse(fs.readFileSync(ownerPath, "utf8"));
        record.generation += 1;
        fs.writeFileSync(ownerPath, JSON.stringify(record) + "\n");
      }
      return wall[index];
    },
  }), { code: "recovery_required" });
  assert.equal(calls, 2);
  const barrier = JSON.parse(fs.readFileSync(barrierPath, "utf8"));
  assert.equal(barrier.state, "ready");
  assert.equal(barrier.purpose, "owned_generation_advance");
  assert.equal(barrier.createdAtUnix, wall[0] / 1_000);
  assert.equal(barrier.readyAtUnix, wall[1] / 1_000);
  assert.equal(barrier.verifiedReplayDigest, next);
  assert.notEqual(barrier.readyAtUnix, 3.25);
  const state = inspectWorldStateAccess(fixture.dbPath);
  assert.equal(state.owner.ownerId, owner.ownerId);
  assert.equal(state.owner.generation, 1);
  assert.equal(state.owner.expectedReplayDigest, fixture.digest,
    "owner digest cannot be auto-advanced on an unverified owner generation");
  assert.equal(state.publication.state, "ready",
    "foreign owner-generation race must retain recovery evidence");
});

test("owned generation advance rejects stale base and guessed successor without inventing authority", async (t) => {
  const fixture = createFixture(t, "owned-generation-reject");
  const owner = await own(fixture, 575);
  const fakeDigest = fixture.digest === "f".repeat(64) ? "e".repeat(64) : "f".repeat(64);

  await assert.rejects(
    advanceWorldStateOwnedGeneration({
      dbPath: fixture.dbPath,
      ownerProof: owner.ownerProof,
      previousReplayDigest: fakeDigest,
      nextReplayDigest: fixture.digest,
        maxWaitMs: 0,
    }),
    { code: "recovery_required" },
  );
  assert.equal(inspectWorldStateAccess(fixture.dbPath).publication, null);

  const observedAt = new Date(1_800_000_200 * 1000).toISOString();
  const runId = "owned-generation-reject-run";
  const store = openStore(fixture.dbPath, { ownerProof: owner.ownerProof });
  try {
    store.startRun({
      id: runId,
      triggerName: "acq1a-owned-generation-reject-test",
      sourceType: "vu_moodle",
      sourceAccount: "emokymai.vu.lt",
      scope: "active_courses",
      operationMode: "read_only",
      startedAt: observedAt,
    });
    store.commitCompleteScope({
      runId,
      sourceType: "vu_moodle",
      sourceAccount: "emokymai.vu.lt",
      scope: "active_courses",
      observedAt,
      cursor: { complete: true, generation: 2 },
      events: [],
    });
    store.finishRun({
      id: runId,
      status: "verified",
      finishedAt: observedAt,
      stats: { fixture: true },
    });
  } finally {
    store.close();
  }

  const changed = verifyReplay(fixture.dbPath);
  assert.notEqual(changed.actualDigest, fixture.digest);
  assert.notEqual(changed.actualDigest, fakeDigest);

  await assert.rejects(
    advanceWorldStateOwnedGeneration({
      dbPath: fixture.dbPath,
      ownerProof: owner.ownerProof,
      previousReplayDigest: fixture.digest,
      nextReplayDigest: fakeDigest,
        maxWaitMs: 0,
    }),
    { code: "recovery_required" },
  );

  const residue = inspectWorldStateAccess(fixture.dbPath);
  assert.equal(residue.owner.expectedReplayDigest, fixture.digest);
  assert.equal(residue.owner.generation, 0);
  assert.equal(residue.publication.purpose, "owned_generation_advance");
  assert.equal(residue.publication.state, "acquiring");
});

test("durable fingerprint distinguishes only semantic automation_run rowid ordering", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-acq1a-rowid-fingerprint-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const template = path.join(dir, "template.sqlite");
  const first = path.join(dir, "first.sqlite");
  const second = path.join(dir, "second.sqlite");

  // Migrate exactly once, then clone the identical durable template so
  // schema_migration.applied_at and every other pre-existing durable field
  // are byte-for-byte identical before the row-order witness is constructed.
  const templateStore = openStore(template);
  templateStore.close();
  fs.copyFileSync(template, first);
  fs.copyFileSync(template, second);
  assert.equal(
    fs.readFileSync(first).equals(fs.readFileSync(second)),
    true,
    "rowid witness must begin from identical migrated database bytes",
  );

  seedRunOrdering(first, ["verified-run", "failed-run"]);
  seedRunOrdering(second, ["failed-run", "verified-run"]);

  const firstReader = openReadOnlyStore(first);
  const secondReader = openReadOnlyStore(second);
  try {
    const query = {
      sourceType: "vu_moodle",
      sourceAccount: "emokymai.vu.lt",
      scope: "active_courses",
    };
    assert.equal(firstReader.getLatestRunForScope(query).id, "failed-run");
    assert.equal(secondReader.getLatestRunForScope(query).id, "verified-run");
  } finally {
    firstReader.close();
    secondReader.close();
  }

  const firstBlind = rowidBlindDurableFingerprint(first);
  const secondBlind = rowidBlindDurableFingerprint(second);
  assert.equal(
    firstBlind,
    secondBlind,
    "declared durable state must remain identical when semantic rowid is intentionally ignored",
  );

  assert.notEqual(
    computeWorldStateDurableFingerprint(first),
    computeWorldStateDurableFingerprint(second),
    "complete fingerprint must differ only because semantic automation_run rowid ordering differs",
  );
});

test("abrupt owner death remains recovery_required even after arbitrary age", async (t) => {
  const fixture = createFixture(t, "crash");
  const child = spawnSync(process.execPath, [import.meta.filename], {
    cwd: path.join(import.meta.dirname, ".."),
    env: {
      ...process.env,
      ACQ1A_CRASH_CHILD: "true",
      ACQ1A_DB_PATH: fixture.dbPath,
      ACQ1A_REPLAY_DIGEST: fixture.digest,
    },
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  });
  assert.equal(child.status, 0, child.stderr);

  const crashed = inspectWorldStateAccess(fixture.dbPath).owner;
  assert.ok(crashed);
  assert.equal(crashed.acquiredAtUnix, 600);

  await assert.rejects(
    acquireWorldStateOwnership({
      dbPath: fixture.dbPath,
      initialReplayDigest: fixture.digest,
      nowUnix: 9_999_999_999,
    }),
    { code: "recovery_required" },
  );
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner.ownerId, crashed.ownerId);
});

function rowidBlindDurableFingerprint(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
  try {
    db.exec("PRAGMA query_only = ON; BEGIN");
    const userVersion = Number(db.prepare("PRAGMA user_version").get().user_version);
    const applicationId = Number(db.prepare("PRAGMA application_id").get().application_id);
    const schema = db.prepare(`
      SELECT type, name, tbl_name, sql
      FROM sqlite_master
      WHERE name NOT LIKE 'sqlite_%'
      ORDER BY type, name
    `).all().map((row) => ({
      type: row.type,
      name: row.name,
      tableName: row.tbl_name,
      sql: row.sql,
    }));
    const tables = schema
      .filter((entry) => entry.type === "table")
      .map((entry) => rowidBlindTableSnapshot(db, entry.name));
    const sequenceExists = db.prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'"
    ).get();
    const sqliteSequence = sequenceExists
      ? db.prepare("SELECT name, seq FROM sqlite_sequence ORDER BY name").all().map((row) => ({
          name: row.name,
          seq: Number(row.seq),
        }))
      : [];
    const snapshot = {
      version: "test-rowid-blind-durable-fingerprint-v1",
      userVersion,
      applicationId,
      schema,
      sqliteSequence,
      tables,
    };
    db.exec("COMMIT");
    return sha256(canonicalJson(snapshot));
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

function rowidBlindTableSnapshot(db, tableName) {
  const columns = db.prepare(`PRAGMA table_info(${quoteTestIdentifier(tableName)})`).all()
    .map((row) => ({
      cid: Number(row.cid),
      name: row.name,
      type: row.type,
      notNull: Number(row.notnull),
      defaultValue: row.dflt_value,
      primaryKeyOrdinal: Number(row.pk),
    }));
  const selectList = columns.map((column) => quoteTestIdentifier(column.name)).join(", ");
  const rows = db.prepare(
    `SELECT ${selectList} FROM ${quoteTestIdentifier(tableName)}`
  ).all().map((row) => Object.fromEntries(
    columns.map((column) => [column.name, normalizeTestSqliteValue(row[column.name])])
  ));
  rows.sort((left, right) => {
    const leftKey = canonicalJson(left);
    const rightKey = canonicalJson(right);
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  return { name: tableName, columns, rows };
}

function normalizeTestSqliteValue(value) {
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  throw new TypeError("unsupported test SQLite value");
}

function quoteTestIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function seedRunOrdering(dbPath, order) {
  const store = openStore(dbPath);
  try {
    const startedAt = "2026-09-21T12:00:00.000Z";
    for (const id of order) {
      store.startRun({
        id,
        triggerName: "rowid_semantic_order_test",
        sourceType: "vu_moodle",
        sourceAccount: "emokymai.vu.lt",
        scope: "active_courses",
        operationMode: "read_only",
        startedAt,
      });
      store.finishRun({
        id,
        status: id === "verified-run" ? "verified" : "failed",
        finishedAt: startedAt,
        errorCode: id === "failed-run" ? "synthetic_failure" : null,
        stats: { semanticOrderFixture: true },
      });
    }
  } finally {
    store.close();
  }
}

async function waitForChildRelease() {
  process.stdin.setEncoding("utf8");
  const chunk = await new Promise((resolve) => process.stdin.once("data", resolve));
  if (String(chunk).trim() !== "release") process.exit(3);
}

async function waitForChildToken(child, token) {
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });

  const deadline = setTimeout(() => {
    child.kill();
  }, 10_000);
  try {
    while (!stdout.includes(token)) {
      const winner = await Promise.race([
        once(child.stdout, "data").then(() => "data"),
        once(child, "exit").then(() => "exit"),
      ]);
      if (winner === "exit") {
        throw new Error(`ACQ-1A child exited before ${token}: ${stderr}`);
      }
    }
  } finally {
    clearTimeout(deadline);
  }
}

function prepareOwnedSuccessor(fixture, owner, runId) {
  const observedAt = new Date(1_800_000_000_000).toISOString();
  const store = openStore(fixture.dbPath, { ownerProof: owner.ownerProof });
  try {
    store.startRun({
      id: runId, triggerName: "acq1a-f9-monotonic-fixture",
      sourceType: "vu_moodle", sourceAccount: "emokymai.vu.lt",
      scope: "active_courses", operationMode: "read_only", startedAt: observedAt,
    });
    store.commitCompleteScope({
      runId, sourceType: "vu_moodle", sourceAccount: "emokymai.vu.lt",
      scope: "active_courses", observedAt,
      cursor: { verifiedSyntheticSuccessor: true }, events: [],
    });
    store.finishRun({ id: runId, status: "verified", finishedAt: observedAt });
  } finally {
    store.close();
  }
  const replay = verifyReplay(fixture.dbPath);
  assert.equal(replay.matched, true);
  assert.notEqual(replay.actualDigest, fixture.digest);
  return replay.actualDigest;
}

async function releaseOwned(fixture, owner) {
  return releaseWorldStateOwnership({
    dbPath: fixture.dbPath,
    ownerProof: owner.ownerProof,
    finalReplayDigest: fixture.digest,
    maxWaitMs: 0,
  });
}

function createFixture(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jarvis-acq1a-${label}-`));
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

function jarvisEnv(dbPath) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("JARVIS_")),
  );
  return {
    ...env,
    JARVIS_OPERATION_MODE: "read_only",
    JARVIS_ALLOW_NETWORK: "false",
    JARVIS_DB_PATH: dbPath,
    JARVIS_INSTANCE_ID: "acq1a-test",
    JARVIS_LOG_LEVEL: "error",
  };
}
