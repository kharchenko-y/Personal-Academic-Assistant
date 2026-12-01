// SDR-1 CLI: one owner-granted, supervised, read-only academic refresh cycle.
// See docs/jarvis/SDR1_SUPERVISED_REFRESH.md. This is NOT the ACQ-1 two-cycle
// proof and creates no scheduler task itself.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { MoodleClient } from "../../../vu-moodle-connector/src/moodle-client.js";
import { ConfigurationError, loadConfig } from "../config.js";
import { createLogger } from "../logger.js";
import { createSdr1Publisher } from "../academic/sdr1-publication.js";
import { createExistingAcademicSourceOperations } from "../academic/supervised-acquisition-existing-sources.js";
import {
  combineProviderHttpTelemetry,
  createProviderHttpTelemetry,
} from "../academic/provider-operation-telemetry.js";
import { sanitizedGmailStageChildEnv } from "../academic/gmail-readonly-stage-operator-boundary.js";
import {
  createGoogleCalendarClientFromEnv,
  googleCalendarSecretValues,
  loadGoogleCalendarEnvFile,
  resolveGoogleCalendarConnectionId,
} from "../connectors/google-calendar-runtime.js";
import { createGoogleOAuthAccessTokenProviderFromEnv } from "../connectors/google-oauth-token-provider.js";
import {
  SDR1_VERSION,
  createCalendarPreflight,
  createMoodlePreflight,
  loadMoodleTokenFromEnvFile,
  runSdr1SupervisedRefresh,
  sdr1ExitCode,
  writeSdr1RefusalReceipt,
} from "../academic/sdr1-supervised-refresh.js";

const DEFAULT_STATE_DIR = "./data/sdr1-refresh";
const DEFAULT_MOODLE_ENV = "./data/credentials/moodle.env";
const DEFAULT_CALENDAR_ENV = "./data/credentials/google-calendar.env";
const DEFAULT_GMAIL_ENV = "./data/credentials/gmail-readonly.env";
const CHILD_TIMEOUT_MS = 180_000;
const CHILD_MAX_BUFFER = 2 * 1024 * 1024;

const gmailLiveCli = fileURLToPath(new URL("./ingest-gmail-readonly-stage.js", import.meta.url));
const gmailVerifierCli = fileURLToPath(new URL("./verify-gmail-readonly-stage.js", import.meta.url));
const gmailAccountResolverCli = fileURLToPath(new URL("./resolve-gmail-readonly-source-account.js", import.meta.url));

let refusalStateDir = null;
try {
  const args = parseArgs(process.argv.slice(2));
  refusalStateDir = path.resolve(args.stateDir);
  if (!args.apply) {
    throw errorWithCode("SDR-1 refresh requires explicit --apply-read-only-refresh", "sdr1_apply_flag_missing");
  }
  if (process.env.GITHUB_ACTIONS === "true" || process.env.CI === "true") {
    throw errorWithCode("SDR-1 live refresh is forbidden in CI", "sdr1_ci_forbidden");
  }
  const config = loadConfig();
  if (config.operationMode !== "read_only" || config.allowNetwork !== true) {
    throw errorWithCode(
      "SDR-1 refresh requires JARVIS_OPERATION_MODE=read_only and JARVIS_ALLOW_NETWORK=true",
      "sdr1_operation_mode_not_read_only",
    );
  }

  const stateDir = path.resolve(args.stateDir);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const grantPath = path.resolve(args.grantPath ?? path.join(stateDir, "grant.json"));
  const credentials = {};

  const receipt = await runSdr1SupervisedRefresh({
    stateDir,
    grantPath,
    dbPath: config.dbPath,
    publicationMaxWaitMs: args.publicationMaxWaitMs,
    // Published generation (#181): only with an explicit root; off by default.
    publisher: args.generationPublicationRoot === null
      ? null
      : createSdr1Publisher({ root: path.resolve(args.generationPublicationRoot), dbPath: config.dbPath }),
    // Credential files are read only after the kill switch, recovery latch,
    // grant, single-flight and World State checks passed, only for granted
    // sources, one source at a time (a broken source is excluded alone).
    resolveAccount: async (source) => {
      if (source === "moodle") {
        credentials.moodleToken = loadMoodleTokenFromEnvFile(path.resolve(args.moodleEnvFile));
        return new URL(config.moodleBaseUrl).host;
      }
      if (source === "calendar") {
        const calendarCredentialEnv = loadGoogleCalendarEnvFile(path.resolve(args.calendarEnvFile));
        credentials.calendarEnv = Object.freeze({ ...process.env, ...calendarCredentialEnv });
        return resolveGoogleCalendarConnectionId(credentials.calendarEnv);
      }
      if (source === "gmail") {
        const envFile = path.resolve(args.gmailEnvFile);
        const identity = runChildJson({
          cliPath: gmailAccountResolverCli,
          childArgs: ["--env", envFile],
          env: sanitizedGmailStageChildEnv(process.env, { live: false }),
          phase: "gmail_account_resolver",
        });
        if (identity?.status !== "resolved" || typeof identity.sourceAccount !== "string") {
          throw errorWithCode("Gmail source account could not be resolved", "gmail_account_resolution_failed");
        }
        credentials.gmailEnvFile = envFile;
        credentials.gmailAccount = identity.sourceAccount;
        return identity.sourceAccount;
      }
      throw errorWithCode("Unknown SDR-1 source", "sdr1_unknown_source");
    },
    preflights: {
      // One read-only site-info call: credential accepted, expected site,
      // required functions enabled, same pinned user.
      moodle: async (input) => createMoodlePreflight({
        getSiteInfo: () => new MoodleClient({
          baseUrl: config.moodleBaseUrl,
          token: credentials.moodleToken,
          maxRetries: 0,
        }).getSiteInfo(),
        expectedHost: new URL(config.moodleBaseUrl).host,
        stateDir,
      })(input),
      // One OAuth token exchange; no Calendar data is read. Gmail has no
      // parent-process preflight: its credentials stay inside the sanitized
      // Gmail child processes, and as the last source a Gmail failure cannot
      // block another source.
      calendar: async (input) => createCalendarPreflight({
        getAccessToken: () => createGoogleOAuthAccessTokenProviderFromEnv(credentials.calendarEnv, { maxRetries: 0 })(),
      })(input),
    },
    createOperations: async ({ plan, artifactRoot }) => createLiveOperations({
      plan,
      artifactRoot,
      moodleBaseUrl: config.moodleBaseUrl,
      credentials,
      args,
    }),
  });

  process.stdout.write(JSON.stringify(receipt, null, 2) + "\n");
  process.exitCode = sdr1ExitCode(receipt);
} catch (error) {
  // Visible to the owner through latest-receipt.json even when the run was
  // refused before it could start (e.g. a stray JARVIS_* variable).
  writeSdr1RefusalReceipt(refusalStateDir, { errorCode: safeErrorCode(error) });
  process.stderr.write(JSON.stringify({
    version: SDR1_VERSION,
    status: "sdr1_refresh_preflight_failed",
    errorCode: safeErrorCode(error),
    providerWriteAuthorized: false,
    externalWriteAuthorized: false,
    credentialValuesReturned: false,
    providerContentReturned: false,
  }) + "\n");
  process.exitCode = 1;
}

function createLiveOperations({ plan, artifactRoot, moodleBaseUrl, credentials, args }) {
  const decisions = Object.fromEntries(plan.sources.map((step) => [step.source, step.decision]));
  const moodleHttp = createProviderHttpTelemetry({ provider: "moodle", fetchImpl: globalThis.fetch, maxAttempts: 5_000 });
  const calendarHttp = createProviderHttpTelemetry({ provider: "calendar", fetchImpl: globalThis.fetch, maxAttempts: 5_000 });
  const calendarOauthHttp = createProviderHttpTelemetry({ provider: "calendar_oauth", fetchImpl: globalThis.fetch, maxAttempts: 100 });
  let gmailTelemetry = null;

  const bindings = { artifactRoot };
  if (decisions.moodle === "refresh") {
    if (typeof credentials.moodleToken !== "string") throw errorWithCode("Moodle credential missing", "sdr1_moodle_env_missing");
    bindings.moodle = {
      account: new URL(moodleBaseUrl).host,
      client: new MoodleClient({ baseUrl: moodleBaseUrl, token: credentials.moodleToken, fetchImpl: moodleHttp.fetchImpl }),
      logger: createLogger({ level: "warn", secrets: [credentials.moodleToken] }),
    };
  }
  if (decisions.calendar === "refresh") {
    const calendarEnv = credentials.calendarEnv;
    if (!calendarEnv) throw errorWithCode("Calendar credential missing", "sdr1_calendar_env_missing");
    bindings.calendar = {
      account: resolveGoogleCalendarConnectionId(calendarEnv),
      logger: createLogger({ level: "warn", secrets: googleCalendarSecretValues(calendarEnv) }),
      horizonDays: args.calendarHorizonDays,
      lookbackSeconds: args.calendarLookbackSeconds,
      pageSize: args.calendarPageSize,
      async createClient(options) {
        if (options?.maxPages !== 1) {
          throw errorWithCode("Calendar binding did not request maxPages=1", "calendar_page_bound_missing");
        }
        return createGoogleCalendarClientFromEnv(calendarEnv, {
          oauth: { fetchImpl: calendarOauthHttp.fetchImpl },
          client: { fetchImpl: calendarHttp.fetchImpl, maxPages: 1 },
        });
      },
    };
  }
  if (decisions.gmail === "refresh") {
    if (typeof credentials.gmailEnvFile !== "string" || typeof credentials.gmailAccount !== "string") throw errorWithCode("Gmail credential missing", "sdr1_gmail_env_missing");
    bindings.gmail = {
      account: credentials.gmailAccount,
      envFile: credentials.gmailEnvFile,
      lookbackDays: args.gmailLookbackDays,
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
        gmailTelemetry = live;
        return live;
      },
      executeVerifier: async ({ stagePath, manifestPath, account }) => runChildJson({
        cliPath: gmailVerifierCli,
        childArgs: ["--stage", stagePath, ...(manifestPath ? ["--manifest", manifestPath] : []), "--account", account],
        env: sanitizedGmailStageChildEnv(process.env, { live: false }),
        phase: "gmail_verifier",
      }),
    };
  }
  return Object.freeze({
    operations: createExistingAcademicSourceOperations(bindings),
    snapshotTelemetry() {
      return {
        moodle: combineProviderHttpTelemetry({ provider: "moodle", providerHttp: moodleHttp }),
        calendar: combineProviderHttpTelemetry({ provider: "calendar", providerHttp: calendarHttp, oauthHttp: calendarOauthHttp }),
        gmail: gmailTelemetry,
      };
    },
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
    throw errorWithCode("SDR-1 child timed out", phase + "_timeout");
  }
  if (child.status !== 0) {
    const diagnostic = parseLastJson(child.stderr) || parseLastJson(child.stdout);
    throw errorWithCode("SDR-1 child failed", boundedErrorCode(diagnostic?.errorCode) || (phase + "_failed"));
  }
  const value = parseLastJson(child.stdout);
  if (!value || typeof value !== "object") {
    throw errorWithCode("SDR-1 child output was invalid", phase + "_output_invalid");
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

function parseArgs(argv) {
  const output = {
    apply: false,
    stateDir: DEFAULT_STATE_DIR,
    grantPath: null,
    moodleEnvFile: DEFAULT_MOODLE_ENV,
    calendarEnvFile: DEFAULT_CALENDAR_ENV,
    gmailEnvFile: DEFAULT_GMAIL_ENV,
    gmailLookbackDays: 7,
    calendarHorizonDays: 14,
    calendarLookbackSeconds: 86_400,
    calendarPageSize: 100,
    publicationMaxWaitMs: 5_000,
    generationPublicationRoot: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--apply-read-only-refresh") output.apply = true;
    else if (arg === "--state-dir") output.stateDir = argv[++index] || null;
    else if (arg === "--grant") output.grantPath = argv[++index] || null;
    else if (arg === "--moodle-env") output.moodleEnvFile = argv[++index] || null;
    else if (arg === "--calendar-env") output.calendarEnvFile = argv[++index] || null;
    else if (arg === "--gmail-env") output.gmailEnvFile = argv[++index] || null;
    else if (arg === "--gmail-lookback-days") output.gmailLookbackDays = boundedInteger(argv[++index], 1, 14);
    else if (arg === "--calendar-horizon-days") output.calendarHorizonDays = boundedInteger(argv[++index], 1, 30);
    else if (arg === "--calendar-lookback-seconds") output.calendarLookbackSeconds = boundedInteger(argv[++index], 0, 3 * 86_400);
    else if (arg === "--calendar-page-size") output.calendarPageSize = boundedInteger(argv[++index], 1, 250);
    else if (arg === "--generation-publication-root") output.generationPublicationRoot = argv[++index] || "";
    else if (arg === "--publication-max-wait-ms") output.publicationMaxWaitMs = boundedInteger(argv[++index], 0, 5_000);
    else throw errorWithCode("Unknown SDR-1 argument", "sdr1_invalid_argument");
  }
  for (const key of ["stateDir", "moodleEnvFile", "calendarEnvFile", "gmailEnvFile"]) {
    if (typeof output[key] !== "string" || output[key].length < 1 || output[key].length > 4_096) {
      throw errorWithCode("SDR-1 path argument is invalid", "sdr1_invalid_argument");
    }
  }
  if (output.generationPublicationRoot !== null && (output.generationPublicationRoot.length < 1
    || output.generationPublicationRoot.length > 1_024 || !path.isAbsolute(output.generationPublicationRoot))) {
    throw errorWithCode("SDR-1 generation publication root is invalid", "sdr1_invalid_argument");
  }
  if (output.grantPath !== null && (typeof output.grantPath !== "string" || output.grantPath.length > 4_096)) {
    throw errorWithCode("SDR-1 grant path is invalid", "sdr1_invalid_argument");
  }
  return output;
}

function boundedInteger(value, min, max) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw errorWithCode("SDR-1 numeric argument is out of bounds", "sdr1_invalid_argument");
  }
  return parsed;
}

function boundedErrorCode(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,79}$/.test(value) ? value : null;
}

function safeErrorCode(error) {
  if (error instanceof ConfigurationError) return "configuration_error";
  return boundedErrorCode(error?.code) || "sdr1_refresh_error";
}

function errorWithCode(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}
