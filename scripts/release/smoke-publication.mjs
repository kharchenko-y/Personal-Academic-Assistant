// Release publication smoke (#191 runbook, step 1): run from INSIDE a release folder against the
// verified COPY that smoke-release.mjs made (the production database is not opened here). Exercises
// the release's own owner CLI, SDR-1 publisher and published MCP reader in temporary publication
// roots under --work, with no source contact. Nothing outside --work is created or changed.
//   node <release>/scripts/release/smoke-publication.mjs --copy <abs copy> --work <abs new dir next to the copy>
//        --moodle-account <a> --calendar-mode bound|disabled [--calendar-account <a>]
//        --gmail-mode bound|disabled [--gmail-account <a>] --granted moodle[,calendar[,gmail]]
// The binding must be the MCP's own (same accounts and modes as its start script); --granted is
// the SDR-1 grant's source list. Prints one bounded JSON line; exit 0 only when every check passed.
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
  const keys = {
    "--copy": "copy", "--work": "work", "--moodle-account": "moodleAccount", "--calendar-mode": "calendarMode",
    "--calendar-account": "calendarAccount", "--gmail-mode": "gmailMode", "--gmail-account": "gmailAccount", "--granted": "granted",
  };
  const out = { calendarAccount: null, gmailAccount: null };
  for (let i = 0; i < argv.length; i += 1) {
    const key = keys[argv[i]];
    const value = argv[i + 1];
    if (!key || typeof value !== "string" || value.startsWith("--") || value.length > 1_024) fail("invalid_arguments");
    out[key] = value;
    i += 1;
  }
  if (!out.copy || !path.isAbsolute(out.copy) || !out.work || !path.isAbsolute(out.work)) fail("invalid_arguments");
  // The work directory is created next to the copy, inside the throwaway smoke directory.
  if (path.dirname(path.resolve(out.work)) !== path.dirname(path.resolve(out.copy))) fail("work_not_next_to_copy");
  if (!["bound", "disabled"].includes(out.calendarMode) || !["bound", "disabled"].includes(out.gmailMode)) fail("invalid_arguments");
  if (typeof out.moodleAccount !== "string" || typeof out.granted !== "string") fail("invalid_arguments");
  out.granted = out.granted.split(",");
  return out;
}

if (process.env.JARVIS_OPERATION_MODE !== "halt" || process.env.JARVIS_ALLOW_NETWORK !== "false") fail("requires_halt_offline");
const args = parseArgs(process.argv.slice(2));
if (!fs.existsSync(args.copy)) fail("copy_missing");
if (fs.existsSync(args.work)) fail("work_dir_exists");
fs.mkdirSync(args.work);

const { runPublicationReleaseSmoke } = await import(core("publication/publication-release-smoke.js"));
let result;
try {
  result = await runPublicationReleaseSmoke({
    copyPath: args.copy,
    workDir: args.work,
    binding: {
      moodleAccount: args.moodleAccount,
      calendarMode: args.calendarMode,
      calendarAccount: args.calendarAccount,
      gmailMode: args.gmailMode,
      gmailAccount: args.gmailAccount,
    },
    grantedSources: args.granted,
  });
} catch (error) {
  fail(typeof error?.code === "string" && /^[a-z0-9_.-]{1,96}$/.test(error.code) ? error.code : "publication_smoke_failed");
}
console.log(JSON.stringify(result));
process.exit(result.ok ? 0 : 1);
