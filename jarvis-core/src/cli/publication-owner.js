// Owner CLI for the published generation (#181). Local metadata only: no network, no provider,
// no World State access. Output: one bounded JSON object on stdout.
//
//   node jarvis-core/src/cli/publication-owner.js status        --root <abs>
//   node jarvis-core/src/cli/publication-owner.js enable        --root <abs> --moodle-account <a>
//        --calendar-mode bound|disabled [--calendar-account <a>] --gmail-mode bound|disabled
//        [--gmail-account <a>] [--fresh]
//   node jarvis-core/src/cli/publication-owner.js revoke        --root <abs>
//   node jarvis-core/src/cli/publication-owner.js reset         --root <abs>
//   node jarvis-core/src/cli/publication-owner.js clear-staging --root <abs> --publishers-stopped
//
// The binding given to `enable` must be the MCP's own (same accounts and modes as the MCP start
// script); the printed bindingSetId must equal the MCP's. Exit codes: 0 ok, 2 refused, 64 usage.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeBindingSetId, validatePublicationBinding } from "../mcp/academic-refresh-config.js";
import { ownerClearStaging } from "../publication/publication-candidate.js";
import {
  PUBLICATION_SOURCES,
  ownerEnablePublication,
  ownerResetPublication,
  ownerRevokePublication,
  readPublicationPair,
  withPublicationLock,
} from "../publication/publication-store.js";

const COMMANDS = new Set(["status", "enable", "revoke", "reset", "clear-staging"]);
const SAFE_CODE = /^[a-z0-9][a-z0-9_.-]{0,95}$/;

class UsageError extends Error {}

export function parseOwnerArgs(argv) {
  const [command, ...rest] = argv;
  if (!COMMANDS.has(command)) throw new UsageError("unknown command");
  const options = { command, fresh: false, publishersStopped: false };
  const valueKeys = {
    "--root": "root", "--moodle-account": "moodleAccount", "--calendar-mode": "calendarMode",
    "--calendar-account": "calendarAccount", "--gmail-mode": "gmailMode", "--gmail-account": "gmailAccount",
  };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--fresh") options.fresh = true;
    else if (arg === "--publishers-stopped") options.publishersStopped = true;
    else if (Object.hasOwn(valueKeys, arg)) {
      const value = rest[index + 1];
      if (typeof value !== "string" || value.startsWith("--") || value.length > 1_024) throw new UsageError(`missing value for ${arg}`);
      options[valueKeys[arg]] = value;
      index += 1;
    } else {
      throw new UsageError("unknown argument");
    }
  }
  if (typeof options.root !== "string" || !path.isAbsolute(options.root)) throw new UsageError("--root must be absolute");
  if (command === "enable") {
    options.binding = {
      moodle: { mode: "bound", account: options.moodleAccount ?? null },
      calendar: { mode: options.calendarMode, account: options.calendarAccount ?? null },
      gmail: { mode: options.gmailMode, account: options.gmailAccount ?? null },
    };
  }
  if (command === "clear-staging" && !options.publishersStopped) throw new UsageError("clear-staging needs --publishers-stopped");
  return options;
}

function statusOf(root) {
  // A pure read: no temp housekeeping under this hold.
  return withPublicationLock(root, { deadlineAt: Date.now() + 2_000, waitMs: 2_000, housekeeping: false }, () => {
    const { authorization, manifest } = readPublicationPair(root, { requireEnabled: false });
    const restrictions = {};
    for (const source of PUBLICATION_SOURCES) {
      const restriction = manifest.sourceState[source].restriction;
      restrictions[source] = restriction
        ? { reason: restriction.reason, sinceUnix: restriction.sinceUnix, scopes: Object.keys(restriction.scopes).sort() }
        : null;
    }
    return {
      state: authorization.state,
      epoch: authorization.epoch,
      bindingSetId: authorization.bindingSetId,
      boundSources: PUBLICATION_SOURCES.filter((source) => authorization.binding[source].mode === "bound"),
      generation: manifest.generation
        ? { name: manifest.generation.name, publishedAtUnix: manifest.generation.publishedAtUnix, sizeBytes: manifest.generation.sizeBytes }
        : null,
      attempt: manifest.attempt
        ? {
          seq: manifest.attempt.seq,
          outcome: manifest.attempt.outcome,
          publication: manifest.attempt.publication,
          startedAtUnix: manifest.attempt.startedAtUnix,
          finishedAtUnix: manifest.attempt.finishedAtUnix,
          sources: manifest.attempt.sources,
        }
        : null,
      restrictions,
      writerRecoveryRequiredSinceUnix: manifest.operational.writerRecoveryRequiredSinceUnix,
    };
  });
}

export async function runOwnerCommand(options, { nowUnix = Math.floor(Date.now() / 1_000) } = {}) {
  const root = path.resolve(options.root);
  switch (options.command) {
    case "status":
      return { command: "status", ...(await statusOf(root)) };
    case "enable": {
      let binding;
      try {
        binding = validatePublicationBinding(options.binding);
      } catch {
        const error = new Error("binding invalid");
        error.code = "publication_binding_invalid";
        throw error;
      }
      // The receipt comes from the critical section that applied the change; read `status`
      // separately for the wider picture.
      return { command: "enable", applied: await ownerEnablePublication(root, { binding, fresh: options.fresh, nowUnix }),
        expectedMcpBindingSetId: computeBindingSetId(binding) };
    }
    case "revoke":
      return { command: "revoke", applied: await ownerRevokePublication(root, { nowUnix }) };
    case "reset":
      return { command: "reset", applied: await ownerResetPublication(root, { nowUnix }) };
    case "clear-staging":
      return { command: "clear-staging", ...(await ownerClearStaging(root, { publishersStopped: options.publishersStopped })) };
    default:
      throw new UsageError("unknown command");
  }
}

async function main() {
  if (process.env.JARVIS_ALLOW_NETWORK === "true") {
    process.stdout.write(`${JSON.stringify({ status: "refused", code: "network_mode_invalid" })}\n`);
    return 2;
  }
  let options;
  try {
    options = parseOwnerArgs(process.argv.slice(2));
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ status: "usage", message: error instanceof UsageError ? error.message : "invalid arguments" })}\n`);
    return 64;
  }
  try {
    const result = await runOwnerCommand(options);
    process.stdout.write(`${JSON.stringify({ status: "ok", ...result }, null, 1)}\n`);
    return 0;
  } catch (error) {
    const code = typeof error?.code === "string" && SAFE_CODE.test(error.code) ? error.code : "publication_owner_failed";
    process.stdout.write(`${JSON.stringify({ status: "refused", code })}\n`);
    return 2;
  }
}

function isMain() {
  // Compare final paths: the release folder is reached through a junction (#186).
  try {
    return Boolean(process.argv[1])
      && fs.realpathSync.native(path.resolve(process.argv[1])) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  process.exitCode = await main();
}
