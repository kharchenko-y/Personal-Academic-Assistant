import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  assertGmailReadonlyStageOperatorBoundary,
  sanitizedGmailStageChildEnv,
} from "../academic/gmail-readonly-stage-operator-boundary.js";

const VERSION = "gmail-readonly-stage-operator-cli-v1";
const DEFAULT_ENV_PATH = "./data/credentials/gmail-readonly.env";
const CHILD_TIMEOUT_MS = 120_000;
const CHILD_MAX_BUFFER = 1024 * 1024;

try {
  // This runs before any SQLite-backed operator module is imported.
  assertGmailReadonlyStageOperatorBoundary(process.env);
  const args = parseArgs(process.argv.slice(2));
  const liveCli = fileURLToPath(new URL("./ingest-gmail-readonly-stage.js", import.meta.url));
  const verifierCli = fileURLToPath(new URL("./verify-gmail-readonly-stage.js", import.meta.url));
  const { executePreparedGmailReadonlyStageGate } = await import(
    "../academic/gmail-readonly-stage-operator.js"
  );

  let queryContractRebootstrapApplied = false;
  const result = await executePreparedGmailReadonlyStageGate({
    stagePath: args.stagePath,
    manifestPath: args.manifestPath,
    envFile: args.envFile,
    lookbackDays: args.lookbackDays,
    executeLive: ({ stagePath, manifestPath, envFile, lookbackDays }) => {
      const live = runChild({
        cliPath: liveCli,
        childArgs: [
          "--stage", stagePath,
          ...(manifestPath ? ["--manifest", manifestPath] : []),
          "--env", envFile,
          "--lookback-days", String(lookbackDays),
          ...(args.rebootstrapQueryContract ? ["--rebootstrap-query-contract"] : []),
        ],
        env: sanitizedGmailStageChildEnv(process.env, { live: true }),
        phase: "live",
      });
      queryContractRebootstrapApplied = live.queryContractRebootstrapApplied === true;
      return live;
    },
    executeVerifier: ({ stagePath, manifestPath, account }) => runChild({
      cliPath: verifierCli,
      childArgs: [
        "--stage", stagePath,
        ...(manifestPath ? ["--manifest", manifestPath] : []),
        "--account", account,
      ],
      env: sanitizedGmailStageChildEnv(process.env, { live: false }),
      phase: "verifier",
    }),
  });

  process.stdout.write(`${JSON.stringify({
    ...result,
    cliVersion: VERSION,
    queryContractRebootstrapApplied,
  })}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    version: VERSION,
    status: "gmail_stage_operator_failed",
    errorCode: safeErrorCode(error),
    parentOperationModeRequired: "halt",
    parentNetworkRequired: false,
    parentEnvironmentMutationAttempted: false,
    providerContentReturnedToOperator: false,
    providerContentLogged: false,
    productionWorldStateWriteAuthorized: false,
    externalWriteAuthorized: false,
    gmailWriteAuthorized: false,
    absenceClaimAllowed: false,
    teamsAbsenceClaimAllowed: false,
    queryContractRebootstrapApplied: false,
    stagePromotionAuthorized: false,
    secretValuesPrinted: false,
  })}\n`);
  process.exitCode = 1;
}

function parseArgs(args) {
  let stagePath = null;
  let manifestPath = null;
  let envFile = DEFAULT_ENV_PATH;
  let lookbackDays = 7;
  let rebootstrapQueryContract = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--stage" && stagePath === null) stagePath = args[++index] || null;
    else if (arg === "--manifest" && manifestPath === null) manifestPath = args[++index] || null;
    else if (arg === "--env") envFile = args[++index] || null;
    else if (arg === "--lookback-days") lookbackDays = Number(args[++index]);
    else if (arg === "--rebootstrap-query-contract" && rebootstrapQueryContract === false) rebootstrapQueryContract = true;
    else throw errorWithCode("Unknown or duplicate Gmail operator argument", "invalid_stage_argument");
  }
  if (!stagePath || !path.isAbsolute(stagePath) || stagePath.length > 4_096) {
    throw errorWithCode("--stage must be a bounded absolute path", "invalid_stage_path");
  }
  if (manifestPath !== null && (!path.isAbsolute(manifestPath) || manifestPath.length > 4_096)) {
    throw errorWithCode("--manifest must be a bounded absolute path", "invalid_stage_path");
  }
  if (!envFile) throw errorWithCode("--env must not be empty", "invalid_stage_argument");
  const resolvedEnvFile = path.resolve(envFile);
  if (resolvedEnvFile.length > 4_096) throw errorWithCode("--env path is too long", "invalid_stage_path");
  if (!Number.isInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 14) {
    throw errorWithCode("--lookback-days must be between 1 and 14", "invalid_lookback_days");
  }
  return {
    stagePath: path.resolve(stagePath),
    manifestPath: manifestPath ? path.resolve(manifestPath) : null,
    envFile: resolvedEnvFile,
    lookbackDays,
    rebootstrapQueryContract,
  };
}

function runChild({ cliPath, childArgs, env, phase }) {
  const child = spawnSync(process.execPath, [cliPath, ...childArgs], {
    cwd: process.cwd(),
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: CHILD_TIMEOUT_MS,
    maxBuffer: CHILD_MAX_BUFFER,
  });

  if (child.error?.code === "ETIMEDOUT" || child.status === null) {
    throw errorWithCode("Gmail stage child process timed out", "gmail_stage_child_timeout");
  }

  if (child.status !== 0) {
    const evidence = parseLastJson(child.stderr) || parseLastJson(child.stdout);
    const code = boundedErrorCode(evidence?.errorCode)
      || (phase === "live" ? "gmail_stage_live_child_failed" : "gmail_stage_verifier_child_failed");
    throw errorWithCode("Gmail stage child process failed", code);
  }

  const evidence = parseLastJson(child.stdout);
  if (!evidence || typeof evidence !== "object") {
    throw errorWithCode("Gmail stage child output was not valid JSON evidence", "gmail_stage_child_output_invalid");
  }
  return evidence;
}

function parseLastJson(text) {
  if (typeof text !== "string") return null;
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).reverse();
  for (const line of lines) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch {
      // Ignore warnings/noise and only accept a complete JSON object line.
    }
  }
  return null;
}

function boundedErrorCode(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,79}$/.test(value) ? value : null;
}

function errorWithCode(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function safeErrorCode(error) {
  const code = boundedErrorCode(error?.code);
  return code || "gmail_stage_operator_error";
}
