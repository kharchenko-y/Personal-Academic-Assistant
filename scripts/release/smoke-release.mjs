// Release smoke test (H1.3): run from INSIDE a release folder against a verified COPY of the
// production World State. No provider access, no writes to the source database.
//   node <release>/scripts/release/smoke-release.mjs --db <abs db> --work <abs empty dir> [--moodle-account <id>]
// Prints one bounded JSON line; exit 0 only when every check passed.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const releaseRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const core = (relative) => new URL(`file:///${path.join(releaseRoot, "jarvis-core", "src", relative).replace(/\\/g, "/")}`).href;

function fail(code) {
  console.log(JSON.stringify({ ok: false, code }));
  process.exit(1);
}

function parseArgs(argv) {
  const out = { db: null, work: null, moodleAccount: "emokymai.vu.lt" };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--db") out.db = argv[++i];
    else if (argv[i] === "--work") out.work = argv[++i];
    else if (argv[i] === "--moodle-account") out.moodleAccount = argv[++i];
    else fail("unknown_argument");
  }
  if (!out.db || !path.isAbsolute(out.db) || !out.work || !path.isAbsolute(out.work)) fail("invalid_arguments");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(out.moodleAccount)) fail("invalid_arguments");
  return out;
}

if (process.env.JARVIS_OPERATION_MODE !== "halt" || process.env.JARVIS_ALLOW_NETWORK !== "false") fail("requires_halt_offline");
const args = parseArgs(process.argv.slice(2));
if (fs.existsSync(args.work) && fs.readdirSync(args.work).length > 0) fail("work_dir_not_empty");
fs.mkdirSync(args.work, { recursive: true });

const { createVerifiedSnapshot } = await import(core("backup.js"));
const { verifyReplay } = await import(core("replay.js"));
const { workerRuntimeConfig } = await import(core("mcp/academic-refresh-config.js"));
const { runRequestWorker } = await import(core("mcp/academic-refresh-server.js"));

const copy = path.join(args.work, "smoke-copy.sqlite");
const result = { ok: false, snapshot: false, replayMatched: false, readerKind: null, moodleStatus: null, moodleFreshness: null };
try {
  await createVerifiedSnapshot({ sourcePath: args.db, targetPath: copy });
  result.snapshot = true;
} catch {
  fail("snapshot_failed");
}
try {
  result.replayMatched = verifyReplay(copy).matched === true;
} catch {
  result.replayMatched = false;
}
try {
  const config = workerRuntimeConfig({
    dbPath: copy, moodleAccount: args.moodleAccount, calendarMode: "disabled", calendarAccount: null,
    gmailMode: "disabled", gmailAccount: null, storeRole: "test", runningSha: "unknown", instanceId: "release-smoke",
    bindingSetId: "0123456789abcdef01234567",
  });
  const answer = await runRequestWorker({
    config, nowUnix: Math.floor(Date.now() / 1000), deadlineAtMs: Date.now() + 20_000, nowMs: () => Date.now(),
  });
  result.readerKind = answer?.kind ?? null;
  const moodle = answer?.academicRefresh?.sources?.find((entry) => entry.coverageClaim === "moodle_world_state_bounded_scopes");
  result.moodleStatus = moodle?.status ?? null;
  result.moodleFreshness = moodle?.freshnessState ?? null;
} catch {
  result.readerKind = "error";
}
result.ok = result.snapshot && result.replayMatched && result.readerKind === "academic_refresh";
console.log(JSON.stringify(result));
process.exit(result.ok ? 0 : 1);
