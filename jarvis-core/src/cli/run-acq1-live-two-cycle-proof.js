import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { MoodleClient } from "../../../vu-moodle-connector/src/moodle-client.js";
import { sha256 } from "../canonical.js";
import { ConfigurationError, loadConfig } from "../config.js";
import { createLogger } from "../logger.js";
import {
  buildCurrentAcademicAcquisitionPlan,
  createExistingAcademicSourceOperations,
} from "../academic/supervised-acquisition-existing-sources.js";
import {
  runControlledAcademicTwoCycleProof,
} from "../academic/supervised-acquisition-live-proof.js";
import {
  combineProviderHttpTelemetry,
  createProviderHttpTelemetry,
} from "../academic/provider-operation-telemetry.js";
import {
  sanitizedGmailStageChildEnv,
} from "../academic/gmail-readonly-stage-operator-boundary.js";
import {
  createGoogleCalendarClientFromEnv,
  googleCalendarSecretValues,
  loadGoogleCalendarEnvFile,
  resolveGoogleCalendarConnectionId,
} from "../connectors/google-calendar-runtime.js";

const VERSION = "acq1-controlled-live-two-cycle-cli-v1";
const DEFAULT_ARTIFACT_ROOT = "./data/acq1-live-proof";
const DEFAULT_CALENDAR_ENV = "./data/credentials/google-calendar.env";
const DEFAULT_GMAIL_ENV = "./data/credentials/gmail-readonly.env";
const CHILD_TIMEOUT_MS = 180_000;
const CHILD_MAX_BUFFER = 2 * 1024 * 1024;

const gmailLiveCli = fileURLToPath(new URL("./ingest-gmail-readonly-stage.js", import.meta.url));
const gmailVerifierCli = fileURLToPath(new URL("./verify-gmail-readonly-stage.js", import.meta.url));
const gmailAccountResolverCli = fileURLToPath(new URL("./resolve-gmail-readonly-source-account.js", import.meta.url));

try {
  const args = parseArgs(process.argv.slice(2));
  if (!args.applyReadOnlyTwoCycleProof) {
    throw new ConfigurationError(
      "Controlled live proof requires explicit --apply-read-only-two-cycle-proof",
    );
  }
  if (process.env.GITHUB_ACTIONS === "true") {
    throw errorWithCode(
      "Controlled live provider proof is forbidden in GitHub Actions",
      "hosted_live_proof_forbidden",
    );
  }

  const config = loadConfig();
  if (config.operationMode !== "read_only" || config.allowNetwork !== true) {
    throw new ConfigurationError(
      "Controlled live proof requires JARVIS_OPERATION_MODE=read_only and JARVIS_ALLOW_NETWORK=true",
    );
  }
  const moodleToken = process.env.VU_MOODLE_TOKEN;
  if (typeof moodleToken !== "string" || moodleToken.length < 8) {
    throw new ConfigurationError("Controlled live proof requires VU_MOODLE_TOKEN");
  }

  const artifactRoot = path.resolve(args.artifactRoot);
  fs.mkdirSync(artifactRoot, { recursive: true, mode: 0o700 });

  const calendarCredentialEnv = loadGoogleCalendarEnvFile(path.resolve(args.calendarEnvFile));
  const calendarEnv = Object.freeze({ ...process.env, ...calendarCredentialEnv });
  const calendarAccount = resolveGoogleCalendarConnectionId(calendarEnv);

  const gmailEnvFile = path.resolve(args.gmailEnvFile);
  const gmailIdentity = runChildJson({
    cliPath: gmailAccountResolverCli,
    childArgs: ["--env", gmailEnvFile],
    env: sanitizedGmailStageChildEnv(process.env, { live: false }),
    phase: "gmail_account_resolver",
  });
  if (gmailIdentity?.status !== "resolved" || typeof gmailIdentity.sourceAccount !== "string") {
    throw errorWithCode("Gmail source account could not be resolved", "gmail_account_resolution_failed");
  }

  const moodleAccount = new URL(config.moodleBaseUrl).host;
  const admittedAtUnix = Math.floor(Date.now() / 1_000);
  const current = buildCurrentAcademicAcquisitionPlan({
    dbPath: config.dbPath,
    moodleAccount,
    calendarAccount,
    gmailAccount: gmailIdentity.sourceAccount,
    nowUnix: admittedAtUnix,
  });

  const proof = await runControlledAcademicTwoCycleProof({
    dbPath: config.dbPath,
    buildPlan: async ({ ordinal, initialReplayDigest, nowUnix }) => {
      if (ordinal === 1) {
        if (current.initialReplayDigest !== initialReplayDigest) {
          throw errorWithCode("Admission plan generation changed", "planning_generation_mismatch");
        }
        return current;
      }
      return buildCurrentAcademicAcquisitionPlan({
        dbPath: config.dbPath,
        moodleAccount,
        calendarAccount,
        gmailAccount: gmailIdentity.sourceAccount,
        nowUnix,
      });
    },
    initialReplayDigest: current.initialReplayDigest,
    nowUnix: admittedAtUnix,
    publicationMaxWaitMs: args.publicationMaxWaitMs,
    createOperations: async ({ ordinal, cycleId, plan }) => createLiveCycleOperations({
      ordinal,
      cycleId,
      plan,
      artifactRoot,
      moodleBaseUrl: config.moodleBaseUrl,
      moodleToken,
      calendarEnv,
      calendarAccount,
      gmailEnvFile,
      gmailAccount: gmailIdentity.sourceAccount,
      gmailLookbackDays: args.gmailLookbackDays,
      calendarHorizonDays: args.calendarHorizonDays,
      calendarLookbackSeconds: args.calendarLookbackSeconds,
      calendarPageSize: args.calendarPageSize,
    }),
  });

  const liveProofVerified = proof.status === "verified_two_cycle_sequence"
    && proof.planMode === "canonical_due_skip_recomputed_each_cycle"
    && proof.evidenceAuthority === "injected_untrusted"
    && proof.authoritativeLiveProof === false
    && proof.continuityVerified === true
    && proof.cycleCount === 2;
  const output = Object.freeze({
    version: VERSION,
    status: liveProofVerified ? "verified_two_cycle_live_proof" : proof.status,
    evidenceAuthority: "repository_controlled_local_cli_v1",
    authoritativeLiveProof: liveProofVerified,
    operationMode: config.operationMode,
    networkUsed: true,
    proof,
    admissionFreshness: current.evidence,
    admissionPlanDigest: sha256(current.plan),
    proofPlanningMode: proof.planMode,
    gmailCredentialInstanceBound: true,
    gmailProviderMailboxIdentityVerified: false,
    providerWriteAuthorized: false,
    externalWriteAuthorized: false,
    schedulerAuthorized: false,
    modelExecutionPerformed: false,
    semanticGmailAuthority: false,
    teamsTrustedAuthority: false,
    credentialValuesReturned: false,
    providerContentReturned: false,
  });
  process.stdout.write(JSON.stringify(output, null, 2) + "\n");
  if (!liveProofVerified) process.exitCode = 2;
} catch (error) {
  process.stderr.write(JSON.stringify({
    version: VERSION,
    status: "live_two_cycle_proof_failed",
    errorCode: safeErrorCode(error),
    providerWriteAuthorized: false,
    externalWriteAuthorized: false,
    schedulerAuthorized: false,
    modelExecutionPerformed: false,
    credentialValuesReturned: false,
    providerContentReturned: false,
  }) + "\n");
  process.exitCode = 1;
}

async function createLiveCycleOperations({
  ordinal,
  cycleId,
  plan,
  artifactRoot,
  moodleBaseUrl,
  moodleToken,
  calendarEnv,
  calendarAccount,
  gmailEnvFile,
  gmailAccount,
  gmailLookbackDays,
  calendarHorizonDays,
  calendarLookbackSeconds,
  calendarPageSize,
}) {
  const moodleHttp = createProviderHttpTelemetry({
    provider: "moodle",
    fetchImpl: globalThis.fetch,
    maxAttempts: 5_000,
  });
  const calendarHttp = createProviderHttpTelemetry({
    provider: "calendar",
    fetchImpl: globalThis.fetch,
    maxAttempts: 5_000,
  });
  const calendarOauthHttp = createProviderHttpTelemetry({
    provider: "calendar_oauth",
    fetchImpl: globalThis.fetch,
    maxAttempts: 100,
  });

  const moodleLogger = createLogger({
    level: "warn",
    secrets: [moodleToken],
  });
  const calendarLogger = createLogger({
    level: "warn",
    secrets: googleCalendarSecretValues(calendarEnv),
  });
  const moodleClient = new MoodleClient({
    baseUrl: moodleBaseUrl,
    token: moodleToken,
    fetchImpl: moodleHttp.fetchImpl,
  });

  const ownerFingerprints = new Set();
  const barrierFingerprints = [];
  const artifactFingerprints = [];
  let gmailTelemetry = null;

  const raw = createExistingAcademicSourceOperations({
    artifactRoot,
    createArtifactId: () => {
      const artifactId = "p" + ordinal + "-" + randomUUID();
      artifactFingerprints.push(sha256(artifactId));
      return artifactId;
    },
    moodle: {
      account: new URL(moodleBaseUrl).host,
      client: moodleClient,
      logger: moodleLogger,
    },
    calendar: {
      account: calendarAccount,
      logger: calendarLogger,
      horizonDays: calendarHorizonDays,
      lookbackSeconds: calendarLookbackSeconds,
      pageSize: calendarPageSize,
      async createClient(options) {
        if (options?.maxPages !== 1) {
          throw errorWithCode("Calendar binding did not request maxPages=1", "calendar_page_bound_missing");
        }
        return createGoogleCalendarClientFromEnv(calendarEnv, {
          oauth: { fetchImpl: calendarOauthHttp.fetchImpl },
          client: {
            fetchImpl: calendarHttp.fetchImpl,
            maxPages: 1,
          },
        });
      },
    },
    gmail: {
      account: gmailAccount,
      envFile: gmailEnvFile,
      lookbackDays: gmailLookbackDays,
      executeLive: async ({ stagePath, manifestPath, envFile, lookbackDays }) => {
        const live = runChildJson({
          cliPath: gmailLiveCli,
          childArgs: [
            "--stage", stagePath,
            ...(manifestPath ? ["--manifest", manifestPath] : []),
            "--env", envFile,
            "--lookback-days", String(lookbackDays),
          ],
          env: sanitizedGmailStageChildEnv(process.env, { live: true }),
          phase: "gmail_live",
        });
        gmailTelemetry = normalizeGmailChildTelemetry(live);
        return live;
      },
      executeVerifier: async ({ stagePath, manifestPath, account }) => runChildJson({
        cliPath: gmailVerifierCli,
        childArgs: [
          "--stage", stagePath,
          ...(manifestPath ? ["--manifest", manifestPath] : []),
          "--account", account,
        ],
        env: sanitizedGmailStageChildEnv(process.env, { live: false }),
        phase: "gmail_verifier",
      }),
    },
  });

  const observeOwner = (ownerProof) => {
    if (!ownerProof || typeof ownerProof.ownerId !== "string") {
      throw errorWithCode("Owner proof observation failed", "live_proof_owner_evidence_invalid");
    }
    ownerFingerprints.add(sha256(ownerProof.ownerId));
  };
  const observeBarrier = (publicationBarrierId) => {
    if (typeof publicationBarrierId !== "string" || publicationBarrierId.length < 1) {
      throw errorWithCode("Publication barrier observation failed", "live_proof_barrier_evidence_invalid");
    }
    barrierFingerprints.push(sha256(publicationBarrierId));
  };

  const operations = Object.freeze({
    moodle: async (input) => {
      observeOwner(input.ownerProof);
      return raw.moodle(input);
    },
    calendar: Object.freeze({
      prepare: async (input) => {
        observeOwner(input.ownerProof);
        return raw.calendar.prepare(input);
      },
      apply: async (input) => {
        observeOwner(input.ownerProof);
        observeBarrier(input.publicationBarrierId);
        return raw.calendar.apply(input);
      },
    }),
    gmail: Object.freeze({
      prepare: async (input) => {
        observeOwner(input.ownerProof);
        return raw.gmail.prepare(input);
      },
      apply: async (input) => {
        observeOwner(input.ownerProof);
        observeBarrier(input.publicationBarrierId);
        return raw.gmail.apply(input);
      },
    }),
  });

  return Object.freeze({
    operations,
    snapshotEvidence() {
      const decisions = Object.freeze(Object.fromEntries(
        plan.sources.map((step) => [step.source, step.decision]),
      ));
      const anyRefresh = Object.values(decisions).some((decision) => decision === "refresh");
      const expectedPublications = Number(decisions.calendar === "refresh")
        + Number(decisions.gmail === "refresh");
      if (ownerFingerprints.size !== (anyRefresh ? 1 : 0)
        || barrierFingerprints.length !== expectedPublications
        || artifactFingerprints.length !== expectedPublications
        || (decisions.gmail === "refresh" && gmailTelemetry === null)) {
        throw errorWithCode("Cycle proof observations are incomplete", "live_proof_evidence_incomplete");
      }
      return Object.freeze({
        ownerFingerprint: anyRefresh ? [...ownerFingerprints][0] : null,
        barrierFingerprints: Object.freeze([...barrierFingerprints]),
        artifactFingerprints: Object.freeze([...artifactFingerprints]),
        telemetry: Object.freeze({
          moodle: combineProviderHttpTelemetry({
            provider: "moodle",
            providerHttp: moodleHttp,
          }),
          calendar: combineProviderHttpTelemetry({
            provider: "calendar",
            providerHttp: calendarHttp,
            oauthHttp: calendarOauthHttp,
          }),
          gmail: gmailTelemetry || zeroProviderTelemetry("gmail"),
        }),
      });
    },
  });
}

function zeroProviderTelemetry(provider) {
  return Object.freeze({
    provider,
    providerHttpAttempts: 0,
    oauthHttpAttempts: 0,
    totalHttpAttempts: 0,
    providerHttpLimitReached: false,
    oauthHttpLimitReached: false,
  });
}

function normalizeGmailChildTelemetry(value) {
  if (!value || typeof value !== "object"
    || !Number.isInteger(value.providerHttpAttempts) || value.providerHttpAttempts < 0
    || !Number.isInteger(value.oauthHttpAttempts) || value.oauthHttpAttempts < 0
    || !Number.isInteger(value.totalHttpAttempts)
    || value.totalHttpAttempts !== value.providerHttpAttempts + value.oauthHttpAttempts
    || typeof value.providerHttpLimitReached !== "boolean"
    || typeof value.oauthHttpLimitReached !== "boolean") {
    throw errorWithCode("Gmail live child telemetry is invalid", "gmail_live_telemetry_invalid");
  }
  return Object.freeze({
    provider: "gmail",
    providerHttpAttempts: value.providerHttpAttempts,
    oauthHttpAttempts: value.oauthHttpAttempts,
    totalHttpAttempts: value.totalHttpAttempts,
    providerHttpLimitReached: value.providerHttpLimitReached,
    oauthHttpLimitReached: value.oauthHttpLimitReached,
  });
}

function runChildJson({ cliPath, childArgs, env, phase }) {
  const child = spawnSync(process.execPath, [cliPath, ...childArgs], {
    cwd: process.cwd(),
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: CHILD_TIMEOUT_MS,
    maxBuffer: CHILD_MAX_BUFFER,
  });
  if (child.error?.code === "ETIMEDOUT" || child.status === null) {
    throw errorWithCode("Live proof child timed out", phase + "_timeout");
  }
  if (child.status !== 0) {
    const diagnostic = parseLastJson(child.stderr) || parseLastJson(child.stdout);
    const code = boundedErrorCode(diagnostic?.errorCode) || (phase + "_failed");
    throw errorWithCode("Live proof child failed", code);
  }
  const value = parseLastJson(child.stdout);
  if (!value || typeof value !== "object") {
    throw errorWithCode("Live proof child output was invalid", phase + "_output_invalid");
  }
  return value;
}

function parseLastJson(text) {
  if (typeof text !== "string") return null;
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).reverse();
  for (const line of lines) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch {
      // Ignore non-JSON process noise.
    }
  }
  return null;
}

function parseArgs(args) {
  const output = {
    applyReadOnlyTwoCycleProof: false,
    artifactRoot: DEFAULT_ARTIFACT_ROOT,
    calendarEnvFile: DEFAULT_CALENDAR_ENV,
    gmailEnvFile: DEFAULT_GMAIL_ENV,
    gmailLookbackDays: 7,
    calendarHorizonDays: 14,
    calendarLookbackSeconds: 86_400,
    calendarPageSize: 100,
    publicationMaxWaitMs: 5_000,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--apply-read-only-two-cycle-proof") output.applyReadOnlyTwoCycleProof = true;
    else if (arg === "--artifact-root") output.artifactRoot = args[++index] || null;
    else if (arg === "--calendar-env") output.calendarEnvFile = args[++index] || null;
    else if (arg === "--gmail-env") output.gmailEnvFile = args[++index] || null;
    else if (arg === "--gmail-lookback-days") output.gmailLookbackDays = boundedInteger(args[++index], 1, 14, "gmail-lookback-days");
    else if (arg === "--calendar-horizon-days") output.calendarHorizonDays = boundedInteger(args[++index], 1, 30, "calendar-horizon-days");
    else if (arg === "--calendar-lookback-seconds") output.calendarLookbackSeconds = boundedInteger(args[++index], 0, 3 * 86_400, "calendar-lookback-seconds");
    else if (arg === "--calendar-page-size") output.calendarPageSize = boundedInteger(args[++index], 1, 250, "calendar-page-size");
    else if (arg === "--publication-max-wait-ms") output.publicationMaxWaitMs = boundedInteger(args[++index], 0, 5_000, "publication-max-wait-ms");
    else throw errorWithCode("Unknown live proof argument", "invalid_live_proof_argument");
  }
  for (const key of ["artifactRoot", "calendarEnvFile", "gmailEnvFile"]) {
    if (typeof output[key] !== "string" || output[key].length < 1 || output[key].length > 4_096) {
      throw errorWithCode("Live proof path argument is invalid", "invalid_live_proof_argument");
    }
  }
  return output;
}

function boundedInteger(value, min, max, name) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw errorWithCode(name + " is out of bounds", "invalid_live_proof_argument");
  }
  return parsed;
}

function boundedErrorCode(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,79}$/.test(value) ? value : null;
}

function safeErrorCode(error) {
  return boundedErrorCode(error?.code) || "controlled_live_proof_error";
}

function errorWithCode(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}
