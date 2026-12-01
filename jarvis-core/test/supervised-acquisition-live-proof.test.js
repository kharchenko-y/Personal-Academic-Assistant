import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createVerifiedSnapshot } from "../src/backup.js";
import { sha256 } from "../src/canonical.js";
import { ACADEMIC_FRESHNESS_POLICY } from "../src/freshness.js";
import { verifyReplay } from "../src/replay.js";
import { openStore } from "../src/store.js";
import { computeWorldStateDurableFingerprint } from "../src/world-state-durable-fingerprint.js";
import {
  buildSupervisedAcademicAcquisitionPlan,
} from "../src/academic/supervised-acquisition-cycle.js";
import {
  runControlledAcademicTwoCycleProof,
} from "../src/academic/supervised-acquisition-live-proof.js";

const NOW = 1_800_200_000;
const LIVE_PROOF_CLI = fileURLToPath(new URL("../src/cli/run-acq1-live-two-cycle-proof.js", import.meta.url));

test("live-proof CLI module linkage reaches the controlled no-authorization failure boundary", () => {
  const child = spawnSync(process.execPath, [LIVE_PROOF_CLI], {
    cwd: path.dirname(LIVE_PROOF_CLI),
    env: { ...process.env, JARVIS_OPERATION_MODE: "halt", JARVIS_ALLOW_NETWORK: "false" },
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  });
  assert.equal(child.status, 1);
  assert.equal(child.stdout.trim(), "");
  assert.equal(child.stderr.includes('"status":"live_two_cycle_proof_failed"'), true);
  assert.equal(child.stderr.includes("does not provide an export named"), false);
  assert.equal(child.stderr.includes("SyntaxError"), false);
});


test("controlled proof runs N then N+1 from exact final generation with fresh owner/barriers/artifacts", async (t) => {
  const fixture = createFixture(t, "success");
  const plan = fullProofPlan();
  const proof = await runControlledAcademicTwoCycleProof({
    dbPath: fixture.dbPath,
    plan,
    initialReplayDigest: fixture.digest,
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
    createCycleId: ({ ordinal }) => "live-cycle-" + ordinal,
    createOperations: ({ ordinal, cycleId }) => syntheticCycleOperations({
      fixture,
      ordinal,
      cycleId,
      providerAttempts: 1,
    }),
  });

  assert.equal(proof.status, "verified_two_cycle_sequence");
  assert.equal(proof.evidenceAuthority, "injected_untrusted");
  assert.equal(proof.authoritativeLiveProof, false);
  assert.equal(JSON.stringify(proof).includes("verified_two_cycle_live_proof"), false);
  assert.equal(proof.cycleCount, 2);
  assert.equal(proof.continuityVerified, true);
  assert.equal(proof.cycles[0].status, "completed");
  assert.equal(proof.cycles[1].status, "completed");
  assert.equal(proof.cycles[1].initialReplayDigest, proof.cycles[0].finalReplayDigest);
  assert.equal(proof.finalReplayDigest, verifyReplay(fixture.dbPath).actualDigest);
  assert.notEqual(proof.cycles[0].evidence.ownerFingerprint, proof.cycles[1].evidence.ownerFingerprint);
  assert.equal(
    proof.cycles[0].evidence.barrierFingerprints.some(
      (value) => proof.cycles[1].evidence.barrierFingerprints.includes(value),
    ),
    false,
  );
  assert.equal(
    proof.cycles[0].evidence.artifactFingerprints.some(
      (value) => proof.cycles[1].evidence.artifactFingerprints.includes(value),
    ),
    false,
  );
  for (const cycle of proof.cycles) {
    assert.equal(cycle.ownershipCleared, true);
    assert.equal(cycle.coordinatorRetryCount, 0);
    assert.deepEqual(cycle.outcomes.map((item) => [item.source, item.status]), [
      ["moodle", "verified"],
      ["calendar", "verified"],
      ["gmail", "verified"],
    ]);
    for (const source of ["moodle", "calendar", "gmail"]) {
      assert.equal(cycle.evidence.telemetry[source].providerHttpAttempts, 1);
    }
  }
  assert.equal(proof.providerWriteAuthorized, false);
  assert.equal(proof.externalWriteAuthorized, false);
  assert.equal(proof.schedulerAuthorized, false);
  assert.equal(proof.modelExecutionPerformed, false);
  assert.equal(proof.providerContentRecorded, false);
});

test("canonical due-skip proof recomputes cycle 2 and never reads skipped providers", async (t) => {
  const fixture = createFixture(t, "canonical-due-skip");
  const firstPlan = buildSupervisedAcademicAcquisitionPlan({
    moodleRefreshSources: ["capabilities"],
    calendarRegistryDue: true,
    calendarOccurrencesDue: true,
    gmailDue: false,
  });
  const secondPlan = buildSupervisedAcademicAcquisitionPlan({
    moodleRefreshSources: [],
    calendarRegistryDue: false,
    calendarOccurrencesDue: false,
    gmailDue: false,
  });
  const planning = [];

  const proof = await runControlledAcademicTwoCycleProof({
    dbPath: fixture.dbPath,
    buildPlan: ({ ordinal, initialReplayDigest, nowUnix }) => {
      planning.push({ ordinal, initialReplayDigest, nowUnix });
      return Object.freeze({
        initialReplayDigest,
        plan: ordinal === 1 ? firstPlan : secondPlan,
      });
    },
    initialReplayDigest: fixture.digest,
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
    createCycleId: ({ ordinal }) => "canonical-due-skip-" + ordinal,
    createOperations: ({ ordinal, cycleId, plan }) => dynamicSyntheticCycleOperations({
      fixture,
      ordinal,
      cycleId,
      plan,
    }),
  });

  assert.equal(proof.status, "verified_two_cycle_sequence");
  assert.equal(proof.planMode, "canonical_due_skip_recomputed_each_cycle");
  assert.equal(proof.cycleCount, 2);
  assert.equal(proof.continuityVerified, true);
  assert.equal(planning.length, 2);
  assert.equal(planning[0].initialReplayDigest, fixture.digest);
  assert.equal(planning[1].initialReplayDigest, proof.cycles[0].finalReplayDigest);

  assert.deepEqual(proof.cycles[0].planDecisions.map((entry) => [entry.source, entry.decision]), [
    ["moodle", "refresh"],
    ["calendar", "refresh"],
    ["gmail", "skip"],
  ]);
  assert.deepEqual(proof.cycles[0].outcomes.map((entry) => [entry.source, entry.status]), [
    ["moodle", "verified"],
    ["calendar", "verified"],
    ["gmail", "skipped"],
  ]);
  assert.equal(proof.cycles[0].evidence.telemetry.moodle.providerHttpAttempts, 1);
  assert.equal(proof.cycles[0].evidence.telemetry.calendar.providerHttpAttempts, 1);
  assert.equal(proof.cycles[0].evidence.telemetry.gmail.providerHttpAttempts, 0);
  assert.equal(proof.cycles[0].evidence.telemetry.gmail.oauthHttpAttempts, 0);
  assert.equal(proof.cycles[0].evidence.barrierFingerprints.length, 1);
  assert.equal(proof.cycles[0].evidence.artifactFingerprints.length, 1);

  assert.equal(proof.cycles[1].status, "no_op");
  assert.deepEqual(proof.cycles[1].planDecisions.map((entry) => [entry.source, entry.decision]), [
    ["moodle", "skip"],
    ["calendar", "skip"],
    ["gmail", "skip"],
  ]);
  assert.deepEqual(proof.cycles[1].outcomes.map((entry) => [entry.source, entry.status]), [
    ["moodle", "skipped"],
    ["calendar", "skipped"],
    ["gmail", "skipped"],
  ]);
  assert.equal(proof.cycles[1].evidence.ownerFingerprint, null);
  assert.equal(proof.cycles[1].evidence.barrierFingerprints.length, 0);
  assert.equal(proof.cycles[1].evidence.artifactFingerprints.length, 0);
  for (const source of ["moodle", "calendar", "gmail"]) {
    assert.equal(proof.cycles[1].evidence.telemetry[source].providerHttpAttempts, 0);
    assert.equal(proof.cycles[1].evidence.telemetry[source].oauthHttpAttempts, 0);
  }
});

test("controlled proof refuses to claim success when a refreshed provider has zero HTTP attempts", async (t) => {
  const fixture = createFixture(t, "zero-provider");
  const proof = await runControlledAcademicTwoCycleProof({
    dbPath: fixture.dbPath,
    plan: fullProofPlan(),
    initialReplayDigest: fixture.digest,
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
    createCycleId: ({ ordinal }) => "zero-provider-" + ordinal,
    createOperations: ({ ordinal, cycleId }) => syntheticCycleOperations({
      fixture,
      ordinal,
      cycleId,
      providerAttempts: ordinal === 1 ? 0 : 1,
    }),
  });

  assert.equal(proof.status, "proof_failed");
  assert.equal(proof.stopReason, "cycle_not_verified");
  assert.equal(proof.cycleCount, 1);
  assert.equal(proof.continuityVerified, false);
  assert.equal(proof.finalReplayDigest, null);
});

test("completed coordinator cycle still requires success-grade proof evidence", async (t) => {
  const fixture = createFixture(t, "missing-success-evidence");
  let snapshotEvidenceCalls = 0;

  const proof = await runControlledAcademicTwoCycleProof({
    dbPath: fixture.dbPath,
    plan: fullProofPlan(),
    initialReplayDigest: fixture.digest,
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
    createCycleId: ({ ordinal }) => "missing-success-evidence-" + ordinal,
    createOperations: ({ ordinal, cycleId }) => {
      const bundle = syntheticCycleOperations({
        fixture,
        ordinal,
        cycleId,
        providerAttempts: 1,
      });
      return Object.freeze({
        operations: bundle.operations,
        snapshotEvidence() {
          snapshotEvidenceCalls += 1;
          throw new Error("success-grade proof evidence is intentionally unavailable");
        },
      });
    },
  });

  assert.equal(proof.status, "proof_failed");
  assert.equal(proof.stopReason, "proof_evidence_invalid");
  assert.equal(proof.cycleCount, 0);
  assert.equal(proof.continuityVerified, false);
  assert.equal(proof.authoritativeLiveProof, false);
  assert.equal(proof.finalReplayDigest, null);
  assert.equal(snapshotEvidenceCalls, 1);
});

test("early Calendar failure preserves coordinator evidence without requiring success-grade proof evidence", async (t) => {
  const fixture = createFixture(t, "early-calendar-failure");
  let snapshotEvidenceCalls = 0;
  let calendarApplyCalls = 0;
  let gmailCalls = 0;

  const proof = await runControlledAcademicTwoCycleProof({
    dbPath: fixture.dbPath,
    plan: fullProofPlan(),
    initialReplayDigest: fixture.digest,
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
    createCycleId: () => "early-calendar-failure-1",
    createOperations: () => Object.freeze({
      operations: Object.freeze({
        moodle: async ({ dbPath, ownerProof }) => {
          const nextReplayDigest = mutateScope(dbPath, {
            ownerProof,
            sourceType: "vu_moodle",
            sourceAccount: "emokymai.vu.lt",
            scope: "active_courses",
            runId: "early-calendar-failure-moodle",
            observedAt: "2027-01-16T11:00:00.000Z",
          });
          return Object.freeze({
            status: "verified_in_place",
            nextReplayDigest,
          });
        },
        calendar: Object.freeze({
          prepare: async () => {
            const error = new Error("synthetic Calendar provider failure");
            error.code = "calendar_provider_read_failed";
            throw error;
          },
          apply: async () => {
            calendarApplyCalls += 1;
            throw new Error("Calendar apply must not run after prepare failure");
          },
        }),
        gmail: Object.freeze({
          prepare: async () => {
            gmailCalls += 1;
            throw new Error("Gmail must not run after Calendar failure");
          },
          apply: async () => {
            gmailCalls += 1;
            throw new Error("Gmail must not run after Calendar failure");
          },
        }),
      }),
      snapshotEvidence() {
        snapshotEvidenceCalls += 1;
        throw new Error("success-grade proof evidence is intentionally incomplete");
      },
    }),
  });

  assert.equal(proof.status, "proof_failed");
  assert.equal(proof.stopReason, "cycle_not_verified");
  assert.equal(proof.cycleCount, 1);
  assert.equal(proof.authoritativeLiveProof, false);
  assert.equal(proof.continuityVerified, false);
  assert.equal(proof.finalReplayDigest, null);
  assert.equal(snapshotEvidenceCalls, 0);
  assert.equal(calendarApplyCalls, 0);
  assert.equal(gmailCalls, 0);

  const [cycle] = proof.cycles;
  assert.equal(cycle.status, "stopped");
  assert.equal(cycle.stopReason, "calendar_failed");
  assert.equal(cycle.recoveryRequired, false);
  assert.equal(cycle.initialReplayDigest, fixture.digest);
  const postFailureReplayDigest = verifyReplay(fixture.dbPath).actualDigest;
  assert.notEqual(postFailureReplayDigest, fixture.digest);
  assert.equal(cycle.finalReplayDigest, postFailureReplayDigest);
  assert.equal(cycle.canonicalReplayMatched, true);
  assert.equal(cycle.canonicalReplayDigest, postFailureReplayDigest);
  assert.equal(cycle.ownershipCleared, true);
  assert.equal(cycle.evidence, null);
  assert.deepEqual(cycle.outcomes.map((outcome) => [
    outcome.source,
    outcome.status,
    outcome.phase,
    outcome.errorCode,
    outcome.recoveryCode,
    outcome.retryCount,
  ]), [
    ["moodle", "verified", "generation_advance", null, null, 0],
    ["calendar", "failed", "prepare", "calendar_provider_read_failed", null, 0],
    ["gmail", "blocked", "not_run", "blocked_after_calendar_failed", null, 0],
  ]);
});

function fullProofPlan() {
  return buildSupervisedAcademicAcquisitionPlan({
    moodleRefreshSources: Object.keys(ACADEMIC_FRESHNESS_POLICY.sources),
    calendarRegistryDue: true,
    calendarOccurrencesDue: true,
    gmailDue: true,
  });
}

function createFixture(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-live-proof-" + label + "-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "world-state.sqlite");
  const store = openStore(dbPath);
  store.close();
  const replay = verifyReplay(dbPath);
  assert.equal(replay.matched, true);
  return { dir, dbPath, digest: replay.actualDigest };
}

function syntheticCycleOperations({ fixture, ordinal, cycleId, providerAttempts }) {
  const ownerFingerprints = new Set();
  const barrierFingerprints = [];
  const artifactFingerprints = [
    sha256(cycleId + ":calendar-artifact"),
    sha256(cycleId + ":gmail-artifact"),
  ];

  const observeOwner = (ownerProof) => {
    ownerFingerprints.add(sha256(ownerProof.ownerId));
  };
  const publication = (source, sourceType, scope) => ({
    prepare: async ({ dbPath, ownerProof }) => {
      observeOwner(ownerProof);
      const candidatePath = path.join(fixture.dir, cycleId + "-" + source + ".candidate.sqlite");
      await createVerifiedSnapshot({
        sourcePath: dbPath,
        targetPath: candidatePath,
        replace: false,
        ownerProof,
      });
      const nextReplayDigest = mutateScope(candidatePath, {
        sourceType,
        sourceAccount: "default",
        scope,
        runId: cycleId + "-" + source,
        observedAt: "2027-01-16T10:00:0" + ordinal + ".000Z",
      });
      return Object.freeze({
        status: "prepared_publication",
        nextReplayDigest,
        nextDurableFingerprint: computeWorldStateDurableFingerprint(candidatePath),
        publicationToken: Object.freeze({
          candidatePath,
          archivePath: path.join(fixture.dir, cycleId + "-" + source + ".archive.sqlite"),
        }),
      });
    },
    apply: async ({ dbPath, ownerProof, publicationBarrierId, publicationToken }) => {
      observeOwner(ownerProof);
      barrierFingerprints.push(sha256(publicationBarrierId));
      fs.renameSync(dbPath, publicationToken.archivePath);
      fs.renameSync(publicationToken.candidatePath, dbPath);
      return Object.freeze({ status: "publication_applied" });
    },
  });

  const operations = Object.freeze({
    moodle: async ({ dbPath, ownerProof }) => {
      observeOwner(ownerProof);
      const nextReplayDigest = mutateScope(dbPath, {
        ownerProof,
        sourceType: "vu_moodle",
        sourceAccount: "emokymai.vu.lt",
        scope: "active_courses",
        runId: cycleId + "-moodle",
        observedAt: "2027-01-16T09:00:0" + ordinal + ".000Z",
      });
      return Object.freeze({ status: "verified_in_place", nextReplayDigest });
    },
    calendar: Object.freeze(publication("calendar", "google_calendar", "calendar_registry")),
    gmail: Object.freeze(publication("gmail", "gmail", "academic_mail_receipts")),
  });

  return Object.freeze({
    operations,
    snapshotEvidence() {
      assert.equal(ownerFingerprints.size, 1);
      assert.equal(barrierFingerprints.length, 2);
      return Object.freeze({
        ownerFingerprint: [...ownerFingerprints][0],
        barrierFingerprints: Object.freeze([...barrierFingerprints]),
        artifactFingerprints: Object.freeze([...artifactFingerprints]),
        telemetry: Object.freeze({
          moodle: telemetry("moodle", providerAttempts),
          calendar: telemetry("calendar", providerAttempts),
          gmail: telemetry("gmail", providerAttempts),
        }),
      });
    },
  });
}

function dynamicSyntheticCycleOperations({ fixture, ordinal, cycleId, plan }) {
  const ownerFingerprints = new Set();
  const barrierFingerprints = [];
  const artifactFingerprints = [];
  const attempts = { moodle: 0, calendar: 0, gmail: 0 };

  const observeOwner = (ownerProof) => {
    ownerFingerprints.add(sha256(ownerProof.ownerId));
  };
  const publication = (source, sourceType, scope) => ({
    prepare: async ({ dbPath, ownerProof }) => {
      observeOwner(ownerProof);
      attempts[source] += 1;
      artifactFingerprints.push(sha256(cycleId + ":" + source + ":artifact"));
      const candidatePath = path.join(fixture.dir, cycleId + "-" + source + ".candidate.sqlite");
      await createVerifiedSnapshot({
        sourcePath: dbPath,
        targetPath: candidatePath,
        replace: false,
        ownerProof,
      });
      const nextReplayDigest = mutateScope(candidatePath, {
        sourceType,
        sourceAccount: "default",
        scope,
        runId: cycleId + "-" + source,
        observedAt: "2027-01-16T10:00:0" + ordinal + ".000Z",
      });
      return Object.freeze({
        status: "prepared_publication",
        nextReplayDigest,
        nextDurableFingerprint: computeWorldStateDurableFingerprint(candidatePath),
        publicationToken: Object.freeze({
          candidatePath,
          archivePath: path.join(fixture.dir, cycleId + "-" + source + ".archive.sqlite"),
        }),
      });
    },
    apply: async ({ dbPath, ownerProof, publicationBarrierId, publicationToken }) => {
      observeOwner(ownerProof);
      barrierFingerprints.push(sha256(publicationBarrierId));
      fs.renameSync(dbPath, publicationToken.archivePath);
      fs.renameSync(publicationToken.candidatePath, dbPath);
      return Object.freeze({ status: "publication_applied" });
    },
  });

  const operations = Object.freeze({
    moodle: async ({ dbPath, ownerProof }) => {
      observeOwner(ownerProof);
      attempts.moodle += 1;
      const nextReplayDigest = mutateScope(dbPath, {
        ownerProof,
        sourceType: "vu_moodle",
        sourceAccount: "emokymai.vu.lt",
        scope: "capability_probe",
        runId: cycleId + "-moodle",
        observedAt: "2027-01-16T09:00:0" + ordinal + ".000Z",
      });
      return Object.freeze({ status: "verified_in_place", nextReplayDigest });
    },
    calendar: Object.freeze(publication("calendar", "google_calendar", "calendar_registry")),
    gmail: Object.freeze(publication("gmail", "gmail", "academic_mail_receipts")),
  });

  return Object.freeze({
    operations,
    snapshotEvidence() {
      const anyRefresh = plan.sources.some((step) => step.decision === "refresh");
      return Object.freeze({
        ownerFingerprint: anyRefresh ? [...ownerFingerprints][0] : null,
        barrierFingerprints: Object.freeze([...barrierFingerprints]),
        artifactFingerprints: Object.freeze([...artifactFingerprints]),
        telemetry: Object.freeze({
          moodle: telemetry("moodle", attempts.moodle),
          calendar: telemetry("calendar", attempts.calendar),
          gmail: telemetry("gmail", attempts.gmail),
        }),
      });
    },
  });
}

function telemetry(provider, providerHttpAttempts) {
  return Object.freeze({
    provider,
    providerHttpAttempts,
    oauthHttpAttempts: 0,
    totalHttpAttempts: providerHttpAttempts,
    providerHttpLimitReached: false,
    oauthHttpLimitReached: false,
  });
}

function mutateScope(dbPath, {
  ownerProof = null,
  sourceType,
  sourceAccount,
  scope,
  runId,
  observedAt,
}) {
  const store = openStore(dbPath, ownerProof ? { ownerProof } : {});
  try {
    store.startRun({
      id: runId,
      triggerName: "controlled_live_proof_fixture",
      sourceType,
      sourceAccount,
      scope,
      operationMode: "read_only",
      startedAt: observedAt,
    });
    store.commitCompleteScope({
      runId,
      sourceType,
      sourceAccount,
      scope,
      observedAt,
      cursor: { fixture: runId },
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
  const replay = verifyReplay(dbPath);
  assert.equal(replay.matched, true);
  return replay.actualDigest;
}


test("synthetic injected operations can verify sequence mechanics but cannot mint authoritative live status", async (t) => {
  const fixture = createFixture(t, "authority-boundary");
  const result = await runControlledAcademicTwoCycleProof({
    dbPath: fixture.dbPath,
    plan: fullProofPlan(),
    initialReplayDigest: fixture.digest,
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
    createCycleId: ({ ordinal }) => "authority-boundary-" + ordinal,
    createOperations: ({ ordinal, cycleId }) => syntheticCycleOperations({
      fixture,
      ordinal,
      cycleId,
      providerAttempts: 1,
    }),
  });

  assert.equal(result.status, "verified_two_cycle_sequence");
  assert.equal(result.evidenceAuthority, "injected_untrusted");
  assert.equal(result.authoritativeLiveProof, false);
  assert.equal(JSON.stringify(result).includes("verified_two_cycle_live_proof"), false);
});
