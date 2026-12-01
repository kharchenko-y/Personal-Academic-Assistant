import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// The public edition's hosted verification never opts into Task Scheduler proofs.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (relative) => fs.readFileSync(path.join(repoRoot, relative), "utf8");

test("public workflows avoid scheduler opt-in and private runner configuration", () => {
  const workflows = fs.readdirSync(path.join(repoRoot, ".github/workflows"))
    .filter((name) => /\.ya?ml$/.test(name));
  assert.ok(workflows.includes("verify.yml"));
  for (const name of workflows) {
    const workflow = read(`.github/workflows/${name}`);
    assert.doesNotMatch(workflow, /JARVIS_CI_WINDOWS_LIFECYCLE|self-hosted|pull_request_target|secrets\./);
  }
});

test("public verification is offline with read-only permissions and pinned actions", () => {
  const verify = read(".github/workflows/verify.yml");
  assert.match(verify, /JARVIS_OPERATION_MODE: halt/);
  assert.match(verify, /JARVIS_ALLOW_NETWORK: "false"/);
  assert.match(verify, /permissions:\s*\n\s*contents: read/);
  assert.match(verify, /persist-credentials: false/);
  assert.match(verify, /ubuntu-latest/);
  assert.match(verify, /windows-latest/);
  const actionRefs = [...verify.matchAll(/^\s*uses:\s*\S+@([^\s]+)\s*/gm)];
  assert.ok(actionRefs.length > 0);
  assert.ok(actionRefs.every(([, ref]) => /^[a-f0-9]{40}$/.test(ref)));
});

test("CI-R1: hosted lifecycle proofs are gated on the explicit lane flag", () => {
  const source = read("jarvis-core/test/scheduled-acquisition-windows-lifecycle.test.js");
  assert.match(source, /process\.env\.JARVIS_CI_WINDOWS_LIFECYCLE !== "1"/);
  assert.doesNotMatch(source, /skip:process\.platform!=="win32"\|\|process\.env\.GITHUB_ACTIONS!=="true"\}/);
  assert.equal(source.match(/\{skip:hostedLifecycleSkip\(\)\}/g)?.length, 2);
});
