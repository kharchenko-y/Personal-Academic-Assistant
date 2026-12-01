import { spawn, execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "../..");
const reportDir = resolve(repoRoot, ".artifacts");
const reportPath = resolve(reportDir, "ci-gate-report.json");

const providerSecretNames = [
  "VU_MOODLE_TOKEN",
  "GOOGLE_CALENDAR_ACCESS_TOKEN",
  "GOOGLE_CALENDAR_REFRESH_TOKEN",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "GMAIL_ACCESS_TOKEN",
  "GMAIL_REFRESH_TOKEN",
  "GOOGLE_GMAIL_ACCESS_TOKEN",
  "GOOGLE_GMAIL_REFRESH_TOKEN",
];

const writeAuthorizationNames = [
  "JARVIS_EXTERNAL_WRITE_AUTHORIZED",
  "JARVIS_ALLOW_WRITES",
  "JARVIS_ALLOW_EXTERNAL_WRITES",
];

const report = {
  version: "jarvis-ci-gate-v1",
  gate: "repository_verify",
  generatedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  node: process.version,
  commit: null,
  branch: process.env.GITHUB_REF_NAME ?? null,
  operationMode: process.env.JARVIS_OPERATION_MODE ?? null,
  allowNetwork: process.env.JARVIS_ALLOW_NETWORK ?? null,
  externalWriteAuthorized: false,
  providerSecretsPresent: [],
  trackedMutationBefore: null,
  trackedMutationAfter: null,
  verifyExitCode: null,
  testSuites: [],
  testsTotal: null,
  status: "failed",
  errorCode: null,
};

function git(args) {
  return execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function hasTruthyValue(value) {
  if (value === undefined || value === null) return false;
  return !["", "0", "false", "no", "off"].includes(String(value).trim().toLowerCase());
}

async function writeReport() {
  await mkdir(reportDir, { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function verifyCommand() {
  if (process.platform === "win32") {
    return {
      executable: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", "npm.cmd run verify"],
    };
  }
  return { executable: "npm", args: ["run", "verify"] };
}

function runVerify() {
  const command = verifyCommand();

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command.executable, command.args, {
      cwd: repoRoot,
      env: {
        ...process.env,
        JARVIS_OPERATION_MODE: "halt",
        JARVIS_ALLOW_NETWORK: "false",
      },
      shell: false,
      windowsHide: true,
    });

    let combined = "";
    const capture = (chunk, stream) => {
      const text = chunk.toString();
      stream.write(text);
      if (combined.length < 5_000_000) {
        combined += text.slice(0, 5_000_000 - combined.length);
      }
    };

    child.stdout.on("data", (chunk) => capture(chunk, process.stdout));
    child.stderr.on("data", (chunk) => capture(chunk, process.stderr));
    child.on("error", rejectPromise);
    child.on("close", (code) => resolvePromise({ code: code ?? 1, output: combined }));
  });
}

function parseTestCounts(output) {
  const counts = [];
  const regex = /(?:^|\n)[^\n]*\btests\s+(\d+)\s*(?=\r?\n|$)/g;
  for (const match of output.matchAll(regex)) {
    const value = Number.parseInt(match[1], 10);
    if (Number.isInteger(value)) counts.push(value);
  }
  return counts.slice(-2);
}

async function main() {
  try {
    report.commit = git(["rev-parse", "HEAD"]);

    if (report.operationMode !== "halt") {
      fail("unsafe_operation_mode", "CI gate requires JARVIS_OPERATION_MODE=halt.");
    }
    if (report.allowNetwork !== "false") {
      fail("network_not_disabled", "CI gate requires JARVIS_ALLOW_NETWORK=false.");
    }

    report.providerSecretsPresent = providerSecretNames.filter((name) => hasTruthyValue(process.env[name]));
    if (report.providerSecretsPresent.length > 0) {
      fail("provider_secret_present", `Provider credentials must not be exposed to hosted CI: ${report.providerSecretsPresent.join(", ")}`);
    }

    const writeFlags = writeAuthorizationNames.filter((name) => hasTruthyValue(process.env[name]));
    if (writeFlags.length > 0) {
      report.externalWriteAuthorized = true;
      fail("external_write_authorized", `External write authorization is forbidden in CI: ${writeFlags.join(", ")}`);
    }

    const dirtyBefore = git(["status", "--porcelain", "--untracked-files=no"]);
    report.trackedMutationBefore = dirtyBefore.length > 0;
    if (report.trackedMutationBefore) {
      fail("tracked_tree_dirty_before", "Tracked working tree is not clean before verification.");
    }

    const verify = await runVerify();
    report.verifyExitCode = verify.code;
    report.testSuites = parseTestCounts(verify.output);
    report.testsTotal = report.testSuites.length > 0
      ? report.testSuites.reduce((sum, value) => sum + value, 0)
      : null;

    if (verify.code !== 0) {
      fail("verify_failed", `npm run verify exited with code ${verify.code}.`);
    }

    const dirtyAfter = git(["status", "--porcelain", "--untracked-files=no"]);
    report.trackedMutationAfter = dirtyAfter.length > 0;
    if (report.trackedMutationAfter) {
      fail("tracked_tree_mutated", "Verification mutated tracked repository files.");
    }

    report.status = "verified";
    await writeReport();
    console.log(`\nJARVIS_CI_GATE ${JSON.stringify(report)}`);
  } catch (error) {
    report.status = "failed";
    report.errorCode = error?.code ?? "ci_gate_error";
    try {
      await writeReport();
    } catch {
      // The original verification error is more important than report persistence.
    }
    console.error(`\nJARVIS_CI_GATE_FAILED ${report.errorCode}: ${error?.message ?? String(error)}`);
    process.exitCode = 1;
  }
}

await main();
