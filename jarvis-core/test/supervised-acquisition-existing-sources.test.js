import assert from "node:assert/strict";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildCurrentAcademicAcquisitionPlan,
  createExistingAcademicSourceOperations,
} from "../src/academic/supervised-acquisition-existing-sources.js";
import {
  buildSupervisedAcademicAcquisitionPlan,
  createSupervisedAcquisitionAuthority,
  runSupervisedAcademicAcquisitionCycle,
} from "../src/academic/supervised-acquisition-cycle.js";
import {
  verifyGmailReadonlyStageAfterExecution,
} from "../src/academic/gmail-readonly-stage.js";
import { runGmailReadonlyStagedLive } from "../src/academic/gmail-readonly-staged-live.js";
import { verifyReplay } from "../src/replay.js";
import { computeWorldStateDurableFingerprint } from "../src/world-state-durable-fingerprint.js";
import { READ_ONLY_FUNCTIONS } from "../../vu-moodle-connector/src/moodle-client.js";
import { openStore } from "../src/store.js";
import {
  acquireWorldStateOwnership,
  establishWorldStatePublicationBarrier,
  inspectWorldStateAccess,
} from "../src/world-state-access-ownership.js";

const NOW = 1_800_200_000;
const logger = Object.freeze({ info() {}, warn() {}, error() {} });
const gmailFixture = JSON.parse(await readFile(
  new URL("./fixtures/gmail-readonly-hostile.json", import.meta.url),
  "utf8",
));

test("current acquisition planning keeps unavailable/uninitialized sources due and groups Calendar", (t) => {
  const fixture = createFixture(t, "plan");
  const planned = buildCurrentAcademicAcquisitionPlan({
    dbPath: fixture.dbPath,
    moodleAccount: "emokymai.vu.lt",
    calendarAccount: "default",
    gmailAccount: "default",
    nowUnix: NOW,
  });

  assert.equal(planned.initialReplayDigest, fixture.digest);
  assert.match(planned.initialDurableFingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(planned.plan.sources[0].sourceKeys, [
    "courses",
    "assignments",
    "submissions",
    "quizzes",
    "capabilities",
    "activityCompletion",
    "announcements",
    "courseUpdates",
  ]);
  assert.deepEqual(planned.plan.sources[1].scopes, [
    "calendar_registry",
    "calendar_occurrences",
  ]);
  assert.deepEqual(planned.plan.sources[2].scopes, ["academic_mail_receipts"]);
  assert.equal(planned.evidence.calendar.groupedRefreshDue, true);
  assert.equal(planned.evidence.gmail.due, true);
  assert.equal(
    Object.values(planned.evidence.moodle).every((entry) => entry.due === true),
    true,
  );
});

test("existing Moodle binding performs owner-authorized in-place ingestion and returns actual successor", async (t) => {
  const fixture = createFixture(t, "moodle");
  const operations = createExistingAcademicSourceOperations({
    moodle: {
      account: "emokymai.vu.lt",
      logger,
      client: {
        async listCourses() {
          return [{
            id: 101,
            fullname: "Information Systems",
            shortname: "IS",
            startdate: NOW - 10_000,
            enddate: NOW + 100_000,
            enablecompletion: 1,
          }];
        },
      },
    },
  });
  const plan = buildSupervisedAcademicAcquisitionPlan({
    moodleRefreshSources: ["courses"],
  });

  const result = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "existing-moodle-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations,
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });

  assert.equal(result.status, "completed");
  assert.equal(result.outcomes[0].source, "moodle");
  assert.equal(result.outcomes[0].status, "verified");
  assert.notEqual(result.finalReplayDigest, fixture.digest);
  assert.equal(result.finalReplayDigest, verifyReplay(fixture.dbPath).actualDigest);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);

  const store = openStore(fixture.dbPath);
  try {
    assert.equal(
      store.getProjectionScope({
        sourceType: "vu_moodle",
        sourceAccount: "emokymai.vu.lt",
        scope: "active_courses",
      }).status,
      "verified",
    );
    assert.equal(
      store.getCurrentEntities({
        sourceType: "vu_moodle",
        sourceAccount: "emokymai.vu.lt",
        scope: "active_courses",
        entityType: "academic_course",
      }).length,
      1,
    );
  } finally {
    store.close();
  }
});

test("existing Calendar binding stages from the owned latest base and publishes through coordinator barrier", async (t) => {
  const fixture = createFixture(t, "calendar");
  let clientOptions = null;
  const operations = createExistingAcademicSourceOperations({
    artifactRoot: fixture.dir,
    createArtifactId: () => "calendar-artifact-1",
    calendar: {
      account: "default",
      logger,
      createClient(options) {
        clientOptions = options;
        return {
          async listCalendars() {
            return {
              items: [{
                id: "primary",
                summary: "Primary",
                timeZone: "Europe/Vilnius",
                primary: true,
                accessRole: "owner",
              }],
            };
          },
          async listOccurrences() {
            return {
              items: [{
                id: "event-one",
                status: "confirmed",
                summary: "Seminar",
                location: "Room 101",
                start: { dateTime: "2027-01-16T10:00:00+02:00", timeZone: "Europe/Vilnius" },
                end: { dateTime: "2027-01-16T11:00:00+02:00", timeZone: "Europe/Vilnius" },
              }],
            };
          },
        };
      },
    },
  });
  const plan = buildSupervisedAcademicAcquisitionPlan({
    calendarOccurrencesDue: true,
  });

  const result = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "existing-calendar-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations,
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });

  assert.equal(result.status, "completed");
  assert.deepEqual(clientOptions, { maxPages: 1 });
  assert.equal(result.outcomes[1].source, "calendar");
  assert.equal(result.outcomes[1].status, "verified");
  assert.equal(result.outcomes[1].phase, "publication_complete");
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).publication, null);

  const store = openStore(fixture.dbPath);
  try {
    assert.equal(store.getProjectionScope({
      sourceType: "google_calendar",
      sourceAccount: "default",
      scope: "calendar_registry",
    }).status, "verified");
    assert.equal(store.getProjectionScope({
      sourceType: "google_calendar",
      sourceAccount: "default",
      scope: "calendar_occurrences",
    }).status, "verified");
  } finally {
    store.close();
  }
});

test("existing Gmail binding preserves fixed stage gate and succeeds under the coordinator publication barrier", async (t) => {
  const fixture = createFixture(t, "gmail");
  const credentialFile = path.join(fixture.dir, "gmail.env");
  fs.writeFileSync(credentialFile, "# synthetic test credential path only\n");
  const controlledClient = {
    async listMessages() {
      return { messages: [{ id: gmailFixture.id, threadId: gmailFixture.threadId }] };
    },
    async getMessage({ id }) {
      assert.equal(id, gmailFixture.id);
      return structuredClone(gmailFixture);
    },
  };

  const operations = createExistingAcademicSourceOperations({
    artifactRoot: fixture.dir,
    createArtifactId: () => "gmail-artifact-1",
    gmail: {
      account: "default",
      envFile: credentialFile,
      lookbackDays: 7,
      executeLive: async ({ stagePath, manifestPath, lookbackDays }) => {
        const live = await runGmailReadonlyStagedLive({
          stagePath,
          manifestPath,
          sourceAccount: "default",
          client: controlledClient,
          logger,
          lookbackDays,
        });
        return Object.freeze({ ...live, secretValuesPrinted: false });
      },
      executeVerifier: ({ stagePath, manifestPath, account }) => {
        assert.equal(account, "default");
        const verified = verifyGmailReadonlyStageAfterExecution({
          stagePath,
          manifestPath,
          account,
        });
        return Object.freeze({ ...verified, sourceAccount: account });
      },
    },
  });
  const plan = buildSupervisedAcademicAcquisitionPlan({ gmailDue: true });

  const result = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "existing-gmail-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations,
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });

  assert.equal(result.status, "completed");
  assert.equal(result.outcomes[2].source, "gmail");
  assert.equal(result.outcomes[2].status, "verified");
  assert.equal(result.outcomes[2].phase, "publication_complete");
  assert.equal(inspectWorldStateAccess(fixture.dbPath).owner, null);
  assert.equal(inspectWorldStateAccess(fixture.dbPath).publication, null);

  const store = openStore(fixture.dbPath);
  try {
    assert.equal(store.getProjectionScope({
      sourceType: "gmail",
      sourceAccount: "default",
      scope: "academic_mail_receipts",
    }).status, "verified");
    assert.equal(store.getCurrentEntities({
      sourceType: "gmail",
      sourceAccount: "default",
      scope: "academic_mail_receipts",
    }).length >= 1, true);
  } finally {
    store.close();
  }
});


test("publication tokens reject clones, wrong bindings and reuse", async (t) => {
  const fixture = createFixture(t, "token-authority");
  const other = createFixture(t, "token-authority-other");
  const envFile = path.join(fixture.dir, "gmail.env");
  fs.writeFileSync(envFile, "# synthetic\n");
  const operations = createExistingAcademicSourceOperations({
    artifactRoot: fixture.dir,
    createArtifactId: () => "token-authority-calendar",
    calendar: {
      account: "default",
      logger,
      createClient() {
        return calendarFixtureClient();
      },
    },
    gmail: {
      account: "default",
      envFile,
      executeLive: async () => { throw new Error("must not run"); },
      executeVerifier: async () => { throw new Error("must not run"); },
    },
  });
  const owner = await acquireWorldStateOwnership({
    dbPath: fixture.dbPath,
    initialReplayDigest: fixture.digest,
    nowUnix: NOW,
  });
  const prepared = await operations.calendar.prepare({
    dbPath: fixture.dbPath,
    ownerProof: owner.ownerProof,
    cycleId: "token-authority-cycle",
    nowUnix: NOW,
    scopes: ["calendar_registry", "calendar_occurrences"],
  });
  const barrier = await establishWorldStatePublicationBarrier({
    dbPath: fixture.dbPath,
    ownerProof: owner.ownerProof,
    maxWaitMs: 0,
  });

  for (const forged of [
    { ...prepared.publicationToken },
    JSON.parse(JSON.stringify(prepared.publicationToken)),
  ]) {
    await assert.rejects(
      operations.calendar.apply({
        dbPath: fixture.dbPath,
        ownerProof: owner.ownerProof,
        publicationBarrierId: barrier.barrierId,
        publicationToken: forged,
        cycleId: "token-authority-cycle",
      }),
      { code: "invalid_publication_token" },
    );
  }

  await assert.rejects(
    operations.calendar.apply({
      dbPath: fixture.dbPath,
      ownerProof: owner.ownerProof,
      publicationBarrierId: barrier.barrierId,
      publicationToken: prepared.publicationToken,
      cycleId: "other-cycle",
    }),
    { code: "publication_token_mismatch" },
  );
  await assert.rejects(
    operations.calendar.apply({
      dbPath: other.dbPath,
      ownerProof: owner.ownerProof,
      publicationBarrierId: barrier.barrierId,
      publicationToken: prepared.publicationToken,
      cycleId: "token-authority-cycle",
    }),
    { code: "publication_token_mismatch" },
  );
  await assert.rejects(
    operations.gmail.apply({
      dbPath: fixture.dbPath,
      ownerProof: owner.ownerProof,
      publicationBarrierId: barrier.barrierId,
      publicationToken: prepared.publicationToken,
      cycleId: "token-authority-cycle",
    }),
    { code: "publication_token_mismatch" },
  );

  const applied = await operations.calendar.apply({
    dbPath: fixture.dbPath,
    ownerProof: owner.ownerProof,
    publicationBarrierId: barrier.barrierId,
    publicationToken: prepared.publicationToken,
    cycleId: "token-authority-cycle",
  });
  assert.equal(applied.status, "publication_applied");

  await assert.rejects(
    operations.calendar.apply({
      dbPath: fixture.dbPath,
      ownerProof: owner.ownerProof,
      publicationBarrierId: barrier.barrierId,
      publicationToken: prepared.publicationToken,
      cycleId: "token-authority-cycle",
    }),
    { code: "publication_token_reused" },
  );
});

test("Calendar promotion manifest substitution is rejected before alternate production mutation", async (t) => {
  const fixture = createFixture(t, "calendar-manifest-substitution");
  const other = createFixture(t, "calendar-manifest-substitution-other");
  const otherBefore = computeWorldStateDurableFingerprint(other.dbPath);
  const operations = createExistingAcademicSourceOperations({
    artifactRoot: fixture.dir,
    createArtifactId: () => "calendar-manifest-binding",
    calendar: {
      account: "default",
      logger,
      createClient() {
        return calendarFixtureClient();
      },
    },
  });
  const owner = await acquireWorldStateOwnership({
    dbPath: fixture.dbPath,
    initialReplayDigest: fixture.digest,
    nowUnix: NOW,
  });
  const prepared = await operations.calendar.prepare({
    dbPath: fixture.dbPath,
    ownerProof: owner.ownerProof,
    cycleId: "calendar-manifest-binding-cycle",
    nowUnix: NOW,
    scopes: ["calendar_registry", "calendar_occurrences"],
  });
  const manifestPath = prepared.publicationToken.promotionManifestPath;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.sourcePath = other.dbPath;
  manifest.originalArchivePath = other.dbPath + ".pre-calendar-promotion-" + NOW;
  manifest.failedCandidatePath = other.dbPath + ".failed-calendar-promotion-" + NOW;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

  const barrier = await establishWorldStatePublicationBarrier({
    dbPath: fixture.dbPath,
    ownerProof: owner.ownerProof,
    maxWaitMs: 0,
  });
  const sourceBefore = computeWorldStateDurableFingerprint(fixture.dbPath, {
    ownerProof: owner.ownerProof,
    publicationBarrierId: barrier.barrierId,
  });

  await assert.rejects(
    operations.calendar.apply({
      dbPath: fixture.dbPath,
      ownerProof: owner.ownerProof,
      publicationBarrierId: barrier.barrierId,
      publicationToken: prepared.publicationToken,
      cycleId: "calendar-manifest-binding-cycle",
    }),
    { code: "promotion_manifest_binding_mismatch" },
  );

  assert.equal(computeWorldStateDurableFingerprint(other.dbPath), otherBefore);
  assert.equal(
    computeWorldStateDurableFingerprint(fixture.dbPath, {
      ownerProof: owner.ownerProof,
      publicationBarrierId: barrier.barrierId,
    }),
    sourceBefore,
  );
});

test("Gmail promotion manifest substitution is rejected before alternate production mutation", async (t) => {
  const fixture = createFixture(t, "gmail-manifest-substitution");
  const other = createFixture(t, "gmail-manifest-substitution-other");
  const otherBefore = computeWorldStateDurableFingerprint(other.dbPath);
  const credentialFile = path.join(fixture.dir, "gmail.env");
  fs.writeFileSync(credentialFile, "# synthetic test credential path only\n");
  const operations = createExistingAcademicSourceOperations({
    artifactRoot: fixture.dir,
    createArtifactId: () => "gmail-manifest-binding",
    gmail: gmailFixtureConfig(credentialFile),
  });
  const owner = await acquireWorldStateOwnership({
    dbPath: fixture.dbPath,
    initialReplayDigest: fixture.digest,
    nowUnix: NOW,
  });
  const prepared = await operations.gmail.prepare({
    dbPath: fixture.dbPath,
    ownerProof: owner.ownerProof,
    cycleId: "gmail-manifest-binding-cycle",
    nowUnix: NOW,
    scopes: ["academic_mail_receipts"],
  });
  const manifestPath = prepared.publicationToken.promotionManifestPath;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.sourcePath = other.dbPath;
  manifest.originalArchivePath = other.dbPath + ".pre-gmail-promotion-" + NOW;
  manifest.failedCandidatePath = other.dbPath + ".failed-gmail-promotion-" + NOW;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

  const barrier = await establishWorldStatePublicationBarrier({
    dbPath: fixture.dbPath,
    ownerProof: owner.ownerProof,
    maxWaitMs: 0,
  });
  const sourceBefore = computeWorldStateDurableFingerprint(fixture.dbPath, {
    ownerProof: owner.ownerProof,
    publicationBarrierId: barrier.barrierId,
  });

  await assert.rejects(
    operations.gmail.apply({
      dbPath: fixture.dbPath,
      ownerProof: owner.ownerProof,
      publicationBarrierId: barrier.barrierId,
      publicationToken: prepared.publicationToken,
      cycleId: "gmail-manifest-binding-cycle",
    }),
    { code: "promotion_manifest_binding_mismatch" },
  );

  assert.equal(computeWorldStateDurableFingerprint(other.dbPath), otherBefore);
  assert.equal(
    computeWorldStateDurableFingerprint(fixture.dbPath, {
      ownerProof: owner.ownerProof,
      publicationBarrierId: barrier.barrierId,
    }),
    sourceBefore,
  );
});

test("provider error details cannot escape into Moodle durable run evidence or bounded logs", async (t) => {
  const fixture = createFixture(t, "provider-privacy");
  const secretCode = "oauth_access_token_secret_here";
  const secretMessage = "Bearer refresh_token_secret_here moodle_token_secret_here private_calendar_text";
  const records = [];
  const hostileLogger = {
    info(event, fields) { records.push({ event, fields }); },
    warn(event, fields) { records.push({ event, fields }); },
    error(event, fields) { records.push({ event, fields }); },
  };
  const operations = createExistingAcademicSourceOperations({
    moodle: {
      account: "emokymai.vu.lt",
      logger: hostileLogger,
      client: {
        async listCourses() {
          const error = new Error(secretMessage);
          error.code = secretCode;
          throw error;
        },
      },
    },
  });
  const owner = await acquireWorldStateOwnership({
    dbPath: fixture.dbPath,
    initialReplayDigest: fixture.digest,
    nowUnix: NOW,
  });

  const result = await operations.moodle({
    dbPath: fixture.dbPath,
    ownerProof: owner.ownerProof,
    refreshSources: ["courses"],
    refreshScopes: ["active_courses"],
    cycleId: "privacy-cycle",
    nowUnix: NOW,
  });
  assert.deepEqual(result, { status: "failed" });

  const store = openStore(fixture.dbPath, { ownerProof: owner.ownerProof });
  try {
    const run = store.getLatestRunForScope({
      sourceType: "vu_moodle",
      sourceAccount: "emokymai.vu.lt",
      scope: "active_courses",
    });
    assert.equal(run.status, "failed");
    assert.equal(run.errorCode, "moodle_provider_read_failed");
  } finally {
    store.close();
  }

  const serialized = JSON.stringify({ result, records });
  for (const sentinel of [
    secretCode,
    "Bearer",
    "refresh_token_secret_here",
    "moodle_token_secret_here",
    "private_calendar_text",
  ]) {
    assert.equal(serialized.includes(sentinel), false);
  }
  assert.equal(records.some((record) => record.fields?.error_code === "source_operation_failed"), true);
});

test("bounded logger snapshots admitted method references before async execution", async (t) => {
  const fixture = createFixture(t, "logger-snapshot");
  const original = [];
  const mutated = [];
  const mutableLogger = {
    info(event, fields) { original.push(["info", event, fields]); },
    warn(event, fields) { original.push(["warn", event, fields]); },
    error(event, fields) { original.push(["error", event, fields]); },
  };
  const operations = createExistingAcademicSourceOperations({
    moodle: {
      account: "emokymai.vu.lt",
      logger: mutableLogger,
      client: {
        async listCourses() {
          return [{
            id: 303,
            fullname: "Snapshot Course",
            shortname: "SNAP",
            startdate: NOW - 10,
            enddate: NOW + 10_000,
            enablecompletion: 1,
          }];
        },
      },
    },
  });
  mutableLogger.info = (...args) => mutated.push(["info", ...args]);
  mutableLogger.warn = (...args) => mutated.push(["warn", ...args]);
  mutableLogger.error = (...args) => mutated.push(["error", ...args]);

  const plan = buildSupervisedAcademicAcquisitionPlan({ moodleRefreshSources: ["courses"] });
  const result = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "logger-snapshot-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations,
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });
  assert.equal(result.status, "completed");
  assert.equal(original.length > 0, true);
  assert.equal(mutated.length, 0);
});

test("partial Moodle success followed by failure blocks later sources and leaves recovery residue", async (t) => {
  const fixture = createFixture(t, "moodle-partial-failure");
  const operations = createExistingAcademicSourceOperations({
    artifactRoot: fixture.dir,
    moodle: {
      account: "emokymai.vu.lt",
      logger,
      client: {
        async getSiteInfo() {
          return {
            siteurl: "https://emokymai.vu.lt",
            release: "synthetic",
            functions: [...READ_ONLY_FUNCTIONS].map((name) => ({ name })),
          };
        },
        async listCourses() {
          const error = new Error("synthetic later-scope failure");
          error.code = "synthetic_secret_code";
          throw error;
        },
      },
    },
    calendar: {
      account: "default",
      logger,
      createClient() {
        throw new Error("Calendar must not run after partial Moodle failure");
      },
    },
  });
  const plan = buildSupervisedAcademicAcquisitionPlan({
    moodleRefreshSources: ["capabilities", "courses"],
    calendarRegistryDue: true,
  });

  const result = await runSupervisedAcademicAcquisitionCycle({
    dbPath: fixture.dbPath,
    cycleId: "moodle-partial-failure-cycle",
    executionAuthority: createSupervisedAcquisitionAuthority({ approved: true }),
    initialReplayDigest: fixture.digest,
    plan,
    operations,
    nowUnix: NOW,
    publicationMaxWaitMs: 0,
  });

  assert.equal(result.status, "recovery_required");
  assert.equal(result.recoveryRequired, true);
  assert.equal(result.finalReplayDigest, null);
  assert.equal(result.outcomes[0].source, "moodle");
  assert.equal(result.outcomes[0].status, "failed");
  assert.equal(result.outcomes[1].source, "calendar");
  assert.equal(result.outcomes[1].status, "blocked");
  assert.ok(inspectWorldStateAccess(fixture.dbPath).owner);
});

function calendarFixtureClient() {
  return {
    async listCalendars() {
      return {
        items: [{
          id: "primary",
          summary: "Primary",
          timeZone: "Europe/Vilnius",
          primary: true,
          accessRole: "owner",
        }],
      };
    },
    async listOccurrences() {
      return {
        items: [{
          id: "event-binding",
          status: "confirmed",
          summary: "Binding Test",
          location: "Room 201",
          start: { dateTime: "2027-01-16T10:00:00+02:00", timeZone: "Europe/Vilnius" },
          end: { dateTime: "2027-01-16T11:00:00+02:00", timeZone: "Europe/Vilnius" },
        }],
      };
    },
  };
}

function gmailFixtureConfig(credentialFile) {
  const controlledClient = {
    async listMessages() {
      return { messages: [{ id: gmailFixture.id, threadId: gmailFixture.threadId }] };
    },
    async getMessage({ id }) {
      assert.equal(id, gmailFixture.id);
      return structuredClone(gmailFixture);
    },
  };
  return {
    account: "default",
    envFile: credentialFile,
    lookbackDays: 7,
    executeLive: async ({ stagePath, manifestPath, lookbackDays }) => {
      const live = await runGmailReadonlyStagedLive({
        stagePath,
        manifestPath,
        sourceAccount: "default",
        client: controlledClient,
        logger,
        lookbackDays,
      });
      return Object.freeze({ ...live, secretValuesPrinted: false });
    },
    executeVerifier: ({ stagePath, manifestPath, account }) => {
      assert.equal(account, "default");
      const verified = verifyGmailReadonlyStageAfterExecution({
        stagePath,
        manifestPath,
        account,
      });
      return Object.freeze({ ...verified, sourceAccount: account });
    },
  };
}

function createFixture(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jarvis-acq1bb-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "world-state.sqlite");
  const store = openStore(dbPath);
  store.close();
  const replay = verifyReplay(dbPath);
  assert.equal(replay.matched, true);
  return { dir, dbPath, digest: replay.actualDigest };
}
